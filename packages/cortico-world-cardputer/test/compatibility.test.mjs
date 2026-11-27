import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { CardputerHub } from '../src/hub.js';
import { PROTOCOL_VERSION, validateHello } from '../src/protocol.js';

class Socket extends EventEmitter {
  constructor() {
    super();
    this.readyState = 1;
    this.bufferedAmount = 0;
    this.frames = [];
  }

  send(raw, callback) {
    this.frames.push(JSON.parse(raw));
    callback?.();
  }

  close() {
    this.readyState = 3;
    this.emit('close');
  }

  async receive(frame) {
    this.emit('message', Buffer.from(JSON.stringify(frame)), false);
    await this.session.chain;
  }
}

test('CardputerHub keeps its server name and legacy hello defaults', async (t) => {
  const hub = new CardputerHub();
  t.after(() => hub.close());
  const socket = new Socket();
  socket.session = hub.attach(socket);

  await socket.receive({
    type: 'hello', v: PROTOCOL_VERSION, deviceId: 'cardputer-test', fw: 'test',
  });

  const welcome = socket.frames.find((frame) => frame.type === 'welcome');
  assert.equal(welcome.server, 'cortico-world-cardputer');
  assert.equal(socket.session.deviceKind, 'cardputer');
  assert.deepEqual([...socket.session.caps], ['text', 'confirm', 'display']);
});

test('legacy validateHello export applies Cardputer defaults', () => {
  const result = validateHello({
    type: 'hello', v: PROTOCOL_VERSION, deviceId: 'legacy-test', fw: 'test',
  });

  assert.equal(result.ok, true);
  assert.equal(result.value.deviceKind, 'cardputer');
  assert.deepEqual(result.value.caps, ['text', 'confirm', 'display']);
});
