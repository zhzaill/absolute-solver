import { createSimAdapter } from './sim-adapter.mjs';

/** Five-second in-memory task for background-task/status/cancel acceptance. */
export function createSlowAdapter(options = {}) {
  return createSimAdapter({ deviceId: 'slow-sim-device', taskDurationMs: 5000, ...options });
}

export default createSlowAdapter;
