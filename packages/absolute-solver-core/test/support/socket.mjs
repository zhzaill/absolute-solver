import { EventEmitter } from 'node:events';

/** An in-process transport. These tests never provide physical-device evidence. */
export class SimulatedSocket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  sent = [];
  closeCode = null;

  send(data, callback) {
    this.sent.push(Buffer.isBuffer(data) ? Buffer.from(data) : JSON.parse(data));
    callback?.();
  }

  receive(frame) {
    this.emit('message', Buffer.from(JSON.stringify(frame)), false);
  }

  ping() {
    this.emit('pong');
  }

  close(code) {
    this.closeCode = code;
    this.readyState = 3;
    this.emit('close');
  }

  terminate() {
    if (this.readyState !== 3) this.close(1006);
  }
}

export async function connect(hub, { deviceId = 'simulated-a', ...hello } = {}) {
  const socket = new SimulatedSocket();
  const session = hub.attach(socket);
  socket.receive({
    type: 'hello', v: 1, deviceId, deviceKind: 'simulator', fw: 'test',
    caps: ['text', 'confirm', 'display'], simulated: true, ...hello,
  });
  await session.chain;
  return { socket, session };
}

export async function receive(connection, frame) {
  connection.socket.receive(frame);
  await connection.session.chain;
}

export function lastFrame(socket, type) {
  return socket.sent.findLast((frame) => frame.type === type || frame.t === type);
}
