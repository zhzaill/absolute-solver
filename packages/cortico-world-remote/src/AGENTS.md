# Remote World · 网关与只读面板

本目录覆盖 `world.js`（通过 `index.js` 的 WorldDefinition 创建）和 `calls-panel.js`（声明于上级 `package.json`，由 Coo API 6 加载）。Node 22+、ESM、ws；连接方需预配 clientId、独立凭据和 scopes。禁止向不可信网络开放明文 WebSocket 和宿主 WebUI。

- 从独立工作树根运行 `node --test packages/cortico-world-remote/test/*.test.mjs`，用回环随机端口、假宿主，不依赖 Coo。运行实例内由 Coo 调用 `start/stop`，不要为测试重启在用网关。
- `tools()` 只注册客户端原有工具。`ctx.callId` 仅供审计；线上 ID 仍按调用新建，重连复用。`#beginCall` 只留标识、状态、发送次数和时间，不放入上下文、参数、正文、错误、凭据或附件。普通审计上限 200；`webUi().invoke('calls','snapshot',[])` 返回独立保留的最近 48 次调用副本，供操作者筛选，手动刷新，不增加工具或新监听端口。
- 验证：断线重送的同一条 `wireId` 计数增加；过期或取消后仅同一客户端的首次有效迟到回复可添时间，不得恢复成功。查看原页和空态、刷新及编号检索，检查包内含 `src/calls-panel.js`。调用记录不跨实例、不证明物理完成；不是事件 `push_event` 的幂等恢复方案。无真实凭据或设备测试要求。
