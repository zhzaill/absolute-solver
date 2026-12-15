# Local task acceptance

Run from the repository root with Node.js 22+: `node tools/task-acceptance.mjs --adapter sim --action look-left`.

This checks the three-timeline intent/event contract, entirely offline:

- `robot_play_motion` returns only `ok/accepted/state:'accepted'` plus the native `taskId`; it never reports `completed` or evidence.
- `started` and `completed` arrive later as `absolute-solver.robot-event` with `meta.channel:'robot.semantic'`.
- No task-query tool exists: `robot_move_head`, `robot_status`, `task_status`, `task_cancel`, `solver_confirm` and `solver_device_*` are all absent.
- A second run uses a `pushEvent` that never resolves: repeated intents still return promptly and the semantic queue stays within capacity, dropping the oldest with a counter.
- `physicalAcceptance` is always `not_run`; a simulated pass is never physical evidence.

`kiss` reuses the same tool. Physical dispatch requires `--physical --site-record <json>` with a current operator record (within one hour): `supported`, `operatorPresent`, `controllerReady`, `profileAccepted`, `singleOwner`, `oneMotion` all true, plus `operator`, `profileId`, `acceptedAt`. These record actual on-site conditions; do not fabricate them. Without a record the script returns `blocked` and never dispatches.

The KISS token is supplied only through the secret resolver (`MICRODUCK_PERFORMANCE_TOKEN` for this CLI); never include it in the site record. `KISS_CONSOLE_URL` selects the console. The native runtime keeps lease, limits and takeover; this script never polls status.

`--output <json>` saves the result. A missing record gives blocked/`physicalAcceptance: not_run` without physical dispatch. Native `accepted` plus events does not by itself prove arrival or settled state; that needs a separate on-site check.
