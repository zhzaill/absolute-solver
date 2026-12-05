# Absolute Solver Architecture

状态：**2026-12-01 主机设备兼容层本地候选，现场尚未加载；唯一架构正典**
取代：`docs/archive/` 下的旧设计文档
适用范围：大脑/基座/消费者边界、六块基座契约、便携验证、设备 profile、完成证据、Cardputer 首轮集成

> 本文件是架构权威。`docs/north-star.md` 保留产品目标；独立包的 README 说明公共 API；`packages/cortico-world-cardputer/CORE.md` 保留历史实现说明，其中旧的广播/审批描述不覆盖本文件；`docs/tasks/` 是决策和验收记录。

---

## 1. 三层定义与依赖方向

对 Coo 而言，Absolute Solver 的产品形态是 **`cortico-world-absolute-solver` World**；`absolute-solver-core` 是该 World 内部的便携引擎。World 持有 hub 与传输，core 提供契约、机制和可复现工具。

```text
Cortico / Persona          大脑：决策、记忆、人格
        │
cortico-world-absolute-solver
  ├─ definition / preflight / create
  ├─ hub / WS / pushEvent / outputTap / onRunPhase
  ├─ tools / webUi / config / facts
  ├─ profiles/cardputer、profiles/web
  └─ absolute-solver-core   内部引擎：契约、机制、可复现工具
```

依赖方向是 World → core；core 不 import Cortico、任何 World 或具体硬件。大脑通过 World 提供意图与事件接口；core 不拥有 Persona 或推理循环。profile 声明设备方言、缺省能力、sender key 和设备 UI，不成为第二个决策 owner。

### 1.1 六块基座契约与本轮边界

下表 `core/` 指 `packages/absolute-solver-core/src/`。

| 模块 | 基座必须统一的语义 | 当前实现与迁移边界 |
|---|---|---|
| **会话/协议** | hello、版本、caps、心跳、帧预算、每连接串行链 | `absolute-solver-core` 的 `protocol.js` / `session.js`；Cardputer 保留固件方言和默认能力 |
| **幂等/回执** | ack 缓存、L2、correlation ID、游标补投 | `core/hub.js` 上提进程内 ack、通知/播放/动作回执机制；持久化投递日志、游标补投仍待设计/迁移 |
| **审批** | 动作 digest、nonce、有效期、一次性消费、风险 fail-closed | `core/action.js` / `approvals.js` / `hub.js`；真实副作用前的消费接线由执行适配器完成 |
| **路由/受众** | origin / active / broadcast、不补发半句、单一活动音频出口 | `core/hub.js` 上提 origin 路由；World 的 `outputTap` / `onRunPhase` 是 Cortico 接线；统一 active 来源尚未实现 |
| **媒体** | PCM16/16 kHz/mono、音频窗口、麦克风/扬声器互斥 | `core/audio.js` / `session.js` / `hub.js` 提供基础机制；ASR/TTS 服务适配由 Absolute Solver World 持有 |
| **目录/发现** | 服务状态事实、在线≠可用 | Absolute Solver World 的目录工具与 `webUi`；公共发现契约尚未上提至 core |

“归基座”是语义所有权，不能据此宣称六块已经迁移完成。具体硬件驱动、安全租约和 Cortico 事件翻译属于消费者/适配器。

### 1.2 消费者的角色

- Cardputer 是 Absolute Solver World 内的 profile，保留设备/固件方言、caps、sender key 与兼容 UI。旧 `cortico-world-cardputer` 保留为兼容壳，复用同一运行层，不再独立维护 hub/传输/Cortico 接线。
- Microduck 薄适配器由鸭仓 `cortico-world-microduck/adapter` 公开出口维护，Solver World 注册并路由，core 统一请求/审批/回执；驱动不进入 core。独立鸭 World 保留兼容入口，同设备只选一个事件/执行 owner。xuegeros 等尚未迁移，不能从 Microduck 模拟通过推断其他设备兼容。
- 网页投影、`/services` 和访问许可是 Absolute Solver World 的工具与网页能力；继续复用 Coo 原页面，不新增 renderer。外部 `tools/host-projection.mjs` 仍承担原网页服务，本轮没有将其搬入 npm 归档，也未拆成名为 `transport-web` 的包。World 本身持有的是设备 WebSocket 传输。
- Rust Hub 明确为 **legacy**；当前主入口和 CI 面向 Node 基座，其源码和旧 schema 不与新契约并列。

### 1.3 首次真机集成

**Cardputer 的完整交互回合验证基座能否被消费者接上**：

```text
操作者在掌机上说话/打字
→ 主机侧 ASR 转写
→ Cortico 决策并流式回答
→ 掌机显示 delta 与 phase
→ 操作者在掌机按键审批一个具体动作
→ 主机执行并回读状态
→ TTS 下行到掌机扬声器
→ 掌机回 notice_ack / playback_ack
```

Cardputer 10/10 是第一次集成验收（§9），不是基座的产品定义。PC/服务器、浏览器 Live2D、MicroDuck 是其他消费者及其 profile。

---

## 2. 便携验收与运行平面

2026-12-01 候选新增主机设备契约、公开 profile 注册、World 适配器注册/查询/调用和
单活动设备对话保护；wire-v1 不变。详细 API、配置、生命周期、模拟标记及未完成项
见 [主机设备适配契约](DEVICE-ADAPTERS.md)，属于本架构的候选补充。Core 0.1.1 /
World 0.4.2 / Cardputer 壳 0.1.1 / 鸭包 0.1.1 仍未发布或加载现场。

### 2.1 三条硬标准

1. **零环境依赖**：Node 22+；公共包可单独安装、单独测试；不 import Cortico、任何 World，不碰具体硬件。
2. **能自证**：提供 conformance harness 与 doctor；假设备明确自报 `simulated`，输出也保留模拟标记；mock 通过只证明模拟契约闭环。
3. **能独立演示**：一条命令拉起基座与假设备，走完 `hello → message → delta → confirm → receipt` 并打印回执；不依赖服务器、Coo、TTS、ASR 在线。

仓库入口：`npm run demo`、`npm run doctor`、`npm test`。独立包位于 `packages/absolute-solver-core`；打包后使用它自己的 API 和验证入口，不要求消费者读取 Cardputer 源码。

doctor 只能报告它实际检查的本地环境和模拟契约，不把模型服务可用、真机在线或物理执行成功当作已验证事实。

### 2.2 运行平面

| 平面 | 负责 | 不负责 |
|---|---|---|
| **决策面** | Cortico/Persona：记忆、人格、工具选择、受众意图 | 不把决策复制给基座或设备 |
| **基座机制** | 协议校验、许可消费、证据关联、确定性路由 | 不运行 Persona，不选择任务或推断谁在场 |
| **管理面** | SSH：登录、部署、隧道、服务控制、主机身份校验 | 不承载实时对话、音频、审批数据 |
| **应用面** | WSS（设备）；HTTPS/SSE（浏览器） | 不替代 SSH 的账户权限 |
| **算力面** | 由 profile 决定：主机侧模型或本机模型 | 不要求所有设备运行同一套模型 |
| **终端面** | 输入、屏幕、扬声器、麦克风、审批键 | 不假装本地有 LLM，不伪造完成证据 |

### 2.3 World 分发与安装验收

- Coo 的安装/启用单位是 World；core 的独立演示只验证内部引擎，不代替 World 的装配验证。
- 本地候选 World manifest 使用 `absolute-solver-core: ^0.1.1`；仓库内 npm workspaces 自动链接，归档内不携带 sibling `file:` / `link:` / `workspace:` 运行时依赖。该候选未发布，既有发布记录不自动更新为本候选。
- 本轮按 **core 独立公开包** 准备依赖声明；这是推荐发布方案，尚未执行 registry 发布。正式使用 registry 安装前先发布 core，再发布 World。兼容 Cardputer 壳同样使用版本依赖。
- `npm run test:pack` 先保留 core 仓库外验收，再在另一个空目录供应 core、锁定版本 ws 与 World 归档，离线安装并加载默认 definition，走 `defaults → preflight → create → start`。
- World 验收通过真实回环 WebSocket 走 `hello → message(host.pushEvent) → delta(outputTap)/phase → confirm → notice_ack receipt → stop`；审批检查原 nonce 消费与重放拒绝，结果保留 `simulated: true` 和 `physicalAcceptance: not_run`。
- 组合归档安装成功不等于 registry 已发布，也不等于真实 Coo UI 安装成功或 Cardputer 真机 L2 验收；这些事实分别记录。

**SSH 的定位已改变**：SSH 是管理面，不再是应用数据通道。应用数据走 HTTPS/WSS；SSH 隧道可以作为部署或特殊网络下的承载方式，但协议语义不依赖 SSH。

---

## 3. 设备 profile

| Profile | 角色 | 模型位置 | 决策 | 应用传输 | 典型能力 |
|---|---|---|---|---|---|
| Cardputer ADV | 终端 | **主机侧** | Cortico 主机 | WS 7789；部署时由 TLS/可信隧道保护 | 文本、屏幕、审批键、麦克风、扬声器 |
| 浏览器 Live2D | 终端 | **主机侧** | Cortico 主机 | HTTPS + SSE/WSS | 对话、人物渲染、TTS 播放、可选麦克风 |
| PC/服务器 | 算力节点 + 终端 | **本机** | 该主机上的 Cortico | WSS/HTTPS | 本地 ASR/TTS/LLM、完整会话、工具 |
| MicroDuck | 身体 + 终端 | **主机侧** | Cortico 主机 | WSS + robotd | 遥测、动作、相机、可选屏幕/麦克风 |

### 3.1 Profile 契约

每个 profile 应描述以下信息（目标契约示例，尚非独立强制校验 schema）：

```json
{
  "id": "cardputer-adv",
  "role": "terminal",
  "models": "host",
  "decision": "cortico-host",
  "transports": ["wss"],
  "caps": ["text", "display", "confirm", "audio"],
  "evidence": {
    "notice": "L2",
    "tts": "L2",
    "tool": "L2"
  },
  "safety": {
    "highRiskAlwaysConfirm": true,
    "allowPermanentApproval": false
  }
}
```

- `models: host` 表示设备不做本地推理；`models: local` 表示该主机自己跑 ASR/TTS/LLM。
- `role: terminal` 不拥有决策权；`role: compute` 可以在本机运行 Cortico；`role: body` 的执行权仍在 Cortico + 设备安全层。
- profile 不是权限来源。设备能做什么仍由 Cortico 决策、设备能力声明和操作系统/服务权限共同决定。

### 3.2 不做的 profile 设计

- 不要求 Cardputer/浏览器本地跑 LLM。
- 不把 SSH 当实时应用数据通道。
- 不为每个 profile 造第二套决策 owner。
- 不让 World 适配器替 Persona 决定“投影什么”。

---

## 4. 大脑意图与基座机制

- **Cortico/Persona**：决定回答什么、调用什么工具、向谁发起交互；处理记忆和人格。
- **Absolute Solver**：按共同契约校验版本、能力、许可、证据和受众；风险与授权门槛不能被大脑或消费者跳过。
- **World/适配器**：把 Cortico 事件与基座接口互译，声明消费者能力，连接服务和驱动。
- **Host/设备**：执行 I/O、显示、播放、采集，维护本地硬件安全约束；不扩展权限。
- **SSH**：管理面，按账户权限行事；不成为第二套授权模型。

受众意图由大脑提供；origin 绑定、拒绝广播、许可的一次性消费是基座机制。设备仍可因本地安全约束拒绝执行，任何层都不能把缺失许可解释为同意。

---

## 5. 完成证据（L0–L3）

| 级别 | 证明什么 | 例子 |
|---|---|---|
| **L0 sent** | 数据已写入连接/命令 | `sent` 计数、SSH 退出码 0 |
| **L1 transport ack** | 对端协议栈收到 | WebSocket `ack {ok:true}` |
| **L2 rendered/played/executed** | 设备/执行端确认实际完成 | `notice_ack`、`playback_ack`、带关联 ID 的工具结果 + 回读 |
| **L3 human-observed** | 人看见/听见 | 截图、录像、现场确认 |

### 5.1 最低证据级别

| 结果 | 最低级别 | 必需证据 |
|---|---|---|
| 通知上屏 | **L2** | `notice_ack {id, displayedAt}` |
| TTS 出声 | **L2** | `playback_ack {id, startedAt, finishedAt, bytes}` |
| 工具执行 | **L2** | 带 `correlationId` 的工具结果；有副作用时附执行后状态回读 |
| 高风险审批 | **L2 + 人工** | 设备上的 `confirm` 选择 + 执行端回执 + 回读 |
| 在线/连接 | **L1** | `welcome`/心跳；**不等于投影成功** |

### 5.2 规则

- **在线只表示连接可达**，不算投影成功。
- **前台设备的 L2 回执才算送达**；不推断现场是否有人。
- 敏感操作仍需明确的人为确认，不能拿“设备在线”代替。
- 没有 L2 的 `sent`/退出码只能写成 L0，不能写成“已显示”“已播放”“已执行”。
- 有副作用的工具必须回读状态；回读失败或与批准摘要不符，按失败处理。

---

## 6. 受众与隐私

### 6.1 默认受众

| 帧 | 默认受众 | 允许广播？ |
|---|---|---|
| `delta` | 发起本轮对话的设备 | 否 |
| `phase` | 发起设备；明确订阅的观察者 | 否 |
| `confirm` | 发起设备 | 否 |
| `notice` | 发起设备 | 仅限明确标记为非敏感的公开状态 |
| TTS 音频 | 发起设备 | 否 |
| 工具结果 | 发起设备 + Cortico | 否 |

### 6.2 规则

- **默认 `audience: origin`**：一轮回复只回发起对话的设备。
- **`notice` 默认也发 origin**；只有 `sensitivity: "public"` 且显式 `broadcast: true` 的状态通知才允许广播。
- 回复正文、审批内容、TTS、工具结果**永不广播**。
- 设备在线不等于有人在场；前台 L2 回执才算送达。
- 发起设备中途断开时，回复不自动改发其他设备；由 Cortico 决定是否重投或等待重连。
- 需要“当前设备”语义时，由 Cortico 选择，不由 World 猜。

---

## 7. 审批与授权

### 7.1 动作摘要

审批绑定的是一个**规范化动作摘要**，不是调用方自定义的字符串 key：

```json
{
  "action": {
    "tool": "shell.exec",
    "args": { "command": "rm -rf build", "cwd": "/repo" },
    "target": "host-166",
    "risk": "destructive",
    "summary": "删除 host-166 上的 /repo/build"
  },
  "digest": "<sha256 of canonical action>",
  "nonce": "a1b2c3d4e5f6",
  "expiresAt": "2026-11-26T12:01:00.000Z"
}
```

- `action` 只含 `tool/args/target/risk/summary`；`digest = sha256(canonical_json(action))`。
- `nonce` 和 `expiresAt` 是每次请求的防重放字段，不进入 digest；同一动作可在“本会话/永久”里复用，但每次执行都要消费新 nonce。
- 公共实现使用稳定 JSON（对象键排序、数组保序），不改写参数字符串。执行适配器如需路径规范化，必须在生成摘要之前完成，并执行同一份规范化参数。
- 设备屏幕显示 `summary`、目标、风险级别和 digest 短码；高风险动作显示实际命令/参数。
- 执行端必须携带 `action`/`digest`/`nonce`/`expiresAt`；实际执行内容与批准摘要不一致或过期时中止并记录失败。

### 7.2 许可语义

| 选择 | 语义 |
|---|---|
| 1 同意一次 | 只对当前 digest + nonce 生效；消费即失效 |
| 2 拒绝 | 不执行；记录拒绝 |
| 3 本会话 | 只对**同一 digest** 在进程内复用；World 重启失效 |
| 4 永久 | 只对**同一 digest** 落盘；高风险动作不允许 |

- **审批不再绑定自由 `key`**；历史 `key` 只作为展示/分类，不作为放行依据。
- `allow_session` / `allow_always` 必须校验 digest、target、expiresAt；任何字段变化都重新询问。
- 一次性 nonce 防止重放；同一 `requestId`/`nonce` 重复批准不得二次执行。
- 批准后的重放必须被拒绝。

### 7.3 高风险清单（每次确认，禁止永久）

- 任意 shell 执行；
- 文件删除或覆盖；
- 部署和配置写入；
- 机器人运动；
- 跨主机访问；
- 凭据或权限变更；
- 对外发布或传输数据。

高风险动作只允许“同意一次”；`3`/`4` 在设备上显示为不可用或直接拒绝。服务端按工具名 fail-closed 判定：只有 `read/get/list/search/inspect/observe/status` 前缀的工具且声明 `risk: read` 才允许记住许可；未知工具一律按高风险。

---

## 8. 基座线协议 v1 与消费者方言

> 下面的握手、帧预算、文本拆分、回执和审批语义属于独立基座，消费者不得另造一套。第一刀保留线协议 v1 的兼容形状；Cardputer/Ayxi 固件及真机 conformance 仍待完成。

### 8.1 方向

- **设备 → 中控**：全部带 `type`，没有 `t`。
- **中控 → 设备**：握手/控制帧带 `type`；模型流和运行阶段带 `t`。
- 文本帧完整 UTF-8；单帧 ≤ 4096 B；桥只按码点拆帧，不截断、不替换。

### 8.2 设备 → 中控

| 帧 | 形状 |
|---|---|
| `hello` | `{type:'hello', v, token, deviceId, deviceKind, fw, maxFrameBytes, caps, simulated?}`；首帧，10 s 内；假设备必须 `simulated:true` |
| `message` | `{type:'message', id, text, mode:'interrupt'|'queue'}`；触发时机由设备选：interrupt→`interrupt`，queue→`piggyback` |
| `confirm` | `{type:'confirm', id, requestId, choice:1|2|3|4}` |
| `ping` | `{type:'ping', id?}` |
| `pong` | `{type:'pong', id?}` |
| `audio_start` | `{type:'audio_start', id?, sampleRate:16000, format:'pcm16', channels:1}` |
| `audio_end` | `{type:'audio_end', id?}` |
| `audio_cancel` | `{type:'audio_cancel', id?}`；音频窗口取消，不是审批取消 |
| `notice_ack` | `{type:'notice_ack', id, displayedAt}`；L2 通知回执；host 已支持，固件待补 |
| `playback_ack` | `{type:'playback_ack', id, startedAt, finishedAt, bytes}`；L2 TTS 回执；host 已支持，固件待补 |
| `action_result` | `{type:'action_result', correlationId, ok, readback, detail?}`；设备侧执行结果与回读；host 已支持，设备动作待补 |

### 8.3 中控 → 设备

| 帧 | 形状 |
|---|---|
| `welcome` | `{type:'welcome', v, server, deviceId, maxFrameBytes}` |
| `ack` | `{type:'ack', id, ok, error?, cursor?}` |
| `error` | `{type:'error', code, message}` |
| `pong` | `{type:'pong', id?}` |
| `delta` | `{t:'delta', text, refusal?, part?, total?}`；仅 origin |
| `phase` | `{t:'phase', state, round?, running, retryAt?, enteredAt}`；仅 origin/订阅观察者 |
| `round_end` | `{t:'round_end'}` |
| `abort` | `{t:'abort', reason}` |
| `notice` | `{type:'notice', id, title?, level, text, part?, total?, broadcast?}`；需要 `display`；默认 origin |
| `confirm` | `{type:'confirm', requestId, action, digest, nonce, expiresAt, options, text, part?, total?}`；host 已实现 |
| `audio_start` | `{type:'audio_start', id?, sampleRate, format, channels, bytes}` |
| `audio_end` | `{type:'audio_end', id?}` |
| `transcript_final` | `{type:'transcript_final', text, part?, total?}` |

**没有 `confirm_cancel` 帧。** 第一个有效选择结算后，其它设备不收到撤回帧；它们按 `expiresAt` 到期，迟到选择得到 `ack ok:false`。

### 8.4 能力

- `caps` 必含 `text`。
- `display` → 允许接收 `notice`。
- `confirm` → 允许接收 `confirm` 并回 `confirm`。
- `audio` → 允许上下行音频。
- 未声明能力不发送对应帧。
- 中立基座缺省 `deviceKind:'generic'`、`caps:['text']`；Cardputer 适配器可提供自己的兼容默认值。`simulated` 只能是布尔值，省略该字段不能证明是真机。

### 8.5 幂等与连接

- `message`/`confirm` 的 `id` 在 24 h 内幂等；重复 id 返回原 ack，不重复执行。
- 同一 `requestId`/`digest`/`nonce` 只结算一次；批准后的重放拒绝。
- hello 首帧 10 s 内；版本不匹配先 `error protocol_version` 再 close 4400。
- 心跳 30 s × 2 失联断；单帧 >4096 B close 1009。
- 同 `deviceId` 新连接替换旧连接（close 4000）。
- 当前 ack 缓存只在进程内；重启后不具备跨进程幂等保证。游标补投不能重放半句 delta，需另行定义可恢复的完整结果/事件契约。

### 8.6 Cardputer 方言与设备责任

- `deviceKind`、固件版本、默认 caps、Cortico 的 `senderKey` 映射和工具 `cp_*` 属于 Cardputer 适配器。
- 设备 UI 显示中文/emoji、审批参数和 digest 短码；只有实际完成显示/播放后才发对应回执。
- ES8311 的 Mic/扬声器切换、按键和屏幕驱动属于固件；基座只维护音频格式、窗口和互斥契约。
- `outputTap` 只转发正文/拒答，`onRunPhase` 连接阶段事实；不转发模型内部推理，不因新连接补发半句。

---

## 9. 首次真机集成验收（Cardputer）

本节验证基座与首个真实消费者的集成。独立假设备演示通过不等于本节通过；模拟证据必须保留 `simulated` 标记，不能记入真机 10/10。

### 9.1 功能

1. 真实设备连续完成 **10/10** 回合。
2. 每回合：语音/打字 → ASR → Cortico 回答 → delta/phase 上屏 → 设备按键审批 → 执行回读 → TTS 出声。
3. **不得发生重复执行或重复播放**。
4. 每次批准后的重放必须被拒绝。
5. TTS 收到 `playback_ack`；至少现场确认一次确实听见声音。
6. 通知收到 `notice_ack`；至少现场确认一次屏幕确实显示。

### 9.2 性能

预热后测量 **30 轮**：

- `audio_end` → `transcript_final` p95 ≤ **2 s**。
- `transcript_final` → 首个回答片段 p95 ≤ **2 s**。
- 断线后 **10 s 内**恢复，恢复后当前阶段/结果可见。

### 9.3 证据

验收包必须包含：

- `deviceId`、`correlationId`、`requestId`/`digest`/`nonce`；
- 主机侧事件日志与设备侧 ack；
- 通知/播放的 L2 回执；
- 工具执行结果与副作用回读；
- 至少一次现场录音/录像或操作者签字；
- 不得用 mock 桥、截图或“sent 计数”替代真实设备 L2 证据。

---

## 10. 迁移顺序与当前边界

- **第一刀**：协议、会话、审批及所需的 hub/audio 机制上提到 `absolute-solver-core`；Cardputer 通过适配/兼容入口消费同一实现；提供独立假设备闭环和 doctor。
- **后续公共机制**：持久化回执与游标补投、active 来源、目录发现契约；网页投影/服务目录/访问许可最终可独立成网页传输消费者。公共机制一旦上提，原 World 不再保留另一份实现。
- **真实消费者接线仍待完成**：Ayxi 固件协议与回执；执行端在真实高风险工具副作用前消费 `consumeApproval`；副作用后回读状态；完成 Cardputer 真机 conformance 与 §9 验收。
- Ayxi 的 `mock-bridge` 可作外部线级参照；本仓库独立包的 harness 是便携验证入口。两者均不替代真实设备的显示、播放与执行证据。

---

## 11. 开放风险

- 无 TLS 时 WSS 不可用；生产必须 wss 或可信隧道。
- 共享 token 不是设备级身份；设备级密钥/轮换未定。
- `notice_ack`/`playback_ack` 的可信度：设备可能误报；需要设备侧单调计数与签名/关联 ID。
- 动作摘要规范化必须跨语言一致（Rust/Node/固件），否则 digest 不匹配。
- `active` 受众需要明确的“当前设备”来源；在未定义前只用 `origin`。
- 高并发/多设备审批的公平性与超时策略未定。
- PC/服务器本地模型与主机侧模型的切换/故障转移未定义。

---

## 12. 文档权威

| 文档 | 角色 |
|---|---|
| `docs/ARCHITECTURE.md` | **唯一架构正典** |
| `docs/north-star.md` | 产品目标，指向本文件 |
| `packages/absolute-solver-core/README.md` | 独立基座 API、演示和验证入口 |
| `docs/protocol.md` | Legacy Rust Hub 线协议 v1；不定义当前 Node 基座契约 |
| `packages/cortico-world-cardputer/CORE.md` | Cardputer 历史实现细节，从属于本文件及独立包当前实现 |
| `docs/tasks/` | 决策与验收记录，保留 |
| `docs/archive/` | 被取代的设计文档，只读 |
| `README.md` | 入口索引 |
