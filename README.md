# Absolute Solver

Coo 中安装和启用的产品是 **`cortico-world-absolute-solver` World**。它持有设备 hub、传输与 Cortico 接线，并提供服务目录、网页投影、意图工具、语义事件和回执能力；`absolute-solver-core` 是 World 内部复用的便携引擎。

```text
Cortico / Persona                 大脑：决策、记忆、人格
        │
cortico-world-absolute-solver      Coo 安装/启用的 World
  ├─ hub + WS + pushEvent/outputTap/onRunPhase
  ├─ tools + webUi + config + facts
  ├─ profiles/cardputer、profiles/web
  └─ absolute-solver-core          内部引擎：协议、会话、有界事件队列、回执

MicroDuck / xuegeros World         独立的 robotd / KISS 安全适配
  └─ 可依赖同一 core；不复制机制
```

依赖由 World 指向 core；core 不 import Cortico 或任何具体 World。Cardputer 是 Absolute Solver World 的 profile，旧 `cortico-world-cardputer` 仅保留兼容入口。

**架构正典：[`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)。** 产品目标见 [`docs/north-star.md`](docs/north-star.md)。两者冲突时以 ARCHITECTURE 为准。

## 当前状态

- **2026-12-07 控制边界收窄**：Cortico 通过工具（MCP / World tools）让 LLM 决定动作与组合；Solver 只转发意图和原生语义事件。删除残留的设备 `action_result`、动作结果等待/缓存/超时配置，以及 profile 的 `confirm` 能力入口；不另建 Agent 程序执行框架。
- **2026-12-06 三条时间线**：机器人原生 50 Hz 不属于 Solver；适配器只 `dispatch` 意图并把语义跃迁放入有界队列；LLM 工具只有 `robot_play_motion` / `robot_stop`，只返回 `accepted` + 原生 `taskId`，结果只经 `absolute-solver.robot-event` 回流。机器播报与 Persona 回复分通道。通用动作审批、`DeviceTaskRunner`、状态轮询工具和关节参数工具均已删除。模拟验收通过，真机未运行，见[清理记录](docs/tasks/2026-12-06-three-timelines-executable-cleanup.md)。
- **World 是安装与验收单位** `packages/cortico-world-absolute-solver`：装配 hub、WebSocket、宿主事件、输出旁路、运行阶段与工具；目录/网页投影保留为能力。
- **独立 Node core 是内部引擎** `packages/absolute-solver-core`：公共协议、会话、描述符校验、有界语义事件队列和回执；要求 Node 22+，不依赖 Cortico、具体硬件或在线模型服务。
- **Cardputer 10/10 是基座的第一次真机集成验收**：语音/打字 → 主机侧 ASR → 流式回答 → 显示 → 意图工具受理 → 语义事件/TTS → L2 回执；它检验基座能否被消费者接入。
- 六块公共语义分阶段上提；路由、回执、媒体和目录仍有实现留在消费者中，具体边界见架构文档。通用动作审批链已移除；跨 Host ASR/TTS 访问许可保持独立。
- Cardputer profile 仍是**草稿**：保留原固件默认值、能力和兼容 UI；真实设备 conformance、Ayxi 固件与执行端接线仍待完成。

## 独立演示

不启动 Cortico、Coo、TTS、ASR 或硬件，在仓库目录运行：

```powershell
npm install --ignore-scripts
npm run demo
npm run doctor
npm test
npm run test:pack
```

根目录通过 npm workspaces 统一安装 `packages/*`，自动链接 World、兼容壳与 core；包的运行时依赖使用版本范围，归档不包含 sibling `file:` 路径。core 本身无运行时依赖，可在其包目录直接运行演示、自检与测试。

`npm run test:pack` 保留 core 的公开导出、包内测试、演示和自检，并把 **World 归档安装到仓库外**，经默认 `definition → preflight → create → start` 和真实回环 WebSocket 验证五步链路。测试在隔离项目中供应 core、锁定版本 ws 和 World 的归档，验证组合产物；它不证明 registry 安装或真实 Coo UI 安装（registry 安装由单独的仓库外 `npm install` 验证，见下文）。

发布状态（2026-11-28）：`absolute-solver-core@0.1.0` 已发布；`cortico-world-absolute-solver` 已发布 `0.4.0` 与补丁 `0.4.1`，当前 latest 为 `0.4.1`，World 的依赖 `absolute-solver-core@^0.1.0` 可在 registry 解析。`0.4.1` 修复本机 Coo WebUI 启用访问密码时的 401：新增 `worlds.absolute-solver.corticoWebUiPasswordSecret`（默认 secret 名 `COO_WEBUI_PASSWORD`），登录换 `cortico_session` Cookie，并补上 panel 请求的 `{ args }` 信封。`cortico-world-camera`（眼睛 World）已整体弃用并指向 `cortico-world-xuegeros`；`cortico-world-absolute-solver@0.3.1` 已弃用并提示升级到 `^0.4.1`；`cortico-world-xuegeros@0.3.7` 保留不动。仓库外空目录安装 `cortico-world-absolute-solver` 得到 core `0.1.0`、`ws` 与 11 个工具。发布顺序、弃用命令、token 规则、仓库外验证与回滚方式见 [`docs/RELEASING.md`](docs/RELEASING.md)。

演示走完 `hello → message → delta → notice receipt`，机器人路径另走 `robot_play_motion → accepted → started/completed event`，并打印回执。假设备证据必须标为 `simulated`；通过自检和 mock 不能替代 Cardputer 真机 L2 验收。

本地候选还提供录制反馈的时序验证：`npm run replay:head -- --recording FILE.ndjson --output NEW_DIRECTORY`，
对 MD-01 历史录制验证转头、持续保持、释放和回中，输出阶段证据及七种故障注入对照。
这是离线记录分析；用法、与 KISS 的比较边界及结果见
[`docs/tasks/2026-12-04-recorded-trajectory-verification.md`](docs/tasks/2026-12-04-recorded-trajectory-verification.md)。

## 源码入口

| 路径 | 内容 |
|---|---|
| [`packages/cortico-world-absolute-solver/`](packages/cortico-world-absolute-solver/) | Coo World 产品入口、hub/传输、profiles、工具、配置、网页投影 |
| [`packages/absolute-solver-core/`](packages/absolute-solver-core/) | World 内部 Node 22+ 便携引擎；协议、会话、描述符、有界事件队列、回执与假设备自检 |
| [`packages/absolute-solver-board/`](packages/absolute-solver-board/) | 板端传输：一条 SSH 会话承担全部请求（状态订阅、命令、事件转发）。不知道设备是什么，也不承载安全逻辑 |
| [`packages/cortico-world-cardputer/`](packages/cortico-world-cardputer/) | Cardputer profile 兼容壳；旧配置/工具名保留，公共运行层从 World 复用 |
| [`tools/`](tools/) | 现有 Host 投影、Live2D、访问许可等工具；网页传输是可插拔消费者 |
| [`src/`](src/) | **Legacy** Rust Hub 源码，保留作历史参考；不作为当前主入口 |
| [`schemas/`](schemas/) | Legacy Rust Hub 线协议 schema |

## 文档与记录

| 文档 | 角色 |
|---|---|
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) | **唯一架构正典**：三条时间线、三层边界、六块基座契约、便携验收、首轮真机集成 |
| [`docs/north-star.md`](docs/north-star.md) | 产品目标 |
| [`docs/RELEASING.md`](docs/RELEASING.md) | 发布顺序、deprecate 策略、token 规则、仓库外安装验证与回滚 |
| [`docs/protocol.md`](docs/protocol.md) | Legacy Rust Hub 线协议 v1，非当前 Node 基座契约 |
| [`docs/tasks/`](docs/tasks/) | 决策与验收记录 |
| [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) §9 | Cardputer 首轮验收指标与证据包 |
| [`docs/archive/`](docs/archive/) | 被取代的设计文档，只读 |

## 非目标

- 不要求 Cardputer/浏览器本地跑 ASR/TTS/LLM。
- 不把 SSH 当实时应用数据通道；SSH 只负责登录、部署、隧道和服务控制。
- 不把 `sent`、SSH 退出码或 mock 桥当成“设备已显示/已播放/已执行”。
- 不把一轮回复广播给所有在线设备，不把“在线”当“有人在场”。

## 验证

便携性先由独立包的单测、假设备闭环和 doctor 验证；真机集成以 Cardputer 连续 10/10 回合为准，见 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) §9。Ayxi 外部 mock 桥可作固件联调参照，不能替代真机 L2 证据。
