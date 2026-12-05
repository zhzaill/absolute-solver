# Laptop device skeleton

Serve this directory with any local static-file server, start the Absolute Solver World using the `web` profile (default WebSocket bind/port: `127.0.0.1:7789`), then open `index.html` and connect.

This stage-0 skeleton only sends protocol-v1 `hello` (`deviceKind: web`, `caps: [text]`, `simulated: true`) and prints received frames. It does not send user messages, capture or play audio, and is not a hardware acceptance test. Keep the token in the password field; it is not persisted.
