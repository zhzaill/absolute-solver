// Coo WebUI only. No socket, tool handler, credentials or background polling.
async function mount({ ui, root, invoke, signal, language }) {
  const en = language.startsWith('en');
  const statuses = en ? {
    pending: 'Waiting', succeeded: 'Succeeded', failed: 'Failed', timeout: 'Timed out',
    cancelled: 'Cancelled', shutdown: 'Gateway stopped', offline: 'Client offline', invalid_args: 'Invalid arguments',
  } : {
    pending: '等待回复', succeeded: '成功', failed: '失败', timeout: '超时',
    cancelled: '已取消', shutdown: '网关已停止', offline: '客户端离线', invalid_args: '参数无效',
  };
  const sheet = ui.sheet({ title: en ? 'Recent tool calls' : '最近调用', desc: en
    ? 'Gateway receipts, not evidence of a physical action. Late replies do not change the outcome.'
    : '成功表示软件已回复，不证明设备已完成动作。迟到的回复不改变结果。' });
  const bar = ui.rowbar();
  const filter = ui.h('input', 'field');
  filter.type = 'search';
  filter.placeholder = en ? 'Client, tool or call ID' : '搜索客户端、工具或调用编号';
  filter.setAttribute('aria-label', filter.placeholder);
  const refresh = ui.button(en ? 'Refresh' : '刷新', { onClick: load });
  const table = ui.table({ head: en ? ['Started', 'Client / tool', 'Outcome', 'Sends', 'Coo ID / wire ID']
    : ['发起时间', '客户端 / 工具', '结果', '发送次数', 'Coo 编号 / 网关编号'], maxHeight: '56vh' });
  const time = new Intl.DateTimeFormat(en ? 'en-GB' : 'zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  });
  let calls = [];
  function render() {
    const query = filter.value.trim().toLowerCase();
    const rows = calls.filter(c => !query || [c.clientId, c.tool, c.hostCallId, c.wireId].some(v => v?.toLowerCase().includes(query)));
    if (!rows.length) {
      table.clear(calls.length ? (en ? 'No matches' : '没有匹配的调用') : (en ? 'No calls recorded' : '暂无调用记录'));
      return;
    }
    table.clear();
    for (const c of rows) {
      const outcome = ui.h('div');
      outcome.append(c.status === 'succeeded' ? ui.pill(statuses[c.status], 'on')
        : ui.chip(statuses[c.status], c.status === 'pending' ? 'plain' : 'warn'));
      if (c.lateAt) outcome.append(ui.h('div', null, `${en ? 'Late reply' : '迟到回复'} ${time.format(new Date(c.lateAt))}`));
      if (c.endedAt) outcome.title = `${en ? 'Ended' : '结束'} ${time.format(new Date(c.endedAt))}`;
      table.addRow([time.format(new Date(c.at)), `${c.clientId ?? '—'} / ${c.tool ?? '—'}`, outcome, c.sends,
        { cls: 'txt', text: `${c.hostCallId ?? '—'}\n${c.wireId ?? '—'}` }]);
    }
  }
  async function load() {
    if (refresh.disabled) return;
    filter.disabled = refresh.disabled = true;
    calls = [];
    table.clear(en ? 'Reading…' : '读取中…');
    try {
      const data = await invoke('snapshot');
      if (signal.aborted) return;
      calls = data.calls;
      render();
      filter.disabled = false;
    } catch {
      if (!signal.aborted) table.clear(en ? 'Could not read calls' : '调用记录读取失败');
    } finally { refresh.disabled = false; }
  }
  filter.addEventListener('input', render, { signal });
  bar.append(filter, refresh);
  sheet.body.append(bar, table.el);
  root.replaceChildren(sheet.el);
  await load();
}

export default { panels: { calls: { mount } } };
