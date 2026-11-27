// Host-only control page: tell every open projection to show the character.
const button = document.getElementById('cast');
const status = document.getElementById('status');

button.addEventListener('click', async () => {
  button.disabled = true;
  status.textContent = '正在通知…';
  try {
    const response = await fetch('/face/open', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ to: '/figure' }),
    });
    const data = await response.json().catch(() => ({}));
    status.textContent = response.ok
      ? (data.clients ? `已通知 ${data.clients} 个已连接的页面` : '当前没有已连接的页面')
      : `失败：${data.error || response.status}`;
  } catch (error) {
    status.textContent = `失败：${error.message}`;
  } finally {
    button.disabled = false;
  }
});
