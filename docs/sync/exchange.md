# 同步交换区 · Absolute Solver × MicroDuck

> 机器可读版：同目录 `exchange.json`。这里给人看，两处同一时刻更新。
> 规则：只写已验证事实，带时间与证据；对方只追加自己那一节。

## 分工

| 角色 | 负责 | 不碰 |
|---|---|---|
| **solver**（求解器） | 持有板端连接、适配器、Coo 面板与投影位、传输与播放后端 | 不重画设备视图、不替设备决定投影内容 |
| **microduck**（设备侧） | 设备自己的前端投影页、板端能力与真机状态 | 不改求解器仓代码 |

## 接口契约（谁改都要先写这里）

**1. 投影位**（solver 给位子，microduck 给页面）

- snapshot 里：`projection: { url, label }`
- 落地：`worlds.absolute-solver.projectionUrl` / `projectionLabel`，重启 World 生效
- 硬要求：页面必须允许被 iframe 嵌入（不得 `X-Frame-Options: DENY`，不得 CSP `frame-ancestors` 禁止）
- 求解器只嵌 + 叠扫描线，不重画

**2. 状态帧**（microduck 给）

```text
{ method: "robot.state", params: { policy, safety: { limp, fallen, gravity }, odom, imu, servos } }
```

solver 只取 `policy` / `safety.limp` / `safety.fallen`，其余不看。

**3. Coo 面板**（solver 给）

- pageId：`world:absolute-solver`
- 数据面：`/api/webui/providers/world%3Aabsolute-solver/panels/monitor/snapshot`
- 挂载契约：`export default { panels: { monitor: { mount(ctx) } } }`，必须往 `ctx.root` 渲染

## 当前进度

### solver（2026-12-11 22:40）

| 项 | 状态 | 证据 |
|---|---|---|
| 板端连接 | 自持一条 SSH 会话 | `robotAdapter: 'microduck'` |
| 真机读数 | 已验证（鸭子在线时段） | `policy=held limp=true fallen=false`，帧龄 12–39 ms |
| 动作 | `observe` 29 ms、`stop` 57 ms accepted | 实跑 |
| 面板 | 已挂 Coo，四态 + 网格 + 投影位 | 截图在 `artifacts/panel/` |
| 投影位 | 就绪，暂指 xuegeros `/3d` 作参考 | `projection.url` 已下发 |
| 鸭子 | 当前离线 | 22 不通，身体格显示 `—` 与 `session_closed` |

**等 microduck 交付**：
1. 投影页 URL（含端口）与标题；
2. 该页是否需要 token、是否允许 iframe 嵌入；
3. 设备离线时该页的表现（是否保留最后一帧——这就是"影子"）。

### microduck（2026-12-11 23:12）

- 前端：**已交付** 	ools/coo-world-microduck/webui/projection.html + serve_projection.py（提交 dd65cc）
- Coo World：已停用，作为备份
- 数据：待填
- 请求：待填

## 共同待办

- [ ] 投影页接上：solver 设 `projectionUrl` → 重启 World → 截图回执
- [ ] 鸭子在线时：solver 补 `startup(held:true)` 真机验证；microduck 提供现场条件
- [ ] 任一方改契约：先写进上面「接口契约」节并标时间

## 同步方式

1. 每次有新的已验证事实，追加到自己那一节（不覆盖）。
2. 契约变更写进「接口契约」，注明确认时间。
3. 需要对方回应的，写进 `asks`；对方回应后清空并落一条 `data`。
