import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import definition from '../src/index.js';
import { DeviceWorldRuntime } from '../src/runtime.js';
import { DeviceHub, PROTOCOL_VERSION } from 'absolute-solver-core';

// These are explicitly simulated peers over the World's actual loopback transport.
class Peer {
  constructor(url) {
    this.frames = [];
    this.waiters = new Set();
    this.socket = new WebSocket(url);
    this.closed = new Promise(resolve => this.socket.once('close', (code, reason) => resolve({ code, reason: reason.toString() })));
    this.socket.on('message', raw => {
      const frame = JSON.parse(raw.toString());
      this.frames.push(frame);
      for (const waiter of [...this.waiters]) waiter();
    });
    this.socket.on('error', () => {});
  }

  send(frame) { this.socket.send(JSON.stringify(frame)); }

  waitFor(predicate, after = 0) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.delete(check);
        reject(new Error('Timed out waiting for a World protocol frame: ' + JSON.stringify(this.frames.slice(after))));
      }, 2500);
      const check = () => {
        const frame = this.frames.slice(after).find(predicate);
        if (!frame) return;
        clearTimeout(timer);
        this.waiters.delete(check);
        resolve(frame);
      };
      this.waiters.add(check);
      check();
    });
  }
}

async function fixture(t, changes = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'solver-world-test-'));
  const cfg = { ...definition.defaults(), enabled: true, bind: '127.0.0.1', port: 0, directoryUrl: '', eventLogPath: '', ...changes };
  const deliveries = [];
  const peers = [];
  const host = { pushEvent: async (event, options) => { deliveries.push({ event, options }); return { cursor: deliveries.length }; } };
  const world = definition.create({ cfg, dataDir });
  t.after(async () => {
    for (const peer of peers) peer.socket.terminate();
    await world.stop();
    await rm(dataDir, { recursive: true, force: true });
  });
  const connect = async (hello = {}) => {
    const peer = new Peer(`ws://127.0.0.1:${world.serverPort}`);
    peers.push(peer);
    await once(peer.socket, 'open');
    peer.send({ type: 'hello', v: PROTOCOL_VERSION, deviceId: `simulated-${peers.length}`, fw: 'regression', simulated: true, ...hello });
    return peer;
  };
  return { cfg, dataDir, deliveries, world, host, connect };
}

const tool = (world, name) => world.tools().find(item => item.name === name);

async function until(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await delay(20);
  }
  return predicate();
}

test('World definition owns transport configuration and does not require a service directory', () => {
  const cfg = { ...definition.defaults(), directoryUrl: '' };
  assert.doesNotThrow(() => definition.preflight({ cfg }));
  assert.equal(cfg.bind, '127.0.0.1');
  assert.equal(cfg.profile, 'web');
  assert.equal(definition.id, 'absolute-solver');
  assert.equal(definition.describe.tools.some(item => item.name.includes('confirm') || item.name.startsWith('solver_device_')), false);
  assert.ok(definition.describe.tools.some(item => item.name === 'robot_play_motion'));
  assert.equal(definition.describe.tools.some(item => typeof item.handler === 'function'), false);
  assert.ok(definition.describe.events.some(item => item.type === 'absolute-solver.message'));
  assert.ok(definition.configOptions('absolute-solver.bind', 'zh').some(item => item.value === '127.0.0.1'));
});

test('preflight rejects unsafe listeners, unknown profiles and invalid transport budgets', () => {
  const base = { ...definition.defaults(), directoryUrl: '' };
  for (const changes of [
    { bind: '0.0.0.0', token: '' }, { profile: 'unknown-profile' },
    { port: -1 }, { port: 65536 }, { maxFrameBytes: 255 }, { maxFrameBytes: 4097 },
    { directoryUrl: 'javascript:alert(1)' }, { directoryUrl: 'http://name:password@localhost/' },
  ]) assert.throws(() => definition.preflight({ cfg: { ...base, ...changes } }));
  assert.doesNotThrow(() => definition.preflight({ cfg: { ...base, bind: '0.0.0.0', token: 'configured' } }));
});

test('offline device tools report unavailable transport without fabricating success', () => {
  const world = definition.create({ cfg: { directoryUrl: '' } });
  assert.equal(world.outputTap(), undefined);
  return Promise.all([
    tool(world, 'robot_play_motion').handler({ name: 'look_left_and_center' }).then(raw => assert.equal(JSON.parse(raw).reason, 'device_not_registered')),
    assert.rejects(tool(world, 'solver_notify').handler({ text: 'not delivered' })),
    assert.rejects(tool(world, 'solver_speak').handler({ text: 'not played' })),
  ]);
});

test('World starts and stops its own hub and listener with no directory or online services', { timeout: 10000 }, async t => {
  const { world, host } = await fixture(t);
  await world.start(host);
  assert.ok(world instanceof DeviceWorldRuntime);
  assert.ok(world.hub instanceof DeviceHub);
  assert.ok(world.serverPort > 0);
  assert.equal(world.serverState, 'online');
  assert.equal(world.hub.state().asr.enabled, false);
  assert.equal(world.hub.state().tts.enabled, false);
  const hub = world.hub;
  await assert.rejects(world.start(host), /已经启动/);
  assert.equal(world.hub, hub);
  await world.stop();
  assert.equal(hub.closed, true);
  assert.equal(world.hub, null);
  assert.equal(world.server, null);
  assert.equal(world.serverState, 'offline');
  await world.stop();
});

test('web profile accepts explicit identity, routes messages through Coo, and streams only after origin input', { timeout: 10000 }, async t => {
  const { world, host, deliveries, connect } = await fixture(t);
  await world.start(host);
  const peer = await connect({ deviceKind: 'web', caps: ['text', 'display'] });
  await peer.waitFor(frame => frame.type === 'welcome');
  assert.equal(world.outputTap(), undefined);
  peer.send({ type: 'message', id: 'queue1', text: '排队的消息 👋', mode: 'queue' });
  const ack = await peer.waitFor(frame => frame.type === 'ack' && frame.id === 'queue1');
  assert.equal(ack.ok, true);
  assert.equal(ack.cursor, 1);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].event.type, 'absolute-solver.message');
  assert.equal(deliveries[0].event.source, 'absolute-solver');
  assert.equal(deliveries[0].event.senderKey, 'web');
  assert.equal(deliveries[0].event.text, '排队的消息 👋');
  assert.equal(deliveries[0].event.meta.deviceId, 'simulated-1');
  assert.equal(deliveries[0].options.trigger, 'piggyback');
  const duplicateStart = peer.frames.length;
  peer.send({ type: 'message', id: 'queue1', text: '排队的消息 👋', mode: 'queue' });
  assert.deepEqual(await peer.waitFor(frame => frame.type === 'ack' && frame.id === 'queue1', duplicateStart), ack);
  assert.equal(deliveries.length, 1);

  const tap = world.outputTap();
  assert.ok(tap);
  tap.onEvent({ type: 'response.output_text.delta', delta: '答复 👋' });
  assert.equal((await peer.waitFor(frame => frame.t === 'delta')).text, '答复 👋');
  const refusalStart = peer.frames.length;
  tap.onEvent({ type: 'response.refusal.delta', delta: '拒绝理由' });
  assert.equal((await peer.waitFor(frame => frame.t === 'delta', refusalStart)).text, '拒绝理由');
  assert.equal(tap.externalizes({ type: 'response.output_text.delta' }), true);
  assert.equal(tap.externalizes({ type: 'response.output_item.added', item: { type: 'function_call' } }), true);
  assert.equal(tap.externalizes({ type: 'unrelated' }), false);
  world.onRunPhase({ state: 'thinking', round: 1, running: [] });
  assert.equal((await peer.waitFor(frame => frame.t === 'phase')).state, 'thinking');
  tap.onRoundEnd();
  await peer.waitFor(frame => frame.t === 'round_end');
  tap.onAbort('interrupted');
  await peer.waitFor(frame => frame.t === 'abort');
  const facts = JSON.parse(await tool(world, 'solver_devices').handler({}));
  assert.equal(facts.ready, 1);
  assert.equal(facts.devices[0].simulated, true);
  const ui = world.webUi();
  assert.equal(ui.config[0].owner, 'world:absolute-solver');
  assert.ok(ui.lamps.some(lamp => lamp.state === 'online'));
  assert.deepEqual(ui.promptDocs.map(doc => doc.key), [
    'worlds.absolute-solver.envPrompt', 'worlds.absolute-solver.devicePrompt',
  ]);
  assert.ok(world.envPromptVars()['absolute-solver.devices']);
  assert.match(world.envPromptVars()['absolute-solver.transport'], /WebSocket online/);
  assert.match(world.envPromptVars()['absolute-solver.status'], /尚未读取服务目录/);
});

test('web profile rejects omitted device identity instead of assuming Cardputer', { timeout: 10000 }, async t => {
  const { world, host, deliveries, connect } = await fixture(t);
  await world.start(host);
  const peer = await connect();
  const closed = await peer.closed;
  assert.equal(closed.code, 4402);
  assert.equal(peer.frames.some(frame => frame.type === 'welcome'), false);
  assert.equal(deliveries.length, 0);
  const minimal = await connect({ deviceKind: 'web' });
  await minimal.waitFor(frame => frame.type === 'welcome');
  const device = world.hub.state().devices.find(item => item.deviceId === 'simulated-2');
  assert.deepEqual(device.caps, ['text']);
});

test('an unfamiliar device kind gets only declared capabilities and completes targeted reply and receipt', async t => {
  const { world, host, deliveries, connect } = await fixture(t);
  await world.start(host);
  const minimal = await connect({ deviceKind: 'lab-sensor-v9' });
  await minimal.waitFor(frame => frame.type === 'welcome');
  minimal.send({ type: 'message', id: 'minimal1', text: 'text-only device' });
  await minimal.waitFor(frame => frame.type === 'ack' && frame.id === 'minimal1');
  const unavailable = JSON.parse(await tool(world, 'solver_notify').handler({ text: 'display is not declared' }));
  assert.equal(unavailable.sent, 0);
  assert.deepEqual(world.hub.state().devices[0].caps, ['text']);
  world.onRunPhase({ state: 'idle' });
  const display = await connect({ deviceKind: 'lab-sensor-v9', caps: ['text', 'display'] });
  await display.waitFor(frame => frame.type === 'welcome');
  display.send({ type: 'message', id: 'display1', text: 'explicit display device' });
  await display.waitFor(frame => frame.type === 'ack' && frame.id === 'display1');
  assert.equal(deliveries[1].event.senderKey, 'lab-sensor-v9');
  assert.ok(Number.isFinite(Date.parse(deliveries[1].event.ts)));
  world.outputTap().onEvent({ type: 'response.output_text.delta', delta: 'only this device' });
  assert.equal((await display.waitFor(frame => frame.t === 'delta')).text, 'only this device');
  assert.equal(minimal.frames.some(frame => frame.t === 'delta'), false);
  const delivery = tool(world, 'solver_notify').handler({ text: 'acknowledge this simulated notice' });
  const notice = await display.waitFor(frame => (frame.type || frame.t) === 'notice');
  display.send({ type: 'notice_ack', id: notice.id, displayedAt: Date.now() });
  const receipt = JSON.parse(await delivery);
  assert.equal(receipt.sent, 1); assert.equal(receipt.acked, 1); assert.equal(receipt.timedOut, 0);
  assert.equal(receipt.devices[0].simulated, true);
});

test('Cardputer profile preserves dialect and receipts while old tools stay unregistered', { timeout: 10000 }, async t => {
  const { world, host, deliveries, connect } = await fixture(t, { profile: 'cardputer', maxFrameBytes: 512 });
  await world.start(host);
  const peer = await connect();
  const welcome = await peer.waitFor(frame => frame.type === 'welcome');
  assert.equal(welcome.server, 'cortico-world-cardputer');
  const device = world.hub.state().devices[0];
  assert.equal(device.deviceKind, 'cardputer');
  assert.deepEqual(device.caps, ['text', 'display']);
  peer.send({ type: 'message', id: 'origin1', text: 'start' });
  await peer.waitFor(frame => frame.type === 'ack' && frame.id === 'origin1');
  assert.equal(deliveries[0].options.trigger, 'interrupt');
  assert.equal(deliveries[0].event.senderKey, 'cardputer');

  assert.equal(tool(world, 'solver_confirm'), undefined);
  const motion = JSON.parse(await tool(world, 'robot_play_motion').handler({ name: 'look_left_and_center' }));
  assert.equal(motion.accepted, true);
  assert.equal(motion.simulated, true);
  assert.equal(motion.state, 'accepted');
  assert.equal('completed' in motion, false);
  assert.equal(peer.frames.some(frame => frame.type === 'confirm'), false);

  const receiptPromise = tool(world, 'solver_notify').handler({ text: '模拟设备确认显示' });
  const notice = await peer.waitFor(frame => frame.type === 'notice');
  peer.send({ type: 'notice_ack', id: notice.id, displayedAt: Date.now() });
  const result = JSON.parse(await receiptPromise);
  assert.equal(result.sent, 1);
  assert.equal(result.acked, 1);
  assert.equal(result.timedOut, 0);
  assert.equal(result.devices[0].simulated, true);
});

test('machine announcements and Persona responses keep separate owners', { timeout: 10000 }, async t => {
  const { world, host, deliveries, connect } = await fixture(t, { profile: 'cardputer' });
  await world.start(host);
  const peer = await connect();
  await peer.waitFor(frame => frame.type === 'welcome');
  peer.send({ type: 'message', id: 'origin', text: 'start' });
  await peer.waitFor(frame => frame.type === 'ack' && frame.id === 'origin');
  const baseline = deliveries.length;

  const motion = JSON.parse(await tool(world, 'robot_play_motion').handler({ name: 'look_left_and_center' }));
  assert.equal(motion.accepted, true);
  const announcement = await peer.waitFor(frame => frame.type === 'notice');
  assert.match(announcement.text, /look_left_and_center/);
  assert.equal(await until(() => deliveries.some(item => item.event.type === 'absolute-solver.robot-event')), true);
  const robotDeliveries = deliveries.slice(baseline).filter(item => item.event.type === 'absolute-solver.robot-event');
  assert.ok(robotDeliveries.length >= 1);
  assert.equal(robotDeliveries.every(item => item.options.trigger === 'piggyback'), true);
  assert.equal(deliveries.slice(baseline).some(item => item.event.type === 'absolute-solver.message'), false);
  assert.equal(peer.frames.some(frame => frame.t === 'delta' && String(frame.text || '').includes('look_left_and_center')), false);

  const announcementsBefore = world.announcementQueue.stats().delivered;
  const tap = world.outputTap();
  tap.onEvent({ type: 'response.output_text.delta', delta: 'persona reply' });
  assert.equal((await peer.waitFor(frame => frame.t === 'delta' && frame.text === 'persona reply')).text, 'persona reply');
  await delay(150);
  assert.equal(world.announcementQueue.stats().delivered, announcementsBefore);
  assert.equal(deliveries.some(item => item.event.type === 'absolute-solver.message' && item.event.text === 'persona reply'), false);
});

test('listener startup failure closes its partially created hub and leaves the active World intact', { timeout: 10000 }, async t => {
  const first = await fixture(t);
  await first.world.start(first.host);
  const second = await fixture(t, { port: first.world.serverPort });
  await assert.rejects(second.world.start(second.host), /EADDRINUSE|address already in use/i);
  assert.equal(second.world.hub, null);
  assert.equal(second.world.server, null);
  assert.equal(second.world.serverState, 'offline');
  assert.equal(first.world.serverState, 'online');
  const peer = await first.connect({ deviceKind: 'web', caps: ['text'] });
  await peer.waitFor(frame => frame.type === 'welcome');
});

test('stop wakes pending receipts without reporting display success', { timeout: 10000 }, async t => {
  const { world, host, connect } = await fixture(t, { profile: 'cardputer' });
  await world.start(host);
  const peer = await connect();
  await peer.waitFor(frame => frame.type === 'welcome');
  peer.send({ type: 'message', id: 'origin2', text: 'start' });
  await peer.waitFor(frame => frame.type === 'ack' && frame.id === 'origin2');
  const notifying = tool(world, 'solver_notify').handler({ text: 'no receipt yet' });
  await peer.waitFor(frame => frame.type === 'notice');
  await world.stop();
  const result = JSON.parse(await notifying);
  assert.equal(result.sent, 1);
  assert.equal(result.acked, 0);
  assert.equal(result.timedOut, 1);
});

test('listener token is checked without appearing in device facts or the UI', { timeout: 10000 }, async t => {
  const { world, host, deliveries, connect } = await fixture(t, { profile: 'cardputer', token: 'test-listener-secret' });
  await world.start(host);
  const rejected = await connect({ token: 'wrong-token' });
  assert.equal((await rejected.closed).code, 4401);
  assert.equal(deliveries.length, 0);
  const accepted = await connect({ token: 'test-listener-secret' });
  await accepted.waitFor(frame => frame.type === 'welcome');
  const exposed = JSON.stringify({ ui: world.webUi(), facts: await tool(world, 'solver_devices').handler({}), vars: world.envPromptVars() });
  assert.equal(exposed.includes('test-listener-secret'), false);
});

test('stop restores local desktop and audio settings changed for a remote visit', { timeout: 10000 }, async t => {
  const { world, host } = await fixture(t);
  const calls = [];
  world.invokeCortico = async (provider, panel, method) => {
    calls.push(method);
    return method === 'state' ? { onDesktop: true } : {};
  };
  world.readAudioAutoPlay = async () => true;
  world.setAudioAutoPlay = async value => { calls.push(`autoPlay=${value}`); };
  await world.start(host);
  const hub = world.hub;
  await world.syncLocalOutput('remote');
  assert.equal(world.localOutput.hidden, true);
  assert.equal(world.localOutput.audioMuted, true);
  await world.stop();
  assert.equal(hub.closed, true);
  assert.equal(world.server, null);
  assert.deepEqual(calls, ['state', 'hideWindow', 'autoPlay=false', 'clear', 'openWindow', 'autoPlay=true']);
  assert.deepEqual(world.localOutput, { hidden: false, audioMuted: false, savedOnDesktop: null, savedAutoPlay: null, lastError: null });
});

test('stop restores saved local output after remote setup fails partway through', { timeout: 10000 }, async t => {
  const { world, host } = await fixture(t);
  const calls = [];
  world.invokeCortico = async (provider, panel, method) => {
    calls.push(method);
    return method === 'state' ? { onDesktop: true } : {};
  };
  world.readAudioAutoPlay = async () => true;
  world.setAudioAutoPlay = async value => {
    calls.push(`autoPlay=${value}`);
    if (value === false) throw new Error('simulated-audio-setting-failure');
  };
  await world.start(host);
  await world.syncLocalOutput('remote');
  // The window was hidden before audio failed, while the completion flags remain false.
  assert.equal(world.localOutput.hidden, false);
  assert.equal(world.localOutput.savedOnDesktop, true);
  assert.equal(world.localOutput.savedAutoPlay, true);
  assert.match(world.localOutput.lastError, /simulated-audio-setting-failure/);
  await world.stop();
  assert.deepEqual(calls, ['state', 'hideWindow', 'autoPlay=false', 'openWindow', 'autoPlay=true']);
  assert.equal(world.localOutput.savedOnDesktop, null);
  assert.equal(world.localOutput.savedAutoPlay, null);
  assert.equal(world.localOutput.lastError, null);
  assert.equal(world.serverState, 'offline');
});

test('failed local output restoration still closes transport and preserves saved values for retry', { timeout: 10000 }, async t => {
  const { world, host } = await fixture(t);
  const calls = [];
  let failRestore = true;
  world.invokeCortico = async (provider, panel, method) => {
    calls.push(method);
    if (method === 'openWindow' && failRestore) throw new Error('simulated-window-restore-failure');
    return method === 'state' ? { onDesktop: true } : {};
  };
  world.readAudioAutoPlay = async () => true;
  world.setAudioAutoPlay = async value => { calls.push(`autoPlay=${value}`); };
  await world.start(host);
  const hub = world.hub;
  await world.syncLocalOutput('remote');
  await world.stop();
  assert.equal(hub.closed, true);
  assert.equal(world.hub, null);
  assert.equal(world.server, null);
  assert.equal(world.serverState, 'offline');
  assert.equal(world.localOutput.savedOnDesktop, true);
  assert.equal(world.localOutput.savedAutoPlay, true);
  assert.equal(world.localOutput.hidden, true);
  assert.equal(world.localOutput.audioMuted, true);
  assert.match(world.localOutput.lastError, /simulated-window-restore-failure/);
  assert.equal(calls.includes('autoPlay=true'), false);
  failRestore = false;
  await world.stop();
  assert.equal(world.localOutput.savedOnDesktop, null);
  assert.equal(world.localOutput.savedAutoPlay, null);
  assert.equal(world.localOutput.lastError, null);
  assert.equal(calls.at(-1), 'autoPlay=true');
});

test('start retries pending local output restoration after a failed stop', { timeout: 10000 }, async t => {
  const { world, host } = await fixture(t);
  let failRestore = true;
  world.invokeCortico = async (provider, panel, method) => {
    if (method === 'openWindow' && failRestore) throw new Error('simulated-window-restore-failure');
    return method === 'state' ? { onDesktop: true } : {};
  };
  world.readAudioAutoPlay = async () => true;
  world.setAudioAutoPlay = async () => {};
  await world.start(host);
  await world.syncLocalOutput('remote');
  await world.stop();
  assert.equal(world.localOutput.savedOnDesktop, true);
  failRestore = false;
  await world.start(host);
  assert.equal(world.localOutput.savedOnDesktop, null);
  assert.equal(world.localOutput.savedAutoPlay, null);
  await world.stop();
});

test('restore tool retries pending local output restoration and reports its result', { timeout: 10000 }, async t => {
  const { world, host } = await fixture(t);
  let failRestore = true;
  world.invokeCortico = async (_provider, _panel, method) => {
    if (method === 'openWindow' && failRestore) throw new Error('simulated-window-restore-failure');
    return method === 'state' ? { onDesktop: true } : {};
  };
  world.readAudioAutoPlay = async () => true;
  world.setAudioAutoPlay = async () => {};
  await world.start(host);
  await world.syncLocalOutput('remote');
  await world.stop();
  const restore = world.tools().find(item => item.name === 'solver_restore_local_output');
  const failed = await restore.handler({});
  assert.equal(failed.pending, true);
  assert.match(failed.lastError, /simulated-window-restore-failure/);
  failRestore = false;
  const recovered = await restore.handler({});
  assert.equal(recovered.restored, true);
  assert.equal(recovered.pending, false);
  assert.equal(recovered.lastError, null);
  assert.match(recovered.text, /已恢复/);
  assert.equal(world.localOutput.savedOnDesktop, null);
  assert.equal(world.localOutput.savedAutoPlay, null);
});

/** Local Coo WebUI stand-in: optional password login, cookie-gated panel/config routes. */
async function corticoFixture(t, { expectedPassword = 'test-password', secret = expectedPassword, rejectFirstPanel = false } = {}) {
  const calls = [];
  let session = 'session-1';
  let rejectNextPanel = rejectFirstPanel;
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = decodeURIComponent(url.pathname);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null;
    const cookie = req.headers.cookie || '';
    const reply = (status, value, headers = {}) => {
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(JSON.stringify(value));
    };

    if (path === '/api/auth/login') {
      calls.push({ path, body, cookie });
      if (body?.password !== expectedPassword) return reply(401, { error: 'wrong password' });
      return reply(200, { ok: true }, { 'set-cookie': `cortico_session=${session}; Path=/; HttpOnly` });
    }

    if (expectedPassword && cookie !== `cortico_session=${session}`) return reply(401, { error: 'login required' });

    if (path === '/api/webui/providers/world:desktop-pet/panels/pet/state') {
      calls.push({ path, body, cookie });
      if (rejectNextPanel) {
        rejectNextPanel = false;
        session = 'session-2';
        return reply(401, { error: 'session expired' });
      }
      return reply(200, { ok: true, body, cookie });
    }

    if (path === '/api/config') {
      calls.push({ path, body, cookie });
      if (req.method === 'POST') return reply(200, { ok: true, groups: [] });
      return reply(200, { groups: [{ group: { id: 'world:audio-play' }, values: { 'worlds.audio-play.autoPlay': true } }] });
    }

    return reply(404, { error: 'not found' });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const { port } = server.address();
  const dataDir = await mkdtemp(join(tmpdir(), 'solver-cortico-test-'));
  const cfg = {
    ...definition.defaults(), enabled: true, bind: '127.0.0.1', port: 0,
    directoryUrl: '', eventLogPath: '',
    corticoWebUiUrl: `http://127.0.0.1:${port}`,
    corticoWebUiPasswordSecret: 'TEST_COO_WEBUI_PASSWORD',
  };
  const world = definition.create({ cfg, dataDir, secret: name => name === 'TEST_COO_WEBUI_PASSWORD' ? secret : '' });
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  return { world, calls };
}

test('local Coo WebUI login supplies the session cookie and the panel args envelope', async t => {
  const { world, calls } = await corticoFixture(t, { expectedPassword: 'test-password' });
  const result = await world.invokeCortico('world:desktop-pet', 'pet', 'state', [{ nested: true }]);
  assert.equal(result.ok, true);
  assert.equal(calls.filter(call => call.path === '/api/auth/login').length, 1);
  const panel = calls.find(call => call.path.includes('/api/webui/'));
  assert.equal(panel.cookie, 'cortico_session=session-1');
  assert.deepEqual(panel.body, { args: [{ nested: true }] });
});

test('an expired Coo WebUI session is renewed once before the call fails', async t => {
  const { world, calls } = await corticoFixture(t, { expectedPassword: 'test-password', rejectFirstPanel: true });
  const result = await world.invokeCortico('world:desktop-pet', 'pet', 'state');
  assert.equal(result.ok, true);
  assert.equal(calls.filter(call => call.path === '/api/auth/login').length, 2);
});

test('audio policy reads and writes use the Coo WebUI session cookie too', async t => {
  const { world, calls } = await corticoFixture(t, { expectedPassword: 'test-password' });
  assert.equal(await world.readAudioAutoPlay(), true);
  await world.setAudioAutoPlay(false);
  const config = calls.filter(call => call.path === '/api/config');
  assert.equal(config.length, 2);
  assert.ok(config.every(call => call.cookie === 'cortico_session=session-1'));
  assert.deepEqual(config[1].body, {
    group: 'world:audio-play', values: { 'worlds.audio-play.autoPlay': false },
  });
});

test('a wrong Coo WebUI password fails closed instead of pretending no login is needed', async t => {
  const { world } = await corticoFixture(t, { expectedPassword: 'right-password', secret: 'wrong-password' });
  await assert.rejects(
    world.invokeCortico('world:desktop-pet', 'pet', 'state'),
    /登录失败 HTTP 401/,
  );
  assert.equal(world.localOutput.lastError, null);
});

test('without a Coo WebUI password no login or cookie is attempted', async t => {
  const { world, calls } = await corticoFixture(t, { expectedPassword: '', secret: '' });
  const result = await world.invokeCortico('world:desktop-pet', 'pet', 'state');
  assert.equal(result.ok, true);
  assert.equal(calls.filter(call => call.path === '/api/auth/login').length, 0);
  assert.equal(calls.find(call => call.path.includes('/api/webui/')).cookie, '');
});
