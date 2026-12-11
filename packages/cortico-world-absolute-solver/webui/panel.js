// Absolute Solver · link monitor panel.
//
// Loaded by the WebUI as an ES module for page `world:absolute-solver`. `mount(ctx)` returns
// the element the shell takes over; `ctx.invoke(method)` is already bound to this page and
// panel, so the panel asks for one snapshot and draws it. Nothing here is in the forwarding
// path: a missed tick only means the numbers are one second older.
const LABEL = { rest: '静息', solve: '求解', dispatch: '派发', hold: '驻止' };

function stateOf(snapshot) {
  const phase = snapshot?.phase ?? {};
  const running = Array.isArray(phase.running) ? phase.running : [];
  if (running.length) return 'dispatch';
  if (phase.state && phase.state !== 'idle') return 'solve';
  return 'rest';
}

function cell(key, value, tone = '') {
  const el = document.createElement('div');
  el.className = `as-cell${tone ? ` ${tone}` : ''}`;
  const k = document.createElement('span');
  k.className = 'as-k';
  k.textContent = key;
  const v = document.createElement('span');
  v.className = 'as-v';
  v.textContent = value;
  el.append(k, v);
  return el;
}

export default {
  panels: {
    // The shell reads `panels[<id>].mount` directly; it does not call a factory.
    monitor: {
      mount(ctx) {
          const root = document.createElement('div');
          root.className = 'as-monitor';
          const head = document.createElement('div');
          head.className = 'as-head';
          const mark = document.createElement('span');
          mark.className = 'as-mark';
          mark.dataset.state = 'rest';
          const title = document.createElement('span');
          title.className = 'as-title';
          title.textContent = 'ABSOLUTE SOLVER · LINK';
          const clock = document.createElement('span');
          clock.className = 'as-clock';
          // The badge carries the same four states as the mark; it is pinned to the corner so
          // the run state stays readable even when the eye is on the numbers.
          const badge = document.createElement('span');
          badge.className = 'as-badge';
          badge.dataset.state = 'rest';
          const badgeDot = document.createElement('span');
          badgeDot.className = 'as-badge-dot';
          const badgeText = document.createElement('span');
          badgeText.className = 'as-badge-text';
          badgeText.textContent = LABEL.rest;
          badge.append(badgeDot, badgeText);
          head.append(mark, title, clock, badge);

          const grid = document.createElement('div');
          grid.className = 'as-grid';

          const foot = document.createElement('div');
          foot.className = 'as-foot';
          foot.textContent = '等待第一帧…';

          const terminal = document.createElement('div');
          terminal.className = 'as-terminal';
          terminal.append(head, grid, foot);

          // Reserved slot for the device's own projection. The solver never redraws it; when a
          // URL is configured the device's page is embedded and left to speak for itself.
          const projection = document.createElement('div');
          projection.className = 'as-projection';
          const projectionHead = document.createElement('div');
          projectionHead.className = 'as-projection-head';
          projectionHead.textContent = '投影';
          const frame = document.createElement('iframe');
          frame.className = 'as-frame';
          frame.loading = 'lazy';
          frame.referrerPolicy = 'no-referrer';
          const placeholder = document.createElement('div');
          placeholder.className = 'as-placeholder';
          placeholder.textContent = '未配置设备投影';
          projection.append(projectionHead, frame, placeholder);

          root.append(terminal, projection);

          let projectionUrl = '';

          let timer = null;
          let disposed = false;

          const render = (snapshot) => {
            const body = snapshot?.body ?? null;
            const state = stateOf(snapshot);
            mark.dataset.state = state;
            mark.title = LABEL[state] ?? state;
            mark.setAttribute('aria-label', LABEL[state] ?? state);
            badge.dataset.state = state;
            badgeText.textContent = LABEL[state] ?? state;
            badge.setAttribute('aria-label', `运行状态：${LABEL[state] ?? state}`);
            clock.textContent = String(snapshot?.at ?? '').slice(11, 19);
            const nextUrl = String(snapshot?.projection?.url ?? '');
            if (nextUrl !== projectionUrl) {
              projectionUrl = nextUrl;
              if (nextUrl) {
                frame.src = nextUrl;
                frame.hidden = false;
                placeholder.hidden = true;
                projectionHead.textContent = snapshot?.projection?.label || '投影';
              } else {
                frame.removeAttribute('src');
                frame.hidden = true;
                placeholder.hidden = false;
                projectionHead.textContent = '投影';
              }
            }
            const transport = snapshot?.transport ?? {};
            const phase = snapshot?.phase ?? {};
            const running = Array.isArray(phase.running) ? phase.running : [];
            const policy = body?.state?.policy ?? '—';
            const limp = body?.state?.limp;
            const fallen = body?.state?.fallen;
            grid.replaceChildren(
              cell('TRANSPORT', `${transport.state ?? '—'} · ${transport.bind ?? '—'}:${transport.port ?? '—'} · ${transport.maxFrameBytes ?? '—'} B`, transport.state === 'online' ? 'ok' : 'warn'),
              cell('PHASE', `${phase.state ?? '—'} · running ${running.length}`),
              cell('BODY', body ? `${body.deviceId} · ${body.simulated ? '模拟' : '真机'}` : '未注册', body ? '' : 'warn'),
              cell('POLICY', policy, policy === 'held' ? 'warn' : 'ok'),
              cell('TORQUE', limp === true ? '卸力' : limp === false ? '上力' : '—', limp === false ? 'ok' : 'warn'),
              cell('FALLEN', fallen === true ? '倒地' : fallen === false ? '未报倒地' : '—', fallen === true ? 'bad' : ''),
              cell('FRAME', body?.state?.ageMs == null ? '—' : `${body.state.ageMs} ms`),
              cell('PENDING', `notice ${snapshot?.pending?.notices ?? 0} · playback ${snapshot?.pending?.playbacks ?? 0}`),
              cell('DEVICES', `${snapshot?.ready ?? 0} / ${(snapshot?.devices ?? []).length}`),
            );
            foot.textContent = body
              ? (body.unavailableReason ? `身体不可用：${body.unavailableReason}` : `动作面：${(body.actions ?? []).join(' / ') || '无'}`)
              : '求解器尚未注册身体接口。';
          };

          const pull = async () => {
            if (disposed) return;
            try {
              render(await ctx.invoke('snapshot'));
            } catch (error) {
              mark.dataset.state = 'hold';
              foot.textContent = `读数失败：${error?.message ?? error}`;
            }
          };

          void pull();
          timer = setInterval(() => { void pull(); }, 1000);
          root.dispose = () => {
            disposed = true;
            if (timer) clearInterval(timer);
          };
          // The shell hands us its container: put the panel inside it. Returning the element
          // as well keeps callers that own the return value working.
          const host = ctx?.root;
          if (host && typeof host.replaceChildren === 'function') host.replaceChildren(root);
          return root;
        },
    },
  },
};
