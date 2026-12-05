const byId = id => document.getElementById(id);
const state = byId('state');
const log = byId('log');
let socket = null;

function write(value) {
  log.textContent += `${typeof value === 'string' ? value : JSON.stringify(value)}\n`;
  log.scrollTop = log.scrollHeight;
}

byId('connect').addEventListener('click', () => {
  if (socket && socket.readyState < WebSocket.CLOSING) return;
  let url;
  try { url = new URL(byId('url').value); }
  catch { state.textContent = '地址无效'; return; }
  if (!['ws:', 'wss:'].includes(url.protocol)) { state.textContent = '仅支持 ws/wss'; return; }

  const peer = new WebSocket(url);
  socket = peer;
  state.textContent = '连接中';
  peer.addEventListener('open', () => {
    state.textContent = '已连接，发送 hello';
    byId('connect').disabled = true;
    byId('disconnect').disabled = false;
    const hello = {
      type: 'hello', v: 1,
      deviceId: byId('deviceId').value.trim(),
      deviceKind: 'web', fw: 'thin-tools-stage0',
      caps: ['text'], simulated: true,
    };
    const token = byId('token').value;
    if (token) hello.token = token;
    peer.send(JSON.stringify(hello));
    write({ sent: hello });
  });
  peer.addEventListener('message', event => write({ received: event.data }));
  peer.addEventListener('error', () => { state.textContent = '连接错误'; write('WebSocket error'); });
  peer.addEventListener('close', event => {
    state.textContent = `已断开 (${event.code})`;
    byId('connect').disabled = false;
    byId('disconnect').disabled = true;
    if (socket === peer) socket = null;
  });
});

byId('disconnect').addEventListener('click', () => socket?.close(1000, 'user_disconnect'));
