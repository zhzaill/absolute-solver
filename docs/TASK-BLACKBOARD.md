# Absolute Solver · 任务黑板

> 用途：接手的会话或子代理先看这里，知道现在做到哪、下一步是什么、哪些坑已经踩过。
> 只记已验证的事实；推测要标「未确认」。

## 一句话目标

让求解器做**集线器**：自己持有设备连接、原样转送消息与事件、把链路状态只读地摊开；界面长在 Coo 里，设备自己的投影嵌进来，不重画。

## 现在是什么状态（2026-12-15 更新）

> **2026-12-15 用户口径**：鸭子（MicroDuck）**暂时不能参与**；设备位最多使用出云（xuegeros）顶替。下表 12-12 的鸭子实核保留为历史证据。

| 部件 | 状态 | 备注 |
|---|---|---|
| 设备口径（12-15） | **鸭子暂停** | 用户：鸭子暂时不能参与，最多使用出云（xuegeros）顶替 |
| `robotAdapter: 'microduck'` | 可用 | 求解器自己建板端会话，读 `robot.state`、下 `robotctl`，不经过 MicroDuck 插件 |
| 真机读数 | 已验证 | 鸭子在线时 `policy=held limp=true fallen=false`，帧龄 12–39 ms；`observe` 29 ms、`stop` 57 ms accepted |
| Coo 面板 `monitor` | 已挂上 | 复古终端 + 四态标记 + 角落徽章；数据面 `/api/webui/providers/world%3Aabsolute-solver/panels/monitor/snapshot` 可读 |
| 设备投影位 | **已接上** | 指向 MicroDuck `8091`，iframe 已嵌入并叠扫描线；`projectionUrl` / `projectionLabel` 走 snapshot |
| 投影数据面 | **裁决：面板递帧** | 每 1 s postMessage 为唯一权威源，无帧则按页面离线规则显示；**不依赖 KISS**（KISS 属对方页面内部实现）；契约见 `docs/sync/exchange.md` §1b，**求解器代码未写** |
| MicroDuck 前端 | 已交付 | `8091`，无 XFO、CSP `*`、无需 token；离线保留最后一帧并标「读数过期」 |
| 鸭子 | **半死** | ping 通、8091 通、**22 不通**：板子在、SSH 管理面死 → 身体格 `—` 是如实报告 |
| `worlds.microduck` | 已停用 | 否则两个 World 抢 robotd 的 `robot.subscribe`，求解器读不到状态 |
| `worlds.tts`（openai 协议） | 已停用 | 与 tts-stream 双份出声 |
| TTS 仓 | 已接求解器传输 | `duckTransport: 'session'` 默认，`duck_relay` 降回退；**真机放音未验** |

## 进行中 / 待办

1. **实现面板递帧**：`webui/panel.js` 渲染 snapshot 后按 §5 信封每 1 s 向 iframe `postMessage`，作为唯一权威源；不把 KISS 列为兜底。改完须 bump 版本号并重启 Coo（坑 5）。
2. **鸭子在线时的收尾验证**：面板 POLICY/TORQUE/FALLEN/FRAME 四项要显示真值；`startup`（`held:true` → `init` → `enable`）真机签收；TTS 真机放音；掉线重连自愈。
3. **面板填满程度**：投影接上后基本填满；若仍空，考虑把 `DEVICES 0/0` 换成更有意义的项（WSS 下恒为零）。
4. **prompt 渲染**：Coo 对 `worlds.absolute-solver.envPrompt` 整段不渲染（见坑 3），已静态化；若 Coo 升级再验证。

## 发布链（未闭合）

三个包本地版本都高于 npm，且 World 的 `dependencies` 已指向新版本。发布必须是链条，不能只发 World：

| 包 | 本地 | npm | 动作 |
|---|---|---|---|
| `absolute-solver-core` | 0.1.1 | 0.1.0 | 先发 |
| `absolute-solver-board` | 0.1.0 | **404（从未发布）** | 再发 |
| `cortico-world-absolute-solver` | 0.5.6 | 0.4.1 | 最后发 |

跳过前一环，消费者 `npm install` 会解析失败。另：`microduck-rl-official` 以相对路径 import board，发布期须内联或随包携带（见 12-11 日志 §发布口径）。

## 坑（已踩过，别再踩）

1. **pageId 带冒号，URL 里必须编码**：`/api/webui/providers/world%3Aabsolute-solver/...`；不编码会 404。
2. **面板必须往 `ctx.root` 里渲染**：Coo 调 `panels[<id>].mount(ctx)`，`ctx = { ui, root, invoke, language }`。返回游离元素会得到空白面板且**不报错**。
3. **Coo 的 envPrompt 整段不渲染时不要猜**：升级版本号证明加载的是源码、把变量值改成探针值也进不了分段；直接改静态模板、让模型去调工具。
4. **Coo 的扩展可能是 pnpm 副本**：改本仓源码后它看不见，需要把 `data/extensions/node_modules/cortico-world-absolute-solver` 换成指向源码的符号链接。
5. **前端产物按版本号做 URL**：改了 `webui/*` 必须 bump `package.json` 版本（0.4.x），否则浏览器用旧模块；改完还要重启 Coo 才重读资产。
6. **同一台板子只能有一个订阅者**：两个 World 各建会话会互相抢 `robot.subscribe`，表现是"适配器一直读不到状态"。

## 关键文件

| 路径 | 作用 |
|---|---|
| `packages/absolute-solver-board/` | 板端传输：一条 SSH 会话 + `board_agent.py` + `duck_player.py` |
| `packages/cortico-world-absolute-solver/src/adapters/microduck-board.js` | 求解器自己持有的鸭子适配器 |
| `packages/cortico-world-absolute-solver/src/world.js` | `monitorSnapshot()`、`webUi()`、适配器分支 |
| `packages/cortico-world-absolute-solver/webui/panel.js` · `panel.css` | Coo 面板产物（`cortico.webUiClient`） |
| `D:\11\Logs\2026-12-11-microduck-coo-live-bringup.md` | 当天全部实测记录 |

## 验收口径

- `npm test`（求解器仓）必须全绿；`request` 类结论要有实际 HTTP 返回或日志为证。
- 面板上的每一格都只能来自 `snapshot`；没有读数的字段显示 `—`，不许编。
- 鸭子离线时所有身体相关格必须空，只有 TRANSPORT 仍可读。

## 与 MicroDuck 的同步

两条线并行，通过交换区递交数据，**不是**靠口头转述：

| 文件 | 用途 |
|---|---|
| `docs/sync/exchange.json` | 机器可读：契约、双方状态、asks、共同待办 |
| `docs/sync/exchange.md` | 人读：同一份内容 |

规则：

1. 只写已验证事实，带时间与证据；对方只追加自己那一节，不覆盖。
2. 契约变更先写进 `contracts`，再改代码；改完标注确认时间。
3. 需要对方回应的写进 `asks`；回应后清空并落一条 `data`。
4. 当前等待项：**无**——投影页 URL、iframe 许可、离线表现三项鸭子侧均已交付并复核；唯一未决是求解器这边实现面板递帧。
