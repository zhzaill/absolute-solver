#!/usr/bin/env python3
# One SSH connection, many commands.
#
# The board's sshd takes about two seconds to establish a session, which is most of the
# delay the operator feels. This helper is launched once, keeps a `robot.subscribe` on
# robotd, and answers line-oriented requests on stdin with line-oriented replies on stdout.
# After the first connection, a state read costs a socket read and a command costs one
# local `robotctl` process — no new SSH session, no re-authentication.
#
# It deliberately shells out to the same `robotctl` commands the SSH path runs: the bytes
# stay the board's own, so the two transports cannot drift in behaviour.

import base64
import binascii
import json
import socket
import struct
import subprocess
import sys
import threading
import time

ROBOT_SOCKET = "/run/robotd.sock"
SUBSCRIBE_HZ = 50
COMMAND_TIMEOUT_S = 30.0

# Replies from concurrent workers must not interleave on stdout.
OUT_LOCK = threading.Lock()
# The walk helper's own source, sent by the Node side once after hello. It runs as a child
# process per intent, exactly as the one-shot SSH path does, so the safety logic is identical.
WALK_SOURCE = None
# The board-side player's own source, sent once the same way. Audio segments are handed to it
# as one length-prefixed WAV each, exactly as the standalone relay does.
PLAY_SOURCE = None


class State:
    """Latest `robot.state` frame from one subscription, with its arrival time."""

    def __init__(self, path):
        self.path = path
        self.frame = None
        self.seq = 0
        self.received = None
        self.ready = threading.Event()
        self.stopped = threading.Event()
        self.error = None
        self.thread = threading.Thread(target=self._run, name="state", daemon=True)
        self.thread.start()

    def _run(self):
        ident = 1
        while not self.stopped.is_set():
            try:
                sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                sock.settimeout(1.0)
                sock.connect(self.path)
                sock.sendall((json.dumps({
                    "jsonrpc": "2.0", "id": ident,
                    "method": "robot.subscribe", "params": {"hz": SUBSCRIBE_HZ},
                }) + "\n").encode())
                buffer = b""
                while not self.stopped.is_set():
                    try:
                        chunk = sock.recv(65536)
                    except socket.timeout:
                        continue
                    if not chunk:
                        break
                    buffer += chunk
                    while b"\n" in buffer:
                        line, buffer = buffer.split(b"\n", 1)
                        if not line.strip():
                            continue
                        try:
                            message = json.loads(line)
                        except ValueError:
                            continue
                        if message.get("method") == "robot.state" and isinstance(message.get("params"), dict):
                            self.frame = message
                            self.seq += 1
                            self.received = time.monotonic()
                            self.ready.set()
                        elif message.get("id") == ident and message.get("error"):
                            self.error = str(message["error"])
            except OSError as error:
                self.error = str(error)
            finally:
                try:
                    sock.close()
                except Exception:
                    pass
            if self.stopped.wait(1.0):
                return

    def latest(self):
        return self.frame, self.seq, self.received

    def close(self):
        self.stopped.set()


def reply(payload):
    line = json.dumps(payload, ensure_ascii=False, allow_nan=False) + "\n"
    with OUT_LOCK:
        sys.stdout.write(line)
        sys.stdout.flush()


def play_once(request):
    """One WAV segment through the board player; returns that player's own receipt.

    The player is a child process per segment: its own frame protocol stays byte-identical to
    the standalone relay, and a wedged segment cannot poison the next one.
    """
    if not PLAY_SOURCE:
        return {"ok": False, "error": "play_source_not_loaded"}
    payload = request.get("wav")
    if not isinstance(payload, str) or not payload:
        return {"ok": False, "error": "missing_wav"}
    try:
        wav = base64.b64decode(payload, validate=True)
    except (binascii.Error, ValueError):
        return {"ok": False, "error": "invalid_wav_encoding"}
    if not 1 <= len(wav) <= 8 * 1024 * 1024:
        return {"ok": False, "error": "wav_out_of_range", "bytes": len(wav)}

    argv = [sys.executable, "-u", "-c", PLAY_SOURCE]
    device = request.get("device")
    if isinstance(device, str) and device:
        argv += ["--device", device]
    aplay = request.get("aplay")
    if isinstance(aplay, str) and aplay:
        argv += ["--aplay", aplay]
    gain = request.get("gain")
    if isinstance(gain, (int, float)) and 0 < gain <= 1:
        argv += ["--gain", repr(float(gain))]

    started = time.monotonic()
    process = None
    try:
        process = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                   stderr=subprocess.PIPE)
        process.stdin.write(struct.pack("<I", len(wav)) + wav)
        process.stdin.close()
        line = process.stdout.readline()
        stderr = process.stderr.read() or ""
        try:
            code = process.wait(timeout=float(request.get("timeout_ms") or 30000) / 1000.0)
        except subprocess.TimeoutExpired:
            process.kill()
            return {"ok": False, "error": "play_timeout", "bytes": len(wav)}
        receipt = {}
        if line.strip():
            try:
                receipt = json.loads(line)
            except ValueError:
                return {"ok": False, "error": "invalid_player_receipt",
                        "line": line.strip()[:200], "bytes": len(wav)}
        return {
            "ok": True,
            "receipt": receipt,
            "bytes": len(wav),
            "exit_code": code,
            "stderr": stderr.strip()[:500],
            "duration_ms": int((time.monotonic() - started) * 1000),
        }
    except OSError as error:
        return {"ok": False, "error": "%s: %s" % (type(error).__name__, error)}
    finally:
        if process and process.poll() is None:
            try:
                process.kill()
            except OSError:
                pass


def start_walk(request, ident):
    global WALK_SOURCE
    if not WALK_SOURCE:
        reply({"id": ident, "ok": False, "error": "walk_source_not_loaded"})
        return

    call_id = request.get("callId")
    intent = {key: request[key] for key in
              ("action", "callId", "vx", "vy", "vyaw", "duration_ms", "socket", "padSocket")
              if key in request}

    def worker():
        code = None
        try:
            process = subprocess.Popen(
                [sys.executable, "-u", "-c", WALK_SOURCE, json.dumps(intent, allow_nan=False)],
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            )
            for line in process.stdout:
                line = line.strip()
                if not line:
                    continue
                try:
                    row = json.loads(line)
                except ValueError:
                    continue
                reply({"type": "walk", "callId": call_id, "line": row})
            stderr = process.stderr.read() or ""
            code = process.wait()
            if stderr.strip():
                reply({"type": "walk", "callId": call_id,
                       "line": {"schema": "microduck.walk/v1", "event": "stderr",
                                "callId": call_id, "text": stderr.strip()[:500]}})
        except Exception as error:
            reply({"type": "walk", "callId": call_id,
                   "line": {"schema": "microduck.walk/v1", "event": "abnormal",
                            "callId": call_id, "reason": "%s: %s" % (type(error).__name__, error)}})
        finally:
            reply({"type": "walk-end", "callId": call_id, "exit_code": code})

    reply({"id": ident, "ok": True, "started": True, "callId": call_id})
    threading.Thread(target=worker, name="walk", daemon=True).start()


def run_command(command, timeout_s):
    started = time.monotonic()
    try:
        completed = subprocess.run(
            command, shell=True, capture_output=True, text=True, timeout=timeout_s,
        )
        return {
            "ok": True,
            "command": command,
            "exit_code": completed.returncode,
            "stdout": completed.stdout,
            "stderr": completed.stderr,
            "timed_out": False,
            "duration_ms": int((time.monotonic() - started) * 1000),
        }
    except subprocess.TimeoutExpired as expired:
        return {
            "ok": False,
            "command": command,
            "exit_code": None,
            "stdout": (expired.stdout or "") if isinstance(expired.stdout, str) else "",
            "stderr": (expired.stderr or "") if isinstance(expired.stderr, str) else "",
            "timed_out": True,
            "duration_ms": int((time.monotonic() - started) * 1000),
        }


def main():
    state = State(ROBOT_SOCKET)
    reply({"hello": True, "schema": "absolute-solver.board-agent/v1", "socket": ROBOT_SOCKET})
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            request = json.loads(line)
        except ValueError:
            reply({"id": None, "ok": False, "error": "invalid_json"})
            continue
        ident = request.get("id")
        op = request.get("op")
        try:
            if op == "ping":
                reply({"id": ident, "ok": True, "subscribed": state.ready.is_set(), "error": state.error})
            elif op == "state":
                frame, seq, received = state.latest()
                age_ms = None if received is None else int((time.monotonic() - received) * 1000)
                if frame is None:
                    reply({"id": ident, "ok": False, "error": state.error or "no_frame_yet",
                           "subscribed": state.ready.is_set(), "seq": seq})
                else:
                    reply({"id": ident, "ok": True, "frame": frame, "seq": seq, "age_ms": age_ms})
            elif op == "run":
                command = request.get("command")
                if not isinstance(command, str) or not command.strip():
                    reply({"id": ident, "ok": False, "error": "missing_command"})
                else:
                    timeout_s = float(request.get("timeout_ms") or COMMAND_TIMEOUT_S * 1000) / 1000.0
                    expect = request.get("expect")
                    result = run_command(command, timeout_s)
                    if expect and isinstance(result.get("stdout"), str):
                        # A command whose own reply is the last JSON line it printed.
                        for candidate in reversed(result["stdout"].splitlines()):
                            if candidate.strip().startswith("{"):
                                try:
                                    result["json"] = json.loads(candidate)
                                except ValueError:
                                    pass
                                break
                    reply(dict(result, id=ident))
            elif op == "load-walk":
                source = request.get("source")
                if not isinstance(source, str) or not source.strip():
                    reply({"id": ident, "ok": False, "error": "missing_source"})
                else:
                    globals()["WALK_SOURCE"] = source
                    reply({"id": ident, "ok": True, "bytes": len(source)})
            elif op == "walk":
                start_walk(request, ident)
            elif op == "load-play":
                source = request.get("source")
                if not isinstance(source, str) or not source.strip():
                    reply({"id": ident, "ok": False, "error": "missing_source"})
                else:
                    globals()["PLAY_SOURCE"] = source
                    reply({"id": ident, "ok": True, "bytes": len(source)})
            elif op == "play":
                outcome = play_once(request)
                reply(dict(outcome, id=ident))
            elif op == "quit":
                reply({"id": ident, "ok": True})
                state.close()
                return
            else:
                reply({"id": ident, "ok": False, "error": "unknown_op"})
        except Exception as error:  # a bad request must not end the bridge
            reply({"id": ident, "ok": False, "error": "%s: %s" % (type(error).__name__, error)})


if __name__ == "__main__":
    main()
