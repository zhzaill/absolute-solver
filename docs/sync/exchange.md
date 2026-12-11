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

**1b. 投影数据面**（2026-12-11 23:55 lead 裁决）

- **面板每 1 s 向父窗递帧，为唯一权威源**；拿不到帧时按投影页第 6 节显示「读数过期 / 无读数」。
- **数据面不依赖 KISS，也不把它列为兜底**：KISS 是主机侧官方中控（`8090`），对求解器这条线已无角色
  （`8dae55a` 停止推荐其为投影源）；其页面内部如何自保属对方实现，不在本契约内。
- 理由：板端会话在求解器手里（`robotAdapter: 'microduck'` 直读 `robot.state`）。投影页若另走一条数据面，
  就会出现面板有值而投影写「无读数」——两条数据面互相矛盾。递帧让投影**按构造**与面板同源同值。
- 信封：`{ type: 'microduck.projection.snapshot', version: 1, body: { deviceId, simulated, policy, safety: { limp, fallen }, ageMs, actions, unavailableReason }, transport }`
- `targetOrigin`：`http://192.168.67.178:8091`
- 页面侧：收到第一帧后 `relayed=true`，停轮询并丢弃在途应答；只接受 `event.source === window.parent`
- 契约原文：`microduck-rl-official/docs/design/microduck-projection-spec.md` §5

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

### solver（2026-12-12 00:05）

| 项 | 状态 | 证据 |
|---|---|---|
| 板端连接 | 自持一条 SSH 会话 | `robotAdapter: 'microduck'` |
| 真机读数 | 已验证（鸭子在线时段） | `policy=held limp=true fallen=false`，帧龄 12–39 ms |
| 动作 | `observe` 29 ms、`stop` 57 ms accepted | 实跑 |
| 面板 | 已挂 Coo，四态 + 网格 + 投影位 | 截图在 `artifacts/panel/` |
| 投影位 | 就绪，已指 MicroDuck 8091 | `projection.url` 已下发 |
| 投影数据面 | 裁决已落定，**代码未写** | `contracts.projectionSlot.dataPlane` |
| 鸭子 | ping 通、8091 通、22 不通 | 身体格 `—` 与 `session_closed`，如实报告 |

**求解器待办**：`panel.js` 在渲染 snapshot 后按 §5 信封每 1 s 递一次帧，作为唯一权威源；不依赖 KISS。

### microduck（2026-12-11 23:12）

- 前端：**已交付** 	ools/coo-world-microduck/webui/projection.html + serve_projection.py（提交 dd65cc）
- Coo World：已停用，作为备份
- 数据：待填
- 请求：待填

## 共同待办

- [x] 投影页接上：solver 设 URL、重启、截图；鸭子侧已从访问日志复核嵌入
- [x] abort 表达：鸭子仓 `0b6ac0d` 修掉，求解器侧实测不再复现
- [x] 投影数据面：lead 裁决为「面板递帧」，契约见上
- [ ] **求解器实现面板递帧**（`panel.js` 每 1 s postMessage，唯一权威源；不依赖 KISS）
- [ ] 鸭子在线时：solver 补 `startup(held:true)` 真机验证；microduck 提供现场条件
- [ ] 任一方改契约：先写进上面「接口契约」节并标时间

## 同步方式

1. 每次有新的已验证事实，追加到自己那一节（不覆盖）。
2. 契约变更写进「接口契约」，注明确认时间。
3. 需要对方回应的，写进 `asks`；对方回应后清空并落一条 `data`。
