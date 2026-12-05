# Installed device adapter integration check

- Entry: copied and run by `npm run test:pack`; optional
  `--microduck=<absolute-or-relative-package-directory>` packs the duck package
  as another local archive. Node 22+ and npm are required.
- The external consumer installs core, Solver World, Cardputer shell and locked
  ws archives using an initially empty npm cache, offline and with install scripts
  disabled. The optional Microduck archive is an explicit fixture, not a runtime
  sibling-path dependency of Solver.
- Checks: archive module paths, Cardputer cp_* / namespace / profile, unfamiliar
  wire-v1 type and text-only defaults, host dynamic adapter loading, query,
  request coalescing, cancellation, original task correlation, versioned observation,
  independent goal evaluation, physical-mode refusal and exactly one terminal Coo event.
- Only loopback WebSockets and the local synthetic shadow plant run. No live
  Coo configuration, KISS 8090, SSH, TTS or hardware is used. Every evidence line
  carries simulated:true, physical:false and physicalAcceptance:not_run.
- `--adapters-only` on the parent runner skips the already-validated core
  tests/demo/doctor and the old World transport smoke. Use it for a focused
  adapter/package correction; it is not a substitute for the full suite.
- All temporary installs and archives are removed by the parent runner. Failure
  exits nonzero. No registry publish/install availability or live deployment is
  claimed. The parent `.agent.md` describes packing/dependency-range checks.
