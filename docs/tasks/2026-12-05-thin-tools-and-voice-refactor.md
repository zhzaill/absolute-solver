# 薄工具执行层与可打断语音 · 分阶段实施计划

- 日期：2026-12-05
- 状态：**计划草案**。未删除代码、未改运行环境、未连接机器人、未发布。
- 适用仓库：`D:\11\Projects\Absolute Solver`
- 基线（2026-12-05 本机实测）：
  - `npm test`：**102/102 通过**，1.208 s。
  - `npm run doctor`：**7/7 检查通过**，检查项仍包含 `confirm`。
  - `npm run test:pack`：core 外部安装 **62/62 测试通过**；demo、doctor、World WebSocket smoke 均通过，验收链仍是 `hello → message → delta → confirm → receipt`。
  - Node `v24.12.0`（包要求 `>=22`）。
- 关联文档：
  - [`docs/ARCHITECTURE.md`](../ARCHITECTURE.md)
  - [`docs/DEVICE-ADAPTERS.md`](../DEVICE-ADAPTERS.md)
  - [`docs/tasks/2026-12-02-world-llm-machine-control-framework.md`](2026-12-02-world-llm-machine-control-framework.md)（本计划取代其默认产品口径）
  - [`docs/tasks/2026-10-26-tts-segmented.md`](2026-10-26-tts-segmented.md)（分段 TTS/打断的历史设计，行为可借鉴，代码不搬）

---

## 0. 结论

这次改造的重心不是“再补一层更聪明的审批”，而是把**模型到设备**的路径缩短到一次工具调用，并把**语音**做成可打断的双向流。具体是四个决定：

1. **模型只看见具体动作**：`robot_play_motion` / `robot_move_head` / `robot_status` / `task_status` / `task_cancel`。不再看见 `mode`、`requestId`、`digest`、`nonce`、`expiresAt`、`capability` 查询、`observe/evaluate/goalOutcome`。
2. **执行器只做进程内任务管理**：关联号、去重、超时、串行队列、取消、一次终态事件。没有审批 broker，没有授权状态机。
3. **语音按“持续采集 → 服务端 VAD 切句 → ASR → Coo”与“文本增量 → 按句 TTS → 播放队列”实现**；打断是一个统一入口，停止播放、取消 TTS、清空队列、请求宿主中断、丢弃旧 epoch。
4. **旧审批链先隐藏、后删除**：阶段 1 让模型看不见旧工具；阶段 5 再删文件、导出、配置、测试和文档，避免第一阶段被清理工作拖住。

安全边界不后移也不前移：**电机限位、速度、急停、租约、手柄接管仍在驱动端（KISS/robotd）**；求解器不再要求模型每次调用前证明“有资格执行”，但也不会把驱动端的安全检查搬进模型回合。

---

## 1. 现状核对

### 1.1 现有设备调用链（本次要拆的）

模型侧工具在 [`adapter-tools.js`](../../packages/cortico-world-absolute-solver/src/adapter-tools.js:26)：

- `solver_device_query`：查能力、可用原因、模式、证据。
- `solver_device_observe`：只读观察，生成 `observation/v1`。
- `solver_device_invoke`：必须带 `deviceId`、`capability`、`requestId`、`mode`、`args`，physical 还要带 `approval {digest, nonce, expiresAt}`。
- `solver_device_status` / `solver_device_cancel`：按原 `requestId` 追踪。
- `solver_device_evaluate`：用 `facts.*` 条件和 observation 评估目标。
- `solver_device_confirm`：为确定的 physical 请求申请一次性许可。

执行侧在 [`devices.js`](../../packages/absolute-solver-core/src/devices.js:116) 的 `DeviceRequestBroker`：

- `normalizeRequest` 固定 `mode`（`read` / `shadow` / `physical`）。
- `#invoke` 先 `describe()`，再检查 `supported`、`available`、`modes`，physical 还要 `consumeApproval`（[`devices.js:180`](../../packages/absolute-solver-core/src/devices.js:180)）。
- `observe` / `evaluateGoal` / `goalOutcome` 是模型可调用的目标判定链（[`devices.js:198`](../../packages/absolute-solver-core/src/devices.js:198)、[`devices.js:235`](../../packages/absolute-solver-core/src/devices.js:235)）。
- 注册与加载在 [`adapters.js`](../../packages/cortico-world-absolute-solver/src/adapters.js:28)，构造函数把 `consumeApproval` 注入 broker。

审批服务在：

- [`approvals.js`](../../packages/absolute-solver-core/src/approvals.js:18) 的 `ApprovalStore`（session/always 两种记忆）。
- [`action.js`](../../packages/absolute-solver-core/src/action.js:86) 的 `normalizeAction`、digest、risk、fail-closed 判定。
- [`hub.js`](../../packages/absolute-solver-core/src/hub.js:321) 的 `requestConfirm` / [`hub.js:472`](../../packages/absolute-solver-core/src/hub.js:472) 的 `consumeApproval`，以及 `pendingConfirms`、`confirm` 帧处理。
- World 还注册了通用 `solver_confirm`（[`runtime.js:237`](../../packages/cortico-world-absolute-solver/src/runtime.js:237)）和访问/串门工具（[`world.js:155`](../../packages/cortico-world-absolute-solver/src/world.js:155) 起）。

提示词把这些流程写成了模型必须遵守的手续：[`RUNTIME_PROMPT.md`](../../packages/cortico-world-absolute-solver/src/RUNTIME_PROMPT.md:20) 起。

### 1.2 现有语音链（本次要补的）

- 上行：设备按住说话 → `audio_start` → PCM 帧 → `audio_end` → [`hub.js:820`](../../packages/absolute-solver-core/src/hub.js:820) 的 `#finishAsr` → [`asr.js:25`](../../packages/cortico-world-absolute-solver/src/asr.js:25) 上传整段 WAV → `pushUserMessage({ mode: 'interrupt' })`。没有 VAD、没有持续流、没有端点检测。
- 下行：`outputTap` 只在 `onRoundEnd` 时把整轮正文交给 `hub.speak`（[`runtime.js:347`](../../packages/cortico-world-absolute-solver/src/runtime.js:347)）；[`tts.js:61`](../../packages/cortico-world-absolute-solver/src/tts.js:61) 把整段文本按句切分后**串行合成完再返回整块 PCM**；`hub.speak`（[`hub.js:606`](../../packages/absolute-solver-core/src/hub.js:606)）一次性发一整个 `audio_start → chunks → audio_end`，并等 `playback_ack`。
- 互斥：录音窗口打开时拒绝放音，放音期间拒绝 `audio_start`（`hub.speak` 的 `speakerBusy` / `recording` 检查）。这不是可打断语音，是半双工对讲。
- 没有下行停止帧：协议里只有设备→Hub 的 `audio_start/audio_end/audio_cancel`（[`protocol.js:352`](../../packages/absolute-solver-core/src/protocol.js:352)），Hub→设备没有 `audio_stop`。`speech.start` 只存在于 legacy Rust 文档，不在当前 Node 协议。
- 宿主中断：`outputTap.onAbort` 会被 Coo 调用；但 World 没有主动请求宿主中止的入口。`pushUserMessage` 已经在用 `trigger: 'interrupt'`（[`runtime.js:461`](../../packages/cortico-world-absolute-solver/src/runtime.js:461)），可作为打断请求的现成通道，但需要确认宿主对非用户消息事件的处理语义。

### 1.3 机器人侧的现实约束

外部 Microduck 适配器（`D:\11\Projects\microduck-rl-official\tools\coo-world-microduck\src\adapter.js`）当前只声明：

- `observe`、`health`：只读。
- `motion.head.look_left_and_center`：仅 `shadow`，`physical` 直接拒绝（`validate()` 返回 `physical_execution_disabled`）。
- KISS 的物理演出入口是 `POST /api/performance`，`mode: "physical"`，需要 `X-Control-Token`、现场 profile、支撑/租约/手柄接管条件；动作幅度由板端固定 profile 决定，**脚本不能覆盖**。2026-12-03 现场已有一次“左看回中”的真实动作证据，但这是 KISS 链路的证据，不是 Solver 直接调用链的证据。
- 因此：`robot_play_motion('look_left_and_center')` 可以做成真实动作；`robot_move_head(yaw, pitch, duration)` 在 MicroDuck 上没有诚实的实现，除非 KISS 暴露参数化头部目标。第一阶段不能假装它可用。

如果目标机换成 Reachy Mini，头部参数化、麦克风阵列、扬声器和相机的能力不同，适配器实现不同，但**工具名和调用方式不变**。这是本计划把适配器与工具层分开的原因。

### 1.4 工作树状态

计划初记为 37 项；阶段 0 实际执行前 `git status --porcelain` 计数为 **38 项**修改/未跟踪，全部纳入检查点。审批链、适配器、trajectory、录制验证等大多还没有提交。不能靠“文件旧/改过”判断去留，也不能整库重置。阶段 0 必须先做检查点。

---

## 2. 目标与不变量

目标调用链：

```text
麦克风 → VAD / ASR → Coo / Persona
                         │
              ┌──────────┴──────────┐
              │                     │
         回答文本流              具体设备工具
              │                     │
         TTS → 播放           执行器 → 设备
              │                     │
          可随时打断          结果 / 后台任务事件
```

不变量（每个阶段都要满足）：

1. **大脑决定做什么，World 负责连接与执行，驱动负责安全。** 三者不互相代替。
2. **模型参数里没有审批、模式、资格证明。** 设备是真机还是模拟，由启动配置决定，不由模型选。
3. **短动作返回结果；长动作立即返回 `taskId`；完成/失败只投递一次事件；查询和取消都指向原任务。**
4. **未知保持未知。** 超时、失联、缺回执返回 `unknown` 或原始原因；不伪报完成，不自动重发动作。
5. **打断只打断语音回复。** 机器人动作只由“停止”意图或 `task_cancel` 处理。
6. **同一套工具名在模拟与真机间不变。** 差异只在适配器、能力和证据。
7. **进程内保证就是进程内保证。** 去重、事件、任务表重启即失效，文档要写明。
8. **文本、显示、WebSocket 设备链路继续可用。** 不因为改造设备动作而破坏现有 `delta/phase/notice`。

---

## 3. 阶段总表

| 阶段 | 周期（人日，不含现场等待） | 交付 | 退出条件 |
|---|---:|---|---|
| 0. 基线、检查点、验收夹具 | 0.5 | 可回退检查点、基线记录、假设备/慢任务夹具 | 能一键回到改造前；基线数字可复核 |
| 1. 一个动作直接执行 | 3–4 | `TaskRunner`、`robot_*` 工具、sim/KISS 适配器、提示词 | “向左看”一次调用执行；无审批往返；真机或明确硬件阻塞记录 |
| 2. 后台任务、状态、取消、事件 | 2–3 | 长任务 `taskId`、`task_status/cancel`、一次终态事件、串行队列 | 长动作时能继续聊天；能查、能取消；超时/失联明确 |
| 3. 语音输入/输出/打断（笔记本） | 4–6 | 持续采集、服务端 VAD、按句 TTS、播放队列、统一打断 | 播放中开口能停；旧音频不复活；ASR 失败不伪造 |
| 4. 机器人 I/O 切换 | 2–4 | 机器人麦克风/扬声器、AEC/半双工回退、延迟测量 | 同一套会话与工具；机器人上复验阶段 1–3 的关键项 |
| 5. 清退旧入口 | 1–2 | 删除审批/访问/串门旧链，更新导出、配置、测试、文档、版本 | 全仓无悬空引用；`npm test` / `test:pack` / demo / doctor / smoke 通过 |

优先顺序按用户要求：**先打通真实动作 → 再后台任务与取消 → 再语音打断 → 最后清退**。阶段 1 结束时求解器必须已经“能用”，而不是等语音完成才可用。

---

## 4. 阶段 0 — 基线、检查点、验收夹具

### 目标

在动任何删除之前，先让“改坏了能回去”成为事实，并把验收所需的假设备准备好。

### 改动

1. **检查点**
   - 新建本地分支：`git switch -c wip/thin-tools-2026-12-05`。
   - 把当前 37 项修改/未跟踪全部提交为检查点：`git add -A && git commit -m "chore: checkpoint before thin-tools refactor"`。
   - 不推送远端；若用户不希望产生提交，退化为 `git stash create` + `git bundle create` 到仓库外。
   - 记录 `git rev-parse HEAD` 到本任务文档的“证据”一节。

2. **基线记录**
   - `npm test` → 102/102（已实测）。
   - `npm run doctor` → 通过（仍含 `confirm`）。
   - `npm run test:pack` → 通过（仍含 `confirm`）。
   - 记录到 `D:\11\Logs\2026-12-05-thin-tools-voice.md` 的“证据”段。

3. **验收夹具**
   - `packages/absolute-solver-core/test/fixtures/sim-adapter.mjs`：内存设备，支持 `play_motion`、`move_head`、`status`，可注入延迟、失败、取消未确认、失联。
   - `packages/absolute-solver-core/test/fixtures/slow-adapter.mjs`：执行 5 s 的长动作，用于阶段 2。
   - `tools/laptop-device/`：阶段 3 的浏览器设备端骨架（先只放连接与 hello，音频后补）。
   - `tools/task-acceptance.mjs`：不经过 Coo，直接调用 World 工具/执行器的验收脚本，输出 JSON 证据。

4. **命名与版本**
   - 新工具名先定：`robot_move_head`、`robot_play_motion`、`robot_camera`、`robot_status`、`task_status`、`task_cancel`、`robot_stop`。
   - 旧工具名保留到阶段 5 再删；阶段 1 先不再注册。
   - 版本策略：core `0.2.0`、World `0.5.0`（破坏性变更），阶段 5 再改 `package.json`，不提前发布。

### 验收

- 检查点存在，`git diff` 为空（相对检查点）。
- 基线三个命令的数字记录在案。
- 夹具能被现有测试运行器加载（即使还没有用例）。

### 回退

- `git reset --hard <checkpoint>` 或 `git switch` 回原分支；不删除任何未跟踪文件。

---

## 5. 阶段 1 — 一个动作直接执行

### 目标

用户说“向左看”，模型只调用一次工具，World 直接执行，没有 confirm / digest / nonce / mode / requestId 往返。模拟设备与真机使用同一套工具参数。

### 5.0 第一阶段最小切片

为了避免阶段 1 又变成“框架建设”，先只做这条竖切：

- **一个适配器**：`sim`（离线必过）+ `kiss`（现场可用时）。
- **一个动作**：`robot_play_motion('look_left_and_center')`。
- **一个工具入口**：`robot_play_motion`；`robot_status` 只做最小状态。
- **一个验收脚本**：`tools/task-acceptance.mjs --adapter sim|kiss --action look-left`。
- **一段提示词**：告诉模型“调用它、看结果、不要伪造”。
- **一组测试**：直接执行、超时、同 callId 去重、simulated 标记。

`robot_move_head`、`robot_camera`、后台任务都排在这条竖切通过之后。

### 5.1 执行器（core）

把 [`devices.js`](../../packages/absolute-solver-core/src/devices.js) 从“请求 broker + 观察 + 目标评估”改成“任务执行器”。建议保留文件名，减少 import 抖动；导出新类 `DeviceTaskRunner`。

职责：

- 注册/注销适配器；单设备默认，无 `deviceId` 参数。
- `run(action, args, { callId, timeoutMs, signal })`：
  - 生成或复用 `callId`；同一 `callId` 的重试返回同一任务结果，不重复执行。
  - 按执行器（如 `head`）串行排队；不同执行器可并行。
  - 等待适配器回执；超过 `timeoutMs` 返回 `state: 'unknown', reason: 'adapter_timeout'`，不自动重试。
  - 短动作直接返回 `completed`；适配器返回 `taskId` 且未终态时返回 `running`。
- `status(taskId)` / `cancel(taskId)`：只查/只取消原任务；取消受理不等于停稳。
- 终态事件回调：`onTerminal(task)`，由 World 投递一次。
- `close()`：拒绝新任务、取消等待、通知适配器停止。

新执行器不再包含（旧 `hub`/`approvals` 里的审批代码阶段 5 再删）：

- `normalizeRequest` 的 `mode`；
- `consumeApproval`、`deviceRequestAction`；
- `observe`、`evaluateGoal`、`goalOutcome`、`observation` 缓存；
- `physical` / `approved` / `simulated` 的审批语义（`simulated` 仍保留，表示设备是模拟的）。

`devices.js` 的旧 broker 代码在阶段 1 被新执行器替换；不保留“运行时切回旧 broker”的开关，回退靠阶段 0 的检查点。

### 5.2 适配器契约（core + World）

简化到四个方法：

```js
{
  deviceId, deviceType, simulated,
  describe(),                    // 设备信息 + 支持的动作 + 可用原因 + 证据来源
  execute(action, args, ctx),    // 返回 completed 或 { taskId, state: 'running' }
  status(taskId),                // 可选；长任务需要
  cancel(taskId),                // 可选；取消必须到达执行端
  stop()                         // 生命周期
}
```

`describe()` 建议形状：

```json
{
  "deviceId": "microduck-01",
  "deviceType": "microduck",
  "simulated": false,
  "actions": [
    { "name": "play_motion", "parameters": { "name": ["look_left_and_center"] }, "estimatedMs": 2200 },
    { "name": "status", "parameters": {} },
    { "name": "camera", "parameters": {} }
  ],
  "available": true,
  "reason": null,
  "evidence": { "source": "kiss", "physicalAcceptance": "run" }
}
```

不再有 `modes`、`approvalRequired`、`physicalPrerequisites` 这些模型可见字段。可用性由适配器自己判断；不可用就返回原因。

### 5.3 工具层（World）

新增 `packages/cortico-world-absolute-solver/src/robot-tools.js`，替换 `adapter-tools.js` 的注册位置：

```js
robot_play_motion({ name })          // 例：look_left_and_center
robot_move_head({ yaw, pitch, durationMs })  // 仅当适配器声明支持
robot_status({})                     // 头部姿态、电量、任务、连接、simulated
robot_camera({})                     // 阶段 2 再接
robot_stop({})                       // 取消当前设备所有动作（阶段 2）
```

返回约定：

- 成功且短：`{ ok: true, taskId, state: 'completed', action, simulated, evidence }`。
- 已受理的长动作：`{ ok: true, taskId, state: 'running', action, simulated }`。
- 不支持：`{ ok: false, state: 'rejected', reason: 'unsupported_action', supported: [...] }`。
- 超时/失联：`{ ok: false, state: 'unknown', reason: 'adapter_timeout' | 'device_unreachable', taskId? }`。
- 取消受理：`{ ok: true, state: 'cancelling' }`；终态由事件或 `task_status` 给出；`stop_unconfirmed` 不写成“已停”。

`runtime.js` 的 `tools()` 里移除 `solver_confirm`（以及阶段 1 不再注册的 `adapterTools`）。`solver_notify`、`solver_devices`、`solver_speak` 先保留，避免一次改太多；但 `solver_devices` 不再拼接 `hostAdapters`/审批状态，设备视图由 `robot_status` 提供。

`solver_speak` 在阶段 3 自动朗读接通后只保留为显式调试入口；若 `ttsAuto` 开启，提示词明确禁止模型调用它，避免同一句被播两遍。阶段 5 再决定是否删除。

### 5.4 适配器实现

**模拟适配器** `src/adapters/sim.js`：

- 内存头部状态 `{ yaw, pitch }`。
- `play_motion('look_left_and_center')`：`yaw` 从 0 → 11.95° → 0，耗时按配置；`simulated: true`。
- `move_head`：直接设置目标并返回 `completed`；用于验证参数化工具面。
- `status`：返回当前姿态与 `simulated: true`。
- 失败注入：`SIM_FAIL=timeout|reject|cancel-unconfirmed`。

**KISS 适配器** `src/adapters/kiss.js`：

- 配置：`kissConsoleUrl`、`kissTokenSecret`、`kissProfileId`、`kissPhysical`（启动时显式开启）。
- `play_motion('look_left_and_center')` → `POST /api/performance`：
  ```json
  {
    "action": "start",
    "score": {
      "schema": "microduck.score/v1",
      "request_id": "<runtime callId>",
      "turn_id": "<runtime turnId>",
      "mode": "physical",
      "deployment": { "runtime_identity": "...", "profile_sha256": "...", "onnx_sha256": "..." },
      "beats": [{ "beat_id": "b1", "motion": { "skill": "look_left_and_center", "profile_id": "...", "at_ms": 0 } }]
    }
  }
  ```
  头：`Origin`、`X-Control-Token`、`Content-Type`。`deployment` 三元组和 `profile_id` 来自启动时的 `/api/performance/capability`，不是写死的 `null`；缺三元组时拒绝发起 physical，不猜。
- 回执：`score_id` 作为 `taskId`；`physical === true` 才是真机；否则返回 `unknown`/`rejected`。
- `status(taskId)` / `cancel(taskId)` → `POST /api/performance { action: 'status' | 'cancel', score_id }`。
- `robot_status` → `GET /api/snapshot`，取头部姿态、电量、反馈龄；不要从 snapshot 推断“动作已完成”。
- **限制**：KISS 固定 skill 幅度，`robot_move_head` 返回 `unsupported_action` + 原因；不伪造参数化。

**所有权**：同一设备只允许一个 World/适配器 owner。启用 Solver KISS 适配器时，不再启用独立鸭 World 的同设备执行。KISS 的令牌、profile、租约、手柄接管、急停不因本改造放松。

### 5.5 配置

`runtime-config.js` 新增（示例名）：

- `robotAdapter`: `'sim' | 'kiss'`，默认 `'sim'`。
- `kissConsoleUrl`: 默认 `http://127.0.0.1:8090`。
- `kissTokenSecret`: 默认 `MICRODUCK_PERFORMANCE_TOKEN`。
- `kissProfileId`: 现场 profile ID。
- `kissPhysical`: 默认 `false`；这是**启动配置**，不是模型参数。

旧 `adapterModules` 保留给外部适配器；不再需要 `mode` 或审批配置。

### 5.6 提示词

`RUNTIME_PROMPT.md` 改成短说明：

- 有哪些动作工具；
- 短动作直接返回，长动作返回 `taskId`；
- 不要伪造完成；未知就查 `task_status`；
- 停止用 `robot_stop` / `task_cancel`；
- 当前设备只支持命名动作时，用 `robot_play_motion('look_left_and_center')`，不要调用 `robot_move_head` 猜角度；
- 不再出现 confirm、digest、nonce、mode、capability 预查询。

### 5.7 测试

- `test/devices.test.mjs` 重写：
  - 直接执行成功；
  - 同 `callId` 重试不重复执行；
  - 超时返回 `unknown`；
  - 适配器替换后旧任务不结算；
  - 串行队列不并发写同一执行器；
  - `simulated` 标记保留。
- `test/adapters.test.mjs`：注册、加载、停止、清理失败保留；去掉审批注入。
- `test/runtime.test.mjs`：工具列表不含 `solver_confirm`/`solver_device_*`；含 `robot_*`；离线时明确失败。
- `test/world.test.mjs`：更新 Cardputer approval 用例为“旧工具不再注册”。
- `tools/world-package-smoke.mjs`：从 `confirm` 链改为 `hello → message → delta → robot_play_motion(sim) → task 结果 → stop`。
- 新增 `test/robot-tools.test.mjs`：参数校验、unsupported、unknown。

### 5.8 验收

**真机现场前置**（缺一不可，且都不是模型可绕过的）：

- 机器人在支撑状态下，现场操作员在场，手柄待命；
- KISS 以现场签收的 device profile 启动，`kissPhysical` 在 Solver 启动配置中显式开启；
- `MICRODUCK_PERFORMANCE_TOKEN` 已配置，且只走 secret；
- 同一设备没有第二个 World/适配器 owner；
- 现场明确同意本轮只做一次固定幅度左看回中。

验收项：

- 模型工具清单里没有审批/模式/能力查询工具。
- 模拟设备：一次 `robot_play_motion('look_left_and_center')` 返回 `completed`，事件/事实里没有 confirm 帧。
- 真机（若现场允许）：一次真实左看回中；记录 `score_id`、`physical: true`、到位/回中回执、总耗时；没有审批往返。
- 真机不可用：明确记录 `physicalAcceptance: not_run`，不以模拟通过冒充。
- `robot_move_head` 在 KISS 上返回 `unsupported_action`，不假装成功。
- 动作结束后 `robot_status` 返回的新姿态与 KISS 快照一致；不一致时返回 `unknown`，不写成完成。

### 5.9 回退

- 回退靠阶段 0 的检查点/分支，不保留运行时旧审批链。
- 适配器 `robotAdapter: 'sim'` 可完全离线运行；真机适配器可单独关闭，不影响文本/显示链路。

---

## 6. 阶段 2 — 后台任务、状态、取消、事件

### 目标

长动作运行期间模型可以继续聊天；能查询、能取消；完成/失败只投递一次事件；取消真正到达执行端。

### 6.1 执行器

- `run()` 在适配器返回 `{ taskId, state: 'running' }` 时立即返回，不阻塞工具调用。
- 后台每 `pollMs`（默认 400 ms，可配 200–1000）调用 `adapter.status(taskId)`：
  - 只在有运行中任务时轮询，不是全局事件泵；
  - 终态后停止；
  - 超过 `maxTaskMs` 标记 `timed_out`，并尝试取消；
  - 轮询失败不自动重发动作，保留 `unknown` + 原因。
- 终态集合：`completed | failed | cancelled | interrupted | timed_out | stop_unconfirmed`。
- 事件去重：进程内 `Set<taskId>`；投递成功才保留，失败允许下一次查询重试一次。

### 6.2 工具

- `task_status({ taskId })`：返回原任务的状态、动作、时间、`simulated`、证据摘要；不刷新动作。
- `task_cancel({ taskId })`：调用适配器取消；返回 `cancelling` 或 `cancelled`；`stop_unconfirmed` 原样返回。
- `robot_stop({})`：取消该设备当前所有排队/运行任务；用于“停下”意图。
- `robot_camera({})`：短读，返回图像句柄/URL 或明确 `camera_unavailable`；不进入任务队列（阶段 2 可先只做状态）。
- `robot_move_head` 的 `durationMs` 超过阈值（如 1500 ms）时走后台任务；否则同步完成。

### 6.3 事件投递

统一事件：

```json
{
  "type": "absolute-solver.task",
  "taskId": "score_...",
  "action": "play_motion",
  "state": "completed",
  "ok": true,
  "simulated": false,
  "at": "2026-12-05T...",
  "evidence": { "source": "kiss", "arrived": true, "settled": true }
}
```

- 通过 `host.pushEvent(event, { trigger: 'piggyback' })` 投递，不打断模型。
- 只投一次；进程重启后旧事件不补投（明确写入文档）。
- 不把事件当成“用户目标达成”；只陈述执行事实。

### 6.4 并发与资源

- 执行器级互斥：`head` 串行；`camera/status` 只读可并行。
- 新动作入队时，若队列里有未开始的同执行器任务，按策略处理：
  - 默认**保留**（用户可能连续下指令）；
  - `robot_stop` 清空未开始任务并取消当前任务。
- 取消当前任务后，队列中的下一个任务是否自动开始：默认**不自动**，避免“停了又动”；由模型/用户显式再发。

### 6.5 测试

- 慢适配器：`run()` 立即返回 `running`；聊天/其他工具不受阻。
- `task_status` 在 5 s 内看到 `completed`；事件只一次。
- `task_cancel` 中途取消：适配器确认 → `cancelled`；未确认 → `stop_unconfirmed`。
- 超时：`unknown`，不自动重发；后续 `task_status` 仍可查。
- 失联：适配器 `status` 抛错 → `unknown` + `device_unreachable`。
- 重启：任务表/事件去重清空，文档写明。

### 6.6 验收

- 长动作运行时模型能继续聊天（工具快速返回）。
- 查询/取消都指向原 `taskId`。
- 超时、失联明确返回；不伪报完成；不自动重复动作。
- 取消后设备确实停下（真机/模拟各有证据）；`stop_unconfirmed` 不被写成已停。

---

## 7. 阶段 3 — 语音输入/输出/打断（笔记本）

### 目标

先在笔记本上跑通“持续听、边说边播、开口即断”；不依赖机器人。保留现有 ASR 接口，新增 VAD、按句 TTS、播放队列和统一打断。

### 7.1 协议增量

上行（设备→Hub）：

- `audio_start` 增加可选 `stream: true`：打开持续流，不要求每句一个窗口。
- 保留原 `audio_start`（无 `stream`）作为整段模式，旧设备不变。
- `audio_end` 关闭流；`audio_cancel` 丢弃。

下行（Hub→设备）：

- 新增 `audio_stop { id, reason }`：停止当前播放并清空该设备的音频队列。
- `audio_start`/二进制/`audio_end` 语义不变。
- `hello` 可选 `features: { audioStream: true, audioStop: true }`；未声明时按旧行为（整段 + 无停止），服务端降级。

### 7.2 服务端 VAD

新增 `packages/absolute-solver-core/src/vad.js`：

- 20 ms 帧、16 kHz、PCM16、单声道。
- 自适应噪声底 + 能量阈值；参数：`minSpeechMs=200`、`hangoverMs=600`、`preRollMs=300`、`maxUtteranceMs=30000`。
- 输出事件：`speechStart`、`speechEnd(pcm)`；带 `epoch`。
- 纯 JS、无外部依赖；先满足“能切句”，不宣称嘈杂环境鲁棒。后续可替换为 Silero/WebRTC VAD，接口不变。

接入 `hub.js`：

- 持续流模式下，每个 session 持有 `VadSegmenter`；PCM 先入 VAD，再决定是否送 ASR。
- `speechStart`：若当前正在放音，触发 7.4 打断。
- `speechEnd`：调用 `asr.transcribe`；空文本/纯噪声丢弃；成功则 `pushUserMessage({ mode: 'interrupt' })`。
- ASR 失败：向设备发 `error` + 事实；不伪造用户消息；不自动重试。
- 录音与放音不再互斥（持续流必须边听边放）；用 AEC 和 VAD 阈值控制回声。保留半双工配置作为回退。

### 7.3 按句 TTS 与播放队列

- `tts.js` 增加 `synthesizeSegment(text, { signal })`；`synthesize` 保留给一次性调用。
- 新增 `core/speech.js`：流式句子切分。
  - 强边界：`。！？!?；;\n`。
  - 弱边界：`，,、：:`，仅在超过软上限（24 字符）时使用。
  - 硬上限 48 字符；不切 ASCII 单词、URL、数字、反引号内容；合并过短片段。
  - 首段优先在第一个强边界结束；目标 12–28 字符。
  - 这是对 [`docs/tasks/2026-10-26-tts-segmented.md`](2026-10-26-tts-segmented.md) §3.1 的行为移植，不搬 Rust 实现。
- `runtime.outputTap.onEvent`：
  - 文本 delta 进入 `SpeechStream`；
  - 每切出一句，立即 `tts.synthesizeSegment`（并发 1，可配 2）；
  - 音频到达即入播放队列，不等整轮结束；
  - `onRoundEnd` flush 残余；
  - `onAbort` 取消。
- 新增 `core/playback.js`：每设备一个队列。
  - 按 `epoch` 丢弃旧音频；`epoch` 在打断时递增。
  - 串行发送 `audio_start → chunks → audio_end`。
  - 设备声明 `audioStop` 时，打断发 `audio_stop` 并清空；未声明时退回“停止本地发送 + 丢弃队列”，并记录 `device_stop_unavailable`。
  - 不把 `sent` 当播放完成；`playback_ack` 仍用于确认，但不再阻塞下一句（设备队列由设备端保证；不支持队列时用 `waitAck` 配置回退）。

### 7.4 统一打断入口

```text
VAD speechStart
→ epoch++（旧音频作废）
→ 停止当前播放、清空播放队列
→ abort 所有在途 TTS 请求
→ 向设备发 audio_stop
→ 请求宿主中断当前回复
→ 继续接收这一轮语音
→ speechEnd → ASR → pushUserMessage(interrupt)
```

关键细节：

- **宿主中断**：优先用 `host.pushEvent(..., { trigger: 'interrupt' })`。需要先验证 Coo 对非用户消息事件的处理；若只能由用户消息触发，则在 ASR 完成后用 transcript 触发，同时本地播放已经停止。`outputTap.onAbort` 作为宿主已中止的确认，用来清 epoch；没有它也不能让旧音频复活。
- **迟到旧音频**：TTS 结果回来时检查 `epoch`，不匹配直接丢弃；不发送、不入队。
- **只打断语音**：不调用 `task_cancel`，不取消机器人动作。用户说“停”时，模型再调用 `robot_stop`。
- **误触发**：`minSpeechMs` + 能量阈值 + 冷却时间；连续噪声不反复打断。

### 7.5 笔记本设备端

新增 `tools/laptop-device/`（浏览器页面，不是 npm 包）：

- 连接 `ws://127.0.0.1:7789`，`hello` 声明 `caps: ['text','audio','display']`、`features: { audioStream: true, audioStop: true }`。
- 麦克风：`getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })`；`AudioContext({ sampleRate: 16000 })`；每 100 ms 发 3200 B PCM。
- 播放：PCM16 → AudioBuffer 队列；`audio_stop` 立即 stop 并清空。
- 文本/显示：复用现有 `delta/phase/notice`，验证旧链路未坏。
- 只在 `127.0.0.1` 或 HTTPS 下工作；不引入原生音频依赖。

### 7.6 测试

- `vad.test.mjs`：静音/语音/短脉冲/长静音/最大时长；切点误差。
- `speech.test.mjs`：中英文标点、数字、URL、代码、超长句、首段长度。
- `playback.test.mjs`：顺序、epoch 丢弃、`audio_stop` 清空、`waitAck` 回退。
- `hub.test.mjs`：持续流、speechStart 打断、speechEnd ASR、ASR 失败、无 `audioStop` 降级。
- `runtime.test.mjs`：增量 TTS 不等整轮；`onAbort` 清队列；旧 epoch 不复活。
- `tools/laptop-device` 手工验收：说话→转写→回答→播放；播放中插话→立即停；旧句不回来。

### 7.7 验收

- 笔记本上：播放中开口，声音在 300 ms 内停止；旧音频不再出现。
- ASR 失败：设备收到明确错误，不产生假用户消息。
- TTS 失败：该句降级为字幕/文本，不阻塞后续句。
- 文本与显示链路仍通过原有测试。
- 不宣称“打断完成”仅靠一个 VAD 参数；必须实际停止播放、取消 TTS、清队列、丢弃旧 epoch。

---

## 8. 阶段 4 — 机器人 I/O 切换

### 目标

把麦克风/扬声器从笔记本切到机器人；Coo 会话、工具执行链、提示词不变。

### 前置确认

- 目标机器人是否具备麦克风阵列/扬声器，以及是否支持持续 PCM 流和下行停止帧。
- MicroDuck 当前证据只有扬声器播放；麦克风输入未验收。若没有麦克风，阶段 4 只切扬声器，输入仍走笔记本/其他设备，不伪造“机器人能听”。
- Reachy Mini 若有完整音视频，则适配器与音频端点不同，但工具名不变。

### 改动

- 机器人 agent/firmware 实现 `audio_start.stream`、持续 PCM、`audio_stop`；或在机器人端做本地 VAD，发 `speech.start`/整段窗口，服务端兼容。
- AEC：优先设备端 AEC；没有 AEC 时用半双工回退（播放时降低 VAD 灵敏度/暂停上行），并明确这会削弱打断体验。
- 延迟测量：VAD 起点 → ASR 完成 → Coo 首 token → 首句 TTS → 设备出声。记录 p50/p95，不把不同时刻的测量相加冒充端到端。
- 机器人动作与语音并行：只有实测通过才在 profile 里写 `overlap_with_voice: true`；否则保持互斥。

### 验收

- 机器人上复验：一次动作调用；长动作查询/取消；播放中开口打断；旧音频不复活。
- 断网/失联：明确返回；不自动重发。
- 机器人扬声器播放与麦克风采集不互相阻塞（在 AEC 或半双工策略下）。

---

## 9. 阶段 5 — 清退旧入口

### 目标

确认淘汰的代码直接进系统回收站，不建 `legacy/` 继续养；同步删导出、配置、测试、文档，避免空壳。

### 9.1 删除清单（按引用确认后执行）

**core**

- `src/approvals.js`（`ApprovalStore`）。
- `src/action.js`（`normalizeAction`、digest、risk）——若 `trajectory`/其他模块仍引用则保留纯函数部分，先 grep。
- `src/devices.js` 中旧 broker 残留（`mode`、`consumeApproval`、`observe`、`evaluateGoal`、`goalOutcome`）。
- `src/hub.js` 中 `requestConfirm`、`consumeApproval`、`pendingConfirms`、`handleConfirm`、`confirm` 帧处理、`state().approvals`。
- `src/index.js` 对应导出。
- `src/settings.js` 的 `confirmTimeoutMs`。
- `test/approvals.test.mjs`；`test/hub.test.mjs` 审批用例；`test/devices.test.mjs` 旧 broker 用例。
- `bin/demo.mjs` / `bin/doctor.mjs` 的 confirm 链，改为直接动作 + 任务事件。

**World**

- `src/adapter-tools.js`（由 `robot-tools.js` 取代）。
- `src/adapters.js` 的 `consumeApproval` 注入。
- `src/runtime.js` 的 `solver_confirm`、旧 `solver_device_*` 说明、`approvals` 状态。
- `src/world.js` 的 `solver_request_access`、`solver_access_status`、`solver_request_visit`、`solver_return_visit`（若确认默认链路不再需要；投影网页本身保留）。
- `src/runtime-config.js` / `src/config.js` 的 `confirmTimeoutMs`、`accessHubUrl`、`accessBrokerUrl`。
- 提示词中所有审批/访问/串门段落。
- `test/runtime.test.mjs`、`test/world.test.mjs` 对应用例。
- `tools/world-package-smoke.mjs`、`tools/check-core-package.mjs`、`tools/adapters-package-smoke.mjs` 的 confirm 链。
- `docs/DEVICE-ADAPTERS.md` 重写；`docs/ARCHITECTURE.md` 审批行/音频行/工具段更新；`README.md`、各 `AGENTS.md` 更新。
- 旧任务文档加“superseded”横幅，不删除历史记录。

**不进回收站**

- `src/trajectory.js`、`bin/verify-trace.mjs`、`tools/replay-head-response.mjs`：离线调试保留，不进入正常动作前置条件。
- `solver_notify`、文本/显示/WS 链路、音频 PCM 工具、`coo-access-broker`（若仍作为外部工具使用；默认 World 不再加载）。

### 9.2 删除方式

- 先用 `grep` 确认无现行引用；再用 PowerShell 回收站：

```powershell
Add-Type -AssemblyName Microsoft.VisualBasic
[Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile(
  'D:\11\Projects\Absolute Solver\packages\absolute-solver-core\src\approvals.js',
  [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs,
  [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin
)
```

- 目录用 `DeleteDirectory(..., SendToRecycleBin)`。
- 删除前 `Resolve-Path` 确认绝对路径；不对计算出的路径直接删。
- 删除后 `git status` 检查；不执行 `git reset`/`git clean`。

### 9.3 版本与文档

- core `0.2.0`，World `0.5.0`；更新依赖范围、README、CHANGELOG（若有）。
- 不发布 registry，除非用户明确要求；发布前先跑仓库外安装。

### 9.4 最终验收

- `npm test`
- `npm run test:pack`
- `npm run demo`、`npm run doctor`（doctor 不再含 confirm）
- `tools/world-package-smoke.mjs`、`tools/adapters-package-smoke.mjs`
- `grep` 无 `solver_confirm` / `solver_device_` / `consumeApproval` / `ApprovalStore` / `goalOutcome` 悬空引用（历史文档除外）。
- 用户列出的六条验收全部有证据。

---

## 10. 接口草案

### 10.1 `DeviceTaskRunner`

```js
const runner = new DeviceTaskRunner({
  resolveAdapter: () => adapter,
  fact: (type, data) => {},
  onTerminal: (task) => {},
  pollMs: 400,
  defaultTimeoutMs: 15_000,
  maxTaskMs: 120_000,
});

await runner.run('play_motion', { name: 'look_left_and_center' }, {
  callId: 'call_...',       // 宿主工具调用 ID 优先；没有则运行时生成
  timeoutMs: 8_000,
  signal,
});
```

返回：

```json
{
  "ok": true,
  "taskId": "score_01...",
  "action": "play_motion",
  "state": "completed",
  "simulated": false,
  "physical": true,
  "evidence": { "source": "kiss", "arrived": true, "settled": true }
}
```

### 10.2 适配器

```js
{
  deviceId: 'microduck-01',
  deviceType: 'microduck',
  simulated: false,
  async describe() { /* actions, available, reason, evidence */ },
  async execute(action, args, ctx) { /* completed | running */ },
  async status(taskId) { /* terminal or running */ },
  async cancel(taskId) { /* cancelled | stop_unconfirmed */ },
  async stop() {}
}
```

### 10.3 工具

| 工具 | 参数 | 返回 |
|---|---|---|
| `robot_play_motion` | `{ name }` | 短动作结果 / `taskId` |
| `robot_move_head` | `{ yaw, pitch?, durationMs? }` | 支持则执行；否则 `unsupported_action` |
| `robot_camera` | `{}` | 图像句柄/URL 或 `camera_unavailable` |
| `robot_status` | `{}` | 姿态、电量、连接、任务、`simulated` |
| `robot_stop` | `{}` | 取消当前设备任务 |
| `task_status` | `{ taskId }` | 原任务状态 |
| `task_cancel` | `{ taskId }` | `cancelling` / `cancelled` / `stop_unconfirmed` |

### 10.4 音频帧

```text
设备→Hub：audio_start { id, sampleRate:16000, format:'pcm16', channels:1, stream:true }
          <binary PCM 100ms>
          audio_end { id } / audio_cancel { id }

Hub→设备：audio_start { id, sampleRate:16000, format:'pcm16', channels:1 }
          <binary PCM>
          audio_end { id }
          audio_stop { id, reason }        // 新增
```

### 10.5 事件

```json
{
  "type": "absolute-solver.task",
  "taskId": "...",
  "action": "play_motion",
  "state": "completed",
  "ok": true,
  "simulated": false,
  "at": "...",
  "evidence": { "source": "kiss", "arrived": true, "settled": true }
}
```

---

## 11. 验收矩阵

| 用户验收 | 阶段 | 证据 |
|---|---|---|
| “向左看”一次工具调用执行，无审批往返 | 1 | 工具清单无 confirm；一次 `robot_play_motion` 回执；无 confirm 帧 |
| 长动作运行时能聊天，能查询/取消 | 2 | 工具快速返回 `running`；`task_status`/`task_cancel` 指向原 `taskId`；事件一次 |
| 播放中开口能打断，旧音频不复活 | 3 | VAD speechStart → audio_stop → epoch++；延迟 TTS 结果被丢弃；听感/日志 |
| 超时/失联明确返回，不伪报完成、不自动重复 | 1–2 | `unknown` + 原因；无自动重发；`stop_unconfirmed` 原样 |
| 真机/模拟配置切换，模型调用不变 | 1 | `robotAdapter: sim|kiss`；同一工具参数；`simulated` 标记 |
| 设备文本/显示链路、包安装与启停检查通过 | 每阶段 + 5 | `npm test`、`test:pack`、demo/doctor、WS smoke |

---

## 12. 风险、反例、回退

| 风险 | 影响 | 缓解 |
|---|---|---|
| MicroDuck 头动作幅度固定，`robot_move_head` 无真实参数化 | 工具面承诺落空 | 阶段 1 只承诺 `robot_play_motion`；`move_head` 明确 `unsupported_action`；参数化等 KISS 接口 |
| MicroDuck 无麦克风或未验收 | 阶段 4 无法“机器人听” | 先切扬声器；输入留在笔记本；不伪造 |
| 去掉审批后误触发动作 | 物理风险 | KISS 启动配置 `kissPhysical` + profile/租约/手柄接管/急停；Solver 不提供 per-call 审批，但也不绕过驱动安全 |
| 宿主不支持主动 abort | 打断只停本地，模型仍在生成 | 本地先停 + 丢弃旧 epoch；transcript 到达再触发 interrupt；记录 `host_interrupt: transcript_fallback` |
| 设备固件不支持 `audio_stop` | 旧音频继续播 | 阶段 3 笔记本端先实现；机器人固件排期；无停止帧时降级并明确记录 |
| 无 AEC，扬声器回声触发 VAD | 自打断循环 | 浏览器 AEC；机器人 AEC；半双工回退；阈值/冷却 |
| 去重误伤“再向左看一次” | 合法重复被吞 | 只按 `callId` 去重，不做参数窗口去重；无 `callId` 时不承诺跨调用去重 |
| 工作树未提交，删除误伤 | 丢实现 | 阶段 0 检查点；删除前 grep；回收站 |
| 破坏性版本影响已安装 Coo | 旧配置失效 | core 0.2.0 / World 0.5.0；迁移说明；不自动发布 |

**复核过的替代方案：**

- “保留审批但默认放行”：模型仍要理解 `mode/digest/nonce`，提示词仍要解释，等于两个事实源；不采用。
- “先做语音再做动作”：语音没有动作只是聊天壳；用户明确要先让求解器能用；不采用。
- “再拆一个包”：安装单位、版本、发布链都会翻倍；继续用 World 作为入口，core 只放机制；不采用。
- “把 Reachy 的 Python 会话搬进来”：会引入第二套模型会话、音频栈和工具注册；只移植行为（工具注册、后台任务、VAD、播放打断），不搬结构。

---

## 13. 需要拍板

1. **第一台真机**：MicroDuck（KISS `/api/performance`）还是 Reachy Mini（daemon/SDK）？默认按 MicroDuck 写阶段 1；Reachy 只换适配器。
2. **`robot_move_head` 的承诺**：MicroDuck 先只提供 `robot_play_motion`，接受吗？还是要先推动 KISS 暴露参数化头部目标？
3. **笔记本语音端**：浏览器设备页（推荐，无原生依赖）是否可接受？
4. **宿主中断**：Coo 是否支持 `pushEvent(trigger:'interrupt')` 中止当前回复？若不支持，接受“本地先停 + transcript 到达再中断”的回退吗？
5. **访问/串门工具**：`solver_request_access/status`、`solver_request_visit/return_visit` 是否从默认工具面完全移除？投影网页本身是否保留？
6. **Cardputer 的 confirm 键**：删除后是失效，还是改造成 `robot_stop` 的物理停止键？

---

## 14. 不在本轮范围

- 不移植 Reachy 的整模型会话、Python 应用结构或实时后端。
- 不新增 npm 包；不把 core 拆成多个包。
- 不实现跨重启任务持久化、事件补投、多设备并发调度。
- 不实现参数化关节控制、步态、舞蹈或视觉闭环。
- 不改变 KISS/robotd 的限位、速度、急停、租约和手柄接管。
- 不发布 registry；不自动加载到 Coo 现场。
- 不删除 `trajectory.js` 和录制验证工具；它们只做离线调试。

---

## 15. 证据与记录（执行时补）

- 检查点分支：`wip/thin-tools-2026-12-05`（本地分支，未推送）。
- 检查点 commit：`324cc2674eddc705782ea1ce131e7872b7f25094`（标题 `chore: checkpoint before thin-tools refactor`；提交 38 项修改/新增）。
- 检查点前基线：`npm test` **102/102**（0 failed，1.208 s）；`npm run doctor` **7/7**；`npm run test:pack` core package **62/62**，包导出、demo、doctor 及 World WebSocket `hello/message/delta/confirm/receipt` smoke 全部通过。
- 基线日志：`D:\11\Logs\2026-12-05-thin-tools-voice.md`。
- 阶段 0 夹具：`packages/absolute-solver-core/test/fixtures/sim-adapter.mjs`、`slow-adapter.mjs`；已有 runner 加载测试在 `test/fixtures.test.mjs`。
- 验收入口：`node tools/task-acceptance.mjs --adapter sim --action look-left` 直接调用 World 工具，结果 JSON 标记 `simulated: true`、`physicalAcceptance: not_run`。`slow` 返回后台任务/`taskId`；`kiss` 明确 blocked，不连接硬件。
- 笔记本端骨架：`tools/laptop-device/`，只发送 hello 和显示收到帧，不采集/播放音频。
- 检查点时工作树干净；阶段 0 夹具、验收入口与记录是在检查点后独立补齐。
- `npm test`（阶段 0 夹具加入后）：**106/106**（0 failed，953 ms）。
- `npm run test:pack`（阶段 0 夹具加入后）：core **66/66**；core/World 仓外打包检查通过。
- `npm run doctor`（阶段 0 夹具加入后）：**7/7** 检查通过。
- 模拟动作：`sim` shadow 调用返回 `completed`；`slow` 返回 `running` 与 taskId；均为 `simulated: true`，未连接真机。
- 真机动作（score_id / 时间 / 到位 / 回中）：
- 语音打断（延迟 / 旧音频丢弃）：
- 清理后 grep：
- 未执行项与原因：
