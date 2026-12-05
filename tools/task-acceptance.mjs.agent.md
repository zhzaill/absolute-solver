# Local task acceptance

Run from the repository root with Node.js 22+: `node tools/task-acceptance.mjs --adapter sim --action look-left`.

- `sim` runs `solver_device_invoke` against the in-memory adapter in shadow mode and prints JSON evidence.
- `slow` returns the five-second fixture's running task and original `taskId` for stage-2 follow-up work.
- `kiss` is an explicit blocked/not-run placeholder. It never connects to KISS or actuates hardware.
- Every result declares simulated/physical acceptance status; this script does not prove physical execution.
