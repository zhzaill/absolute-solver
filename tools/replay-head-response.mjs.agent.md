# Recorded head-response review

`npm run replay:head -- --recording FILE.ndjson [--output DIRECTORY]` reads an
existing MD-01 v4 recording. It never opens a transport, browser, simulation,
audio device, or robot connection. Output files use exclusive creation; choose
a new directory for a new review. No runtime dependencies beyond the local core.

The device-specific mapping lives here, not in core: head yaw is joint 7;
`source_t` supplies time, `source_ns` supplies the increasing sample marker.
Speed is derived from measured joint angle and source-time differences; no unit
is inferred for the recorded servo velocity channel. Session identity scopes the
input file hash only because the legacy recording has no boot ID. It cannot verify a
hardware session, authorize a skill, or establish current deployment acceptance.

The fixed analysis contract requires command, measured turn and continuous
hold, release, then measured return and stop, with body/policy/loop invariants.
Its thresholds describe this historical experiment, not a live motion profile.
Seven altered copies test missing motion, broken hold, gaps, sample replay,
identity change, body drift, and late return. The report labels injections and
compares against a final-frame check; it is not a benchmark of KISS execution.

The portable `verifyTrajectory` implementation and tests live under core.
Run `npm test` and `npm run test:pack` for public API/package verification.
