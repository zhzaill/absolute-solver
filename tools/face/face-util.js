export const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

export function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
}

export function formatTime(iso) {
  const date = iso ? new Date(iso) : new Date();
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

// The four run states, named after the state and not its shape. Both projections draw the same
// mark from the same source of truth; hold falls back to rest on its own after 2.5 s.
export const RUN_STATES = { rest: '静息', solve: '求解', dispatch: '派发', hold: '驻止' };

export function createStateMark(element, { holdMs = 2500 } = {}) {
  let front = -1;
  let holdTimer = null;
  // Start unknown so the first set('rest') actually paints a layer.
  let current = null;

  function set(name) {
    const state = RUN_STATES[name] ? name : 'rest';
    if (!element) return;
    if (state === current) return;
    current = state;
    const layers = element.querySelectorAll('.layer');
    if (!layers.length) return;
    element.dataset.state = state;
    element.setAttribute('aria-label', RUN_STATES[state]);
    const nextIndex = front === 0 ? 1 : 0;
    const next = layers[nextIndex];
    const previous = front >= 0 ? layers[front] : null;
    next.style.backgroundImage = `url("/face/states/${state}.svg")`;
    next.classList.add('on');
    if (previous) previous.classList.remove('on');
    front = nextIndex;
    if (state === 'hold') {
      clearTimeout(holdTimer);
      holdTimer = setTimeout(() => set('rest'), holdMs);
    }
  }

  set('rest');
  return { set, get state() { return current; } };
}
