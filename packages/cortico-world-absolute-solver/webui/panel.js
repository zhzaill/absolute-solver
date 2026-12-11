// Absolute Solver · link monitor panel.
//
// Loaded by the WebUI as an ES module for page `world:absolute-solver`. `mount(ctx)` returns
// the element the shell takes over; `ctx.invoke(method)` is already bound to this page and
// panel, so the panel asks for one snapshot and draws it. Nothing here is in the forwarding
// path: a missed tick only means the numbers are one second older.
const LABEL = { rest: '静息', solve: '求解', dispatch: '派发', hold: '驻止' };

// The mark's own geometry, drawn at 64×64 and stroked with currentColor so one shape serves
// the header mark, the corner badge and the background watermark. Coo only serves js/css, so
// the SVGs travel inline instead of as files.
const S = 'http://www.w3.org/2000/svg';
const MARKS = {
  // 三叉 · 六边形节点
  rest: `<svg viewBox="0 0 64 64" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linejoin="round">
    <path d="M32 8 L54 22 L54 42 L32 56 L10 42 L10 22 Z"/>
    <path d="M32 32 L32 13 M32 32 L14 23 M32 32 L50 23"/>
    <circle cx="32" cy="32" r="4.2" fill="currentColor" stroke="none"/>
  </svg>`,
  // 徽章 · 轨道网
  solve: `<svg viewBox="0 0 64 64" fill="none" stroke="currentColor">
    <circle cx="32" cy="32" r="21" stroke-width="2" opacity=".55"/>
    <circle cx="32" cy="32" r="13" stroke-width="2" opacity=".85"/>
    <ellipse cx="32" cy="32" rx="26" ry="9" stroke-width="1.6" opacity=".45" transform="rotate(-32 32 32)"/>
    <ellipse cx="32" cy="32" rx="26" ry="9" stroke-width="1.6" opacity=".3" transform="rotate(32 32 32)"/>
    <circle cx="32" cy="32" r="3.6" fill="currentColor" stroke="none"/>
  </svg>`,
  // 三叉 · 圆节点 + 外向箭头
  dispatch: `<svg viewBox="0 0 64 64" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round">
    <path d="M32 12 L32 38 M32 38 L17 51 M32 38 L47 51"/>
    <circle cx="32" cy="38" r="5" fill="currentColor" stroke="none"/>
    <path d="M42 17 L55 10 M50 19 L57 11 M45 9 L55 8" stroke-width="2" opacity=".8"/>
  </svg>`,
  // 徽章 · 四块夹板
  hold: `<svg viewBox="0 0 64 64">
    <circle cx="32" cy="32" r="20" fill="none" stroke="currentColor" stroke-width="2" opacity=".6"/>
    <g fill="currentColor">
      <rect x="9" y="28" width="11" height="8" rx="1.5"/>
      <rect x="44" y="28" width="11" height="8" rx="1.5"/>
      <rect x="28" y="9" width="8" height="11" rx="1.5"/>
      <rect x="28" y="44" width="8" height="11" rx="1.5"/>
    </g>
  </svg>`,
};

function dataUri(svg) {
  return `url("data:image/svg+xml,${encodeURIComponent(svg.replace(/\s+/g, ' ').trim())}")`;
}

/** Paints one state into the mark, the badge and the watermark from a single source. */
function paintState(root, mark, badgeIcon, state) {
  const svg = MARKS[state] ?? MARKS.rest;
  mark.innerHTML = svg;
  badgeIcon.innerHTML = svg;
  mark.dataset.state = state;
  root.style.setProperty('--as-mark', dataUri(svg));
}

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
          const badgeIcon = document.createElement('span');
          badgeIcon.className = 'as-badge-icon';
          const badgeText = document.createElement('span');
          badgeText.className = 'as-badge-text';
          badgeText.textContent = LABEL.rest;
          badge.append(badgeIcon, badgeText);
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
            mark.title = LABEL[state] ?? state;
            mark.setAttribute('aria-label', LABEL[state] ?? state);
            paintState(root, mark, badgeIcon, state);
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
