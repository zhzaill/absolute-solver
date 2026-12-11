# absolute-solver-board

One SSH session, many requests — the transport behind device tools that live on a board.

A board's sshd spends about two seconds opening a session. That is the delay an operator
feels when a tool call takes a robot step; it is not the control loop. This package keeps one
transport process alive running `board_agent.py` on the board and multiplexes line-oriented
requests over its stdin/stdout, so every call after the first costs a socket read or one local
command — no new session, no re-authentication.

It is a **transport, not a policy layer**:

- It does not know the robot, the vendor or the device. `argvFor(remoteCommand)` is the only
  thing it needs — the caller keeps host, port, host key and password.
- It runs the caller's configured commands and returns their own `stdout` / `stderr` /
  `exit_code`. It does not interpret them.
- Safety logic (deadman, controller takeover, zeroing, locks) never moves here. It stays in
  the device helper and in the native daemon.
- `walk` is forwarding only: the device package hands it a helper source once, and its events
  come back verbatim under `{type:'walk'}` lines.

## Usage

```js
import { BoardSession } from 'absolute-solver-board';

const session = new BoardSession({
  file: 'plink',                                   // or 'ssh'
  argvFor: (remote) => ['-batch', '-ssh', '-hostkey', FP, '-pw', PASSWORD, 'radxa@board', remote],
});

await session.ensure();                            // true when the agent said hello
const frame = await session.state();               // latest subscribed frame, with age
const result = await session.run('robotctl health');
session.close();
```

`ensure()` is idempotent, retries a dead session at most once per `retryDelayMs` (default
15 s), and never throws: a missing transport, a timeout and a closed session are all results.
Callers are expected to fall back to their one-shot path while it is down.

## Tests

```sh
node --test test/session.test.mjs
```

The suite injects a fake transport process and exercises hello, state, command execution,
event streaming, timeout, retry and the "no argvFor" refusal. It never touches a board.
