# 三条时间线：错误方向代码清理与最小中控实施计划

- 日期：2026-12-06
- 状态：**已执行（2026-12-06）；离线验证通过，Solver 自身工具面真机未运行**（另见 §2.6：xuegeros 真机链路已用于校准三时间线与语义事件）
- 适用仓库：`D:\11\Projects\Absolute Solver`
- 当前分支：`wip/thin-tools-2026-12-05`
- 当前基线提交：`2c0b016 test: add thin-tools phase-zero acceptance fixtures`
- 权限边界：用户已明确授权清理错误方向代码。**允许定向删除、重写相关源码/测试/文档；不允许 `git reset --hard`、`git clean`、整库覆盖、连接真机、修改机器人实时控制器或发布包。**
- 本文完成后才动实现。执行期间如发现本文与下述不变量冲突，以不变量为准并先修正文档。

取代并停止执行：

1. `docs/tasks/2026-12-02-world-llm-machine-control-framework.md` 中的通用 broker / observe / evaluate / approval 闭环。
2. `docs/tasks/2026-12-05-thin-tools-and-voice-refactor.md` 中的 `DeviceTaskRunner`、同步短动作、任务查询工具、参数化关节工具和语音重建路线。
3. `docs/tasks/2026-12-05-experience-closure-execution-prompt.md` 与 `docs/tasks/2026-12-05-stage-1-acceptance.md` 中的后续执行口径。

---

## 0. 唯一架构不变量

### 0.1 三条时间线，单向，LLM 不在环里

```text
┌─────────────────────────────────────────────────────────────┐
│ 机器人原生 50 Hz 实时控制                                   │
│ 不动、不接管、不复制；内部状态不向 LLM 暴露                 │
└───────────────────────┬─────────────────────────────────────┘
                        │ 只输出语义跃迁，不输出控制帧
                        ▼
┌─────────────────────────────────────────────────────────────┐
│ 适配器事件出口 1–10 Hz                                      │
│ 原生订阅优先；无事件流时才在适配器内低频轮询原生任务 API     │
│ 降采样、去重、只保留语义跃迁                                │
└───────────────────────┬─────────────────────────────────────┘
                        │ offer() 同步返回；有界、允许丢弃
                        ▼
              Cortico 事件流 → Persona / LLM
                        │
                        │ 秒级理解、对话、复杂判断
                        │ 只发意图级工具调用
                        ▼
              adapter.dispatch() → 原生控制 API
                        │
                        └── 只等待 accepted + 原生 task_id
                            不等待开始、到位、停止或完成

原生执行结果 ──不进入工具返回值──> 回到上面的语义事件出口
```

必须同时满足：

1. **50 Hz 不属于 Solver。** 不读伺服帧、不生成关节目标、不做执行器调度、不在 World/core 中实现租约、限位、平衡或实时停止。
2. **事件只向外。** 机器事件回调不得 `await` Cortico、TTS、WebSocket 或磁盘；不得根据 LLM 结果回调机器形成“事件→动作”自动环。
3. **LLM 只处理语义。** 普通遥测不进入事件流，LLM 不通过 `status` 轮询维持任务，也不通过工具返回值等待终态。
4. **谁也不等谁。** LLM 慢不阻塞机器；Cortico 慢只导致事件队列丢弃；机器快只产生经过过滤的摘要。
5. **安全反射仍在原生端。** 原生急停、人工接管、限位和租约先执行，再向 AI 投递事实；永远不等待 LLM 批准。
6. **工具只发意图。** 允许“看左边”“点头”“停下”；禁止角度、弧度、关节编号、轨迹点和控制周期。
7. **动作结果只回流事件。** 工具返回只说明原生系统是否受理；`completed/failed/interrupted/preempted` 等只能由原生事件出口报告。
8. **机器播报与 LLM 回复分通道、分所有者。** 不把机器事实播报写进模型正文，也不把模型正文冒充动作回执。

### 0.2 最小实现边界

只做：

- 一个现有 Cortico World 中的薄适配层；
- 一个缺失的有界语义事件队列原语；
- 现有原生事件/API 的翻译；
- 少量意图级工具；
- 复用现有 ASR/TTS、Cortico `pushEvent`、Persona/Core 和输出通道。

不做：

- 新 npm 包、新机器人运行时、新任务执行器、新通用机器人框架；
- VAD、AEC、新音频线协议、`audio_stop`、浏览器机器人端或自研播放系统；
- 跨重启持久化、可靠补投、多机器人调度、目标评估、视觉闭环；
- 通过加快 LLM、增加首 token 指标来伪装实时性；
- 真机运动验收或现场部署。

---

## 1. 当前代码中的确定违例

以下均已通过当前工作树源码核对，不是推测：

| 当前实现 | 违例 | 处置 |
|---|---|---|
| `core/src/devices.js` 的 `DeviceTaskRunner` | 自建执行器队列、等待、任务表、超时、取消与终态所有权 | 整类删除；文件只保留描述符校验和有界语义事件队列 |
| `world/src/adapters.js` 的 `runner` | World 依赖第二任务系统 | 删除 `runner`；registry 只做装配、`dispatch` 和事件订阅 |
| `world/src/robot-tools.js` 的 `initialWaitMs` | 工具等待动作结果 | 删除；只等原生 `accepted` |
| `robot_move_head` | 关节级参数进入 LLM 工具面 | 删除工具、schema、模拟实现、测试和提示词 |
| `robot_status` / `task_status` | 鼓励 LLM 轮询机器/任务 | 从机器人工具面删除；原生状态留在适配器内部 |
| `task_cancel` | 返回取消进度并维护 Solver 任务真相 | 由意图级 `robot_stop` 取代；停止结果走事件 |
| `adapters/kiss.js execute()` 的 `while` 轮询等待 | LLM 工具同步等待动作终态 | 删除 `execute/status/cancel` 公共契约；改成 `dispatch + subscribe` |
| `adapters/sim.js execute()` 等动作完成后返回 | 同步返回 `completed` | `dispatch` 立即返回 `accepted`；计时器只发语义事件 |
| `world.js onTerminal/publishAdapterResult` | 由 Solver 任务表产生终态 | 删除；只消费适配器原生语义事件 |
| `runtime.js SpeechQueue + outputTap` | 新建 LLM 自动语音队列，混淆输出所有者 | 删除新队列，恢复参考实现的原子回合输出路径 |
| `world/src/speech.js` | 自研分句、预取和播放调度 | 文件删除 |
| `tts.js synthesizeSegments()` 与 hub 新播放状态机 | 为错误方向扩建音频实现 | 移除本轮回路新增部分，复用检查点已有 ASR/TTS |
| `adapter-tools.js` | 通用 observe/evaluate/invoke/confirm 闭环残留 | 文件删除 |
| core/Cardputer 的动作审批残留 | 已不属于机器人最小中控，且保留错误架构入口 | 删除运动/通用动作审批链及公开导出；跨 Host 服务访问许可不在本项 |
| `tools/laptop-device/` | 为新设备端和语音重建预留的骨架 | 目录删除，不进入本轮替代实现 |
| 旧验收脚本 | 以同步 `completed`、状态轮询和 Solver 任务取消为通过条件 | 改为 accepted/event/有界丢弃/通道分离验收 |

保留且不改方向：

- `AsrAdapter`、`TtsAdapter` 的现有参考实现及显式 `solver_speak`；
- Cortico `host.pushEvent`、Persona/Core、`outputTap` 的文本回复通路；
- KISS/robotd 的原生安全、执行和任务 ID；
- 服务目录、网页投影、跨 Host TTS/ASR 访问许可等与本清理无关的功能；
- `trajectory.js` 和录制回放工具，它们只做离线分析，不进入运行控制环；
- legacy Rust 源码仅作历史参考，不为它新增机器人能力。

---

## 2. 目标公共契约

### 2.1 适配器契约：只有装配、意图和事件

目标接口：

```js
{
  async start(),                         // 只连接原生服务，不启动动作
  describe(),                            // 设备身份和意图级 action 声明
  async dispatch(action, args, ctx),     // 只取得原生 accepted + taskId
  subscribe(emit),                       // emit 必须同步返回；返回 unsubscribe
  async close(),                         // 只断开适配器，不停止机器任务
}
```

`ctx` 仅含运行时关联信息：

```js
{ callId, turnId }
```

明确删除适配器公共方法：

```text
execute / status / cancel / runner / observe / evaluate / invoke
```

原生 API 可以在适配器私有函数中继续使用这些名字，但不得暴露给 LLM 或 core。

`describe().actions` 只声明意图，例如：

```json
{
  "deviceId": "kiss-microduck",
  "deviceType": "microduck",
  "simulated": false,
  "actions": [
    {
      "name": "play_motion",
      "parameters": { "name": ["look_left_and_center"] }
    },
    { "name": "stop", "parameters": {} }
  ]
}
```

禁止再出现 `executor`、`readOnly`、`yaw/pitch/durationMs` 等执行器或关节控制字段。

### 2.2 工具契约：accepted 不是结果

保留的机器人工具只有：

```text
robot_play_motion({ name })
robot_stop({ taskId? })
```

成功返回：

```json
{
  "ok": true,
  "accepted": true,
  "state": "accepted",
  "action": "play_motion",
  "callId": "tool-call-id",
  "taskId": "native-score-id",
  "simulated": false
}
```

约束：

- `taskId` 优先使用原生 ID，不由 Solver 伪造第二个任务真相。
- 即使原生动作瞬间完成，工具也只返回 `accepted`；完成由随后的原生事件报告。
- 明确拒绝可返回 `{ ok:false, accepted:false, state:'rejected', reason }`。
- 传输结果不明时不得自动重发，也不得写成已执行；记录投递失败事实。是否产生后续事件由原生系统决定。
- `robot_stop` 是动作意图，不是适配器生命周期 `close()`；二者不得复用名称或互相调用。
- 同一 `callId` 的并发重复调用只能 dispatch 一次。完成后只保留有界、短生命周期接收缓存；该缓存不是任务状态表。
- 不提供 `task_status/task_cancel/robot_move_head/robot_status`。

### 2.3 语义事件契约：只播跃迁

允许的 `transition`：

```text
started / completed / interrupted / failed / abnormal / preempted / stopped
```

投递 Cortico 的事件：

```json
{
  "type": "absolute-solver.robot-event",
  "ts": "2026-12-06T00:00:00.000Z",
  "origin": "internal",
  "source": "absolute-solver",
  "text": "look_left_and_center completed",
  "meta": {
    "channel": "robot.semantic",
    "transition": "completed",
    "deviceId": "kiss-microduck",
    "taskId": "native-score-id",
    "callId": "tool-call-id",
    "simulated": false
  }
}
```

规则：

- `text` 是给 LLM 的简短语义事实，不是机器对人播报稿。
- 原始回执、伺服数组、图像、token、50 Hz 遥测不进入 `meta`。
- 原生适配器按 `(taskId, transition)` 或原生序号去重；不得用无界 Set 永久保存所有事件。
- 使用 `{ trigger:'piggyback' }`，不把机器事件伪装成用户消息，不强制打断当前对话。
- `pushEvent` 只证明交给 Cortico 的事实，不证明 Persona 已回应；沉默合法。

### 2.4 有界队列契约：生产端永不等待

`core/src/devices.js` 只新增一个必要原语，例如 `BoundedSemanticEventQueue`：

```js
const queue = new BoundedSemanticEventQueue({
  capacity: 64,
  intervalMs: 100,
  deliver: async event => { /* 唯一的慢消费者 */ },
  onDrop: stats => { /* 只记审计事实 */ },
});

queue.offer(event); // 同步返回；绝不返回需要机器 await 的 Promise
queue.close();      // 清队列、停计时器、不补投
```

语义：

- 默认容量 64，可配置范围 1–256。
- 默认 100 ms，即最高 10 Hz；可配置范围 100–1000 ms，即 1–10 Hz。
- 队列满时 **drop oldest**，保留较新的机器事实；递增 `dropped`，不阻塞、不重试。
- 同一时刻只有一个慢消费者 `deliver` 在途。它等待 Cortico 时，生产端仍可同步 `offer`，超出容量即丢弃。
- 不做持久化、补投、无限去重缓存或隐式背压到机器。
- 关闭后丢弃未交付项并计数；没有“关闭前必须全部播完”的等待。
- 连续遥测必须在适配器内先降采样/转为跃迁，队列不是原始帧垃圾桶。

### 2.5 两条语言输出通道

| 通道 | 所有者 | 输入 | 输出口 | 禁止 |
|---|---|---|---|---|
| `robot.announcement` | 机器/适配器 | 开始动、到位、被打断、失败、异常、被抢占等人类可感知事实 | 独立有界播报队列 → 现有文字/TTS | 不经过 Persona，不写成模型 delta |
| `persona.response` | Cortico Persona | 对话回合正文 | 现有 `outputTap` / 显式 `solver_speak` | 不冒充动作回执，不承载机器事件队列 |

机器播报队列：

- 默认容量 8，满时 drop oldest；无输出设备/TTS 时记录 `announcement_unavailable` 并丢弃。
- 不等待 LLM，不调用 `pushUserMessage`，不生成 `response.output_text.delta`。
- 与语义事件队列分离，慢 TTS 不得堵住机器→Cortico 事件。
- 复用现有 TTS，不新增分句器、VAD 或播放协议。
- 本轮只证明通道与所有者分离，不承诺全双工、实时打断或首声延迟指标。

---

### 2.6 参考实现：真实 xuegeros 链（2026-12-06 物理验收）

目前唯一跑通过的端到端真机链（详见 `docs/tasks/2026-12-06-experiment1-xuegeros-physical-acceptance.md`）：

```text
Coo 工具 xuegeros_goal(intent=look, sector=3)
  → world 适配器（ws robotd）发 {t:'goal'}
  → robotd._goal → cerebellum.propose → execute（同一提案、同一阈值）
  → 原生 xuegeros_goal（50 Hz 实时环）
      → 安全原语：teleop lease 2 s；twist_mux 优先级 teleop 100 > nav 50 > autonomy 20，超时 0.2 s
      → cmd_vel_watchdog：require_lease、clamp 0.1 m/s & 0.5 rad/s、stop_burst 5、1 Hz 零速 keepalive
      → /cmd_vel → 底盘 MCU → /odom
  ← 原生事件 motion_started / motion_done / motion_vetoed / … → world 事件出口 → Coo
```

实测事实：

- 成功：`dispatched=true`、state ACTIVE → `/cmd_vel` 非零角速度 −0.350 rad/s ≈3.2 s → `/odom` `qz=−0.5747`（yaw≈−1.225 rad）→ `stop` → state DONE；随后 `/cmd_vel` 每 1 s 一条零速 keepalive。
- 否决：`forward` 在 propose 与 execute 两阶段一致拒绝（净空 0.199 < 0.25），`/cmd_vel` 78 条全零、`/odom` 不动。
- 故障：安全链 DDS 参与者失效时进程仍在、日志仍在刷，但 `/cmd_vel` 没有 keepalive；只有重启才恢复 → **keepalive 新鲜度才是可信健康信号**，进程/节点列表和日志新鲜度都不是。

三条时间线与真实链的对应：

| 时间线 | 真实承担者 | 周期/边界 | 本链证据 | 禁止 |
|---|---|---|---|---|
| T1 实时控制 | robotd/cerebellum → 原生 xuegeros + safety | ~50 Hz 控制；lease 2 s；mux 超时 0.2 s | 角度、里程计连续变化 | 控制帧/伺服状态不进 LLM；机器不等 LLM |
| T2 事件出口 | robotd 事件日志 + world `deliver()` | 逐事件，seq + cursor 去重 | `motion_*` 事件 | 不投 50 Hz 原始帧；不把遥测当事件 |
| T3 语义消费 | Coo / Cortico | 秒级 | 工具只拿 accepted/taskId；结果只从事件来 | 不用 `observe(full)` 轮询任务状态 |

语义跃迁映射（原生 kind → 生产事件）：

| 原生 kind | transition | 触发 | 说明 |
|---|---|---|---|
| `motion_started` | `started` | 静默\* | 开始动/开始转 |
| `motion_done` reason=`complete`/`goal_reached` | `completed`（arrived） | 静默\* | 到位/转完 |
| `motion_done` reason=`superseded` | `preempted` | 静默\* | 被新目标抢占 |
| `stop` / `motion_done` reason=`stopped` | `stopped` | 静默\* | 接口/人工停止 |
| `motion_vetoed` / `state:VETO` | `failed`（reason=`vetoed`） | `preempt` | 几何否决，带 clearance/threshold |
| `motion_blocked` / `state:BLOCKED` | `abnormal`（reason=`odom_stale`/`scan_stale`） | `preempt` | 传感器陈旧 |
| `proposal_refused` / `execute_refused` | `failed`（reason=`refused`，带 stage） | `debounce` | 提案/执行拒绝 |
| `command_failed` | `failed` | `flush` | 未下发 |
| `command_error` | `failed`（reason=`bad_command`） | `debounce` | 协议错误 |
| `tour_done` / `navigation_done` | `completed` | `flush` | 巡游/导航收尾 |

\* 当前 world 的 `MOTION_TRIGGERS` 只放行 vetoed / blocked / failed / tour·nav 完成；`motion_started`、goal 的 `motion_done`、`stop` 被有意静默（`test/world.test.mjs` 的「routine motion stays silent」）。代价是 **Coo 无法从事件得知「开始转 / 已到位」**，只能看回执或 `observe(full)`，与本设计第 3 条冲突。收敛二选一（待定）：

- (a) 放行 started / completed / preempted / stopped，接受每个动作多 1–2 条 piggyback 事实；
- (b) 保持静默，并明确「工具回执只代表受理，Coo 不保证知道何时结束」，同时禁止用 observe 追任务。

建议 (a)：符合「只播语义跃迁」，也不引入轮询。

`observe(full)` 的定位：12 扇区、pose、traveled 是**诊断证据**，只用于人工排障、验收取证、用户明确要求的一次性读数；不作为任务状态常规来源，不进入事件流，不长期喂给 LLM。

与 §2.3 正典的现存偏差（真机链 → 正典）：

- 事件类型现为 `xuegeros.motion`、`origin: 'external'`，`meta` 只有 `seq/ts/kind/historical`；正典要求 `absolute-solver.robot-event`、`origin: 'internal'`、`meta.channel='robot.semantic'` + `transition` + `taskId/callId`。
- 触发用 `preempt/flush/debounce`；正典是 `{trigger:'piggyback'}`。
- 中文播报文案与事件 `text` 合一；正典要求 `robot.announcement` 与 `persona.response` 分所有者。

三者都应在 world 出口做一次薄映射，而不是改原生链；物理实验阶段维持现状可接受。

## 3. 分阶段执行

### 阶段 A：冻结证据，防止误删无关工作

- [x] 将当前 `git status --short`、分支和 HEAD 写入执行记录。
- [x] 运行并记录当前 `npm test`，只作为改造前基线；失败也如实记录，不先修无关项。
- [x] 在 `D:\esp\tmp\opencode\absolute-solver-three-timelines-backup\` 保存：
  - `git diff --binary` 生成的补丁；
  - 当前相关未跟踪文件副本；
  - `git status --short`。
- [x] 不提交、不 stash、不 reset、不 clean，不覆盖其他目录改动。

退出条件：当前错误实现和未跟踪文件均有仓库外副本，能够人工比对。

### 阶段 B：废止旧计划，钉死新正典

- [x] 将 `2026-12-05-thin-tools-and-voice-refactor.md` 替换为短废止说明并链接本文；不再保留可误执行的阶段命令。
- [x] 将 `2026-12-02-world-llm-machine-control-framework.md` 标记为被本文取代，不再作为运行契约。
- [x] 删除未跟踪的 `2026-12-05-experience-closure-execution-prompt.md` 和 `2026-12-05-stage-1-acceptance.md`；其备份已在阶段 A 保存。
- [x] 在 `docs/ARCHITECTURE.md` 顶部加入三条时间线正典；旧审批、目标评估、同步动作和首轮 confirm 验收内容在阶段 G 同步清理。

退出条件：仓库没有一份现行文档继续要求 runner、关节工具、任务轮询或语音重建。

### 阶段 C：删除 core 的第二任务系统，加入唯一队列原语

文件：

- `packages/absolute-solver-core/src/devices.js`
- `packages/absolute-solver-core/src/index.js`
- `packages/absolute-solver-core/test/devices.test.mjs`
- `packages/absolute-solver-core/test/fixtures.test.mjs`
- `packages/absolute-solver-core/test/fixtures/sim-adapter.mjs`
- `packages/absolute-solver-core/test/fixtures/slow-adapter.mjs`

操作：

- [x] 删除 `DeviceTaskRunner` 全部代码及其导出。
- [x] 删除 `calls/tasks/queues/waiters/onTerminal/status/cancel/run/initialWaitMs` 等任务执行语义。
- [x] 保留轻量 `normalizeDeviceDescriptor`，按 §2.1 收窄 action 描述。
- [x] 实现 §2.4 的有界语义事件队列；不引入依赖。
- [x] 将便携 fixture 改为 `dispatch/subscribe/close`，由 fixture 自己产生异步语义事件。
- [x] 删除慢任务 fixture 的 `status/cancel` 契约；如仍有测试价值，改成慢事件源，否则连文件删除。
- [x] 重写测试：容量、drop oldest、1–10 Hz 限频、慢消费者不阻塞 offer、关闭不补投、描述符拒绝关节/执行器字段。

退出条件：core 中不存在任何机器任务所有权或执行等待。

### 阶段 D：World 改成薄 dispatch/subscribe 接线

文件：

- `packages/cortico-world-absolute-solver/src/adapters.js`
- `packages/cortico-world-absolute-solver/src/robot-tools.js`
- `packages/cortico-world-absolute-solver/src/world.js`
- `packages/cortico-world-absolute-solver/src/definition.js`
- `packages/cortico-world-absolute-solver/src/runtime-config.js`

操作：

- [x] registry 删除 `DeviceTaskRunner` 和 `.runner`。
- [x] registry 要求 `describe/dispatch/subscribe/close`，完成启动后订阅原生语义事件。
- [x] `emit` 只做字段白名单与 `queue.offer()`；不得 async，不得等待 `pushEvent`。
- [x] registry `dispatch` 只透传意图、参数和 callId，校验 `accepted/taskId`，不保存任务进度。
- [x] 同一 callId 并发去重；接收缓存必须有固定上限，禁止无界增长。
- [x] registry 停止时先 unsubscribe，再调用适配器 `close()`；不得隐式取消原生机器任务。
- [x] `world.js` 删除 `adapterTerminalEvents`、`onTerminal` 和 `publishAdapterResult`。
- [x] 新建一个语义事件队列和一个机器播报队列，分别按 §2.3/§2.5 投递。
- [x] `definition.js` 的事件类型改为 `absolute-solver.robot-event`，删除 `device-result`。
- [x] 配置只增加 `robotEventQueueCapacity`、`robotEventIntervalMs` 和机器播报所需的有界容量；不增加运行模式开关。
- [x] 删除 `adapter-tools.js`。

退出条件：World 不掌握动作终态，只掌握连接、投递和丢弃事实。

### 阶段 E：工具收窄到意图，适配器结果只走事件

文件：

- `packages/cortico-world-absolute-solver/src/robot-tools.js`
- `packages/cortico-world-absolute-solver/src/adapters/sim.js`
- `packages/cortico-world-absolute-solver/src/adapters/kiss.js`
- `packages/cortico-world-absolute-solver/src/RUNTIME_PROMPT.md`

操作：

- [x] 工具面只保留 `robot_play_motion` 和 `robot_stop`。
- [x] 删除 `initialWaitMs`、同步 completed、状态查询、任务列表、取消结果聚合。
- [x] 工具说明明确：“accepted 仅表示原生受理；结果只从 absolute-solver.robot-event 获知；不要轮询或重复发动作。”
- [x] sim `dispatch` 创建原生模拟 taskId 后立即返回 accepted；模拟计时器独立推进，并只发送 started/completed/interrupted 等跃迁。
- [x] sim `close` 只清理模拟订阅和计时器；`robot_stop` 才表达停止意图。
- [x] KISS 删除 `execute()` 内的等待循环和公共 `status/cancel`。
- [x] KISS `dispatch('play_motion')` 只 POST start 并验证原生 score_id/请求关联，立即返回 accepted。
- [x] KISS `dispatch('stop')` 只请求原生取消并返回 accepted；停止事实由事件回流。
- [x] KISS 没有原生事件流，故允许在适配器私有事件出口中以默认 100 ms、最低不低于 100 ms 的间隔读取原任务状态；不得放进 core、工具或 LLM。
- [x] KISS 轮询只跟踪本适配器已受理的原生 taskId，状态不变不发送，终态后停止跟踪；不得在工具返回路径等待它。
- [x] KISS `close()` 只停止事件出口并释放 owner，不遍历取消真机任务，不等待 2.5 秒停稳。
- [x] 原始 KISS receipt 只留适配器内部；语义事件只暴露白名单摘要。
- [x] 删除参数化 `move_head` 及其所有模拟/测试承诺。

退出条件：人为让 KISS 终态永不返回，工具仍已在 start/cancel 受理后返回；机器事件出口是否继续与 LLM 无关。

### 阶段 F：语音回到参考实现，拆开机器与 Persona 所有者

文件：

- `packages/cortico-world-absolute-solver/src/runtime.js`
- `packages/cortico-world-absolute-solver/src/speech.js`
- `packages/cortico-world-absolute-solver/src/tts.js`
- `packages/absolute-solver-core/src/hub.js`

操作：

- [x] 删除 `speech.js`。
- [x] 删除 `runtime.js` 的 `SpeechQueue` 实例、逐 delta 分句、预取和自动播放等待逻辑。
- [x] 恢复检查点已有的 `roundText/onRoundEnd` 参考行为，或配置关闭 `ttsAuto`；不得保留两套自动朗读路径。
- [x] 移除本轮新增 `synthesizeSegments()` 及 hub 为其扩建的播放状态机，复用原 `TtsAdapter.synthesize()`。
- [x] ASR 继续使用既有 `AsrAdapter`；不新增 VAD、持续流或 `audio_stop`。
- [x] 机器播报只经 §2.5 独立队列；不得从 `outputTap` 读取，也不得成为 `absolute-solver.message`。
- [x] Persona 正文只经 `outputTap` 或显式 `solver_speak`；不得复用机器播报事件类型。
- [x] 删除 `tools/laptop-device/`。

退出条件：测试中机器 announcement 不调用 Persona outputTap，Persona response 不进入机器 announcement 队列；没有新语音框架。

### 阶段 G：清除旧通用设备闭环和动作审批残留

范围只限已失去合理入口的通用动作/机器人审批，不误删跨 Host 服务访问许可。

core：

- [x] 从 `hub.js` 删除 `requestConfirm/consumeApproval/pendingConfirms/grants` 及 confirm 帧处理。
- [x] 从 `session.js` 删除 `sendConfirm` 和 confirm 分发。
- [x] 从 `protocol.js` 删除 `confirm` capability、帧类型、字段和校验。
- [x] 从 `settings.js` 删除 `confirmTimeoutMs`。
- [x] 删除 `approvals.js` 与 `approvals.test.mjs`。
- [x] `trajectory.js` 仍需要的 canonical JSON 小函数就地保留为离线工具私有实现，然后删除 `action.js`；不得为离线哈希重新引入动作审批模块。
- [x] 清理 core `src/index.js`、`package.json` exports、harness、demo/doctor 和 README 中的对应入口。

World / Cardputer：

- [x] runtime 删除 `ApprovalStore` 构造、审批文件路径、UI pending badge 和状态字段。
- [x] runtime config 与 Cardputer config 删除 `confirmTimeoutMs`。
- [x] Cardputer profile 默认 caps 改为 `text/display`；删除 `cp_confirm` 死描述及兼容导出。
- [x] 删除 Cardputer `src/approvals.js`、`src/action.js` 和 package 子路径导出。
- [x] 更新 Cardputer 测试，不保留“代码虽在但工具过滤掉”的假清理。
- [x] `solver_request_access/access_status` 是跨 Host ASR/TTS 服务许可，不是机器人控制环，保持独立且不得接入 `robot_*`。

退出条件：当前 Node 源码中无 confirm/digest/nonce/goalOutcome/observe/evaluate 的通用设备动作入口。

### 阶段 H：测试与验收入口同步改写

- [x] `world/test/robot-tools.test.mjs`：只测 accepted、原生 taskId、异步事件、停止意图、schema 收窄和事件异常。
- [x] `world/test/adapters.test.mjs`：只测装配、订阅清理、dispatch 去重和生命周期；删除 runner 查询。
- [x] `world/test/runtime.test.mjs`：增加机器播报与 Persona response 分离断言。
- [x] `tools/task-acceptance.mjs`：模拟验收改为“工具 accepted → 原生事件 started/completed → 无任务查询工具 → LLM 慢时仍有界丢弃”。
- [x] `tools/adapters-package-smoke.mjs`、`world-package-smoke.mjs`、`check-core-package.mjs`：删除同步 completed 和 runner 状态断言。
- [x] core conformance 改为文本/通知回执闭环，不再走 confirm；机器人事件队列用独立测试验证。
- [x] 更新 `tools/task-acceptance.mjs.agent.md` 与其他 agent 说明，避免旧命令复活。
- [x] 测试全部离线，不连接 KISS/机器人；KISS 用 fake fetch。

---

## 4. 必须通过的行为测试

### 4.1 LLM 慢，机器不等

1. 让 `host.pushEvent` 返回一个测试期间永不 resolve 的 Promise。
2. 原生 sim 继续推进 started → completed。
3. 对事件源连续 `offer()`，每次均同步返回。
4. 断言队列长度始终 `<= capacity`，`dropped > 0`，没有未 bounded 的 Promise 数组。
5. 断言机器计时器完成不依赖释放 `pushEvent`。

### 4.2 动作慢，工具不等

1. 让原生完成事件由测试手动控制，暂不发送。
2. 调用 `robot_play_motion`。
3. 断言返回 `accepted:true`、原生 `taskId`，且没有 `completed/terminal/evidence`。
4. 断言未发生 `status` 查询。
5. 测试随后手动发 completed，断言它只出现在 `absolute-solver.robot-event`。

### 4.3 机器快，LLM 只看到过滤摘要

1. 向适配器输入一批模拟原始帧/重复状态。
2. 断言无原始帧进入 Cortico。
3. 只有语义跃迁进入队列，并受 1–10 Hz 与容量限制。
4. 队列溢出时旧项被丢弃且有计数，生产端没有等待。

### 4.4 工具面没有越界

断言运行时机器人工具名精确为：

```text
robot_play_motion
robot_stop
```

并断言不存在：

```text
robot_move_head / robot_status / task_status / task_cancel
solver_device_* / solver_confirm
```

`robot_play_motion` 参数不得出现 `yaw/pitch/durationMs/joint/rad/mode/approval`。

### 4.5 停止只是单向意图

1. `robot_stop` 只调用原生 cancel/stop 请求并返回 accepted。
2. 工具不得返回 cancelled/stopped。
3. 原生确认停止后才发送 `stopped` 或 `interrupted` 事件。
4. World/adapter `close()` 不得隐式调用 `robot_stop`。
5. 原生急停/抢占不需要先调用任何 LLM 工具。

### 4.6 两个语言所有者不混

1. 适配器发送带机器播报文本的 completed 事件。
2. 断言机器播报进入 announcement 队列，Cortico 收到的是独立 semantic event。
3. 断言未产生 Persona `response.output_text.delta`。
4. 产生 Persona 正文时，断言不进入机器 announcement 队列。
5. TTS 不可用时只丢弃机器播报并记录，不阻塞 semantic event。

### 4.7 生命周期无暗环

1. 关闭 World 先停止订阅和队列，再关闭传输。
2. 迟到原生事件不能进入已关闭队列。
3. 关闭不补投、不等待全部播报、不自动停止原生任务。
4. 重启后不恢复旧任务表，因为 Solver 根本没有任务表。

---

## 5. 静态清理检查

在源码和工具范围执行；历史文档和 legacy Rust 不计入现行实现：

```powershell
rg -n "DeviceTaskRunner|initialWaitMs|robot_move_head|robot_status|task_status|task_cancel|solver_device_|solver_confirm|SpeechQueue|synthesizeSegments|publishAdapterResult|adapterTerminalEvents" packages tools
```

目标：无现行引用。

```powershell
rg -n "consumeApproval|requestConfirm|ApprovalStore|goalOutcome|observation/v1|normalizeAction|pendingConfirms" packages/absolute-solver-core packages/cortico-world-absolute-solver packages/cortico-world-cardputer tools
```

目标：无通用动作审批/目标评估引用；历史快照另行标注。

```powershell
rg -n "\.execute\(|\.status\(|\.cancel\(|setInterval|setTimeout" packages/cortico-world-absolute-solver/src packages/absolute-solver-core/src/devices.js
```

逐项人工核对：

- 适配器私有原生 API 调用可以存在；
- core/World/工具不得调用适配器任务 status/cancel；
- 事件出口计时器只能存在于适配器或有界队列；
- 不得存在等待动作终态的循环。

---

## 6. 验证命令与证据

按顺序执行并记录真实数字：

```powershell
npm test
npm run demo
npm run doctor
npm run test:pack
node tools/task-acceptance.mjs --adapter sim --action look-left
node tools/world-package-smoke.mjs
node tools/adapters-package-smoke.mjs
```

补充定向测试：

```powershell
node --test packages/absolute-solver-core/test/devices.test.mjs
node --test packages/cortico-world-absolute-solver/test/robot-tools.test.mjs packages/cortico-world-absolute-solver/test/adapters.test.mjs packages/cortico-world-absolute-solver/test/runtime.test.mjs
```

证据写入本文末尾的执行记录：

- 每步实际通过/失败数字；
- 工具返回 JSON 与后续语义事件 JSON，证明 accepted 和 completed 分离；
- 队列容量、丢弃数、慢消费者测试；
- 两个语言通道的 spy 结果；
- grep 结果；
- `physicalAcceptance: not_run`，模拟结果不得写成真机。

任何测试失败都先修复或明确记录，不能通过删除关键断言获得绿色结果。

---

## 7. 文档收尾

- [x] `README.md`：当前状态改为三条时间线和意图工具，不再写 DeviceTaskRunner/confirm。
- [x] `docs/ARCHITECTURE.md`：三条时间线为机器人部分唯一正典；删除 LLM 审批运动、目标评估和同步回读闭环。
- [x] `docs/DEVICE-ADAPTERS.md`：完整重写为 §2 的最小适配器契约。
- [x] core/World/Cardputer `AGENTS.md` 与 README：更新公共导出、工具、配置和验证入口。
- [x] `RUNTIME_PROMPT.md`：只说明 accepted/event，不再教模型查询任务或报告工具即完成。
- [x] 历史文档只保留短废止横幅和链接，不作为执行手册。
- [x] 不修改 registry 发布状态，不发布，不部署，不声称真机验收。

---

## 8. 完成定义

只有全部满足才算完成：

- [x] 50 Hz 控制代码零修改、零接管。
- [x] 机器事件生产路径没有 `await` LLM/Cortico/TTS。
- [x] 事件队列有界、1–10 Hz、允许丢弃，且测试证明慢消费者不会反压机器。
- [x] LLM 工具只有意图级 `robot_play_motion/robot_stop`。
- [x] 工具只返回 accepted + 原生 taskId；结果只经语义事件回流。
- [x] Solver 无第二任务表、执行器队列、状态轮询工具或关节目标。
- [x] 机器事实播报和 Persona 对话回复分通道、分所有者。
- [x] 新 SpeechQueue/VAD/audio_stop/浏览器设备骨架不存在。
- [x] 旧通用设备 broker、审批和目标评估公开入口不存在。
- [x] 全部离线测试、打包和模拟验收通过，证据真实记录。
- [x] 未连接真机、未修改原生机器人、未发布、未整库 reset/clean。

---

## 9. 回退原则

- 回退只用于恢复误删的无关工作，不用于保留旧错误架构的运行时开关。
- 优先从阶段 A 的仓库外补丁/文件副本做人工比对和定向恢复。
- 不执行整库 `git reset --hard` 或 `git clean`。
- 如果新实现尚未通过验收，不加载到现场，不发布；旧候选也不得因此自动部署。
- 真机安全事件、原生控制策略和机器人仓库不在本回退范围内，因为本计划从不修改它们。

---

## 10. 执行记录（实施时填写）

- 基线状态：分支 `wip/thin-tools-2026-12-05`，HEAD `2c0b016b21c1dfc8b1d7f8b396ecf0ef0a5673d1`；改造前 `npm test` = 117 tests / 117 pass / 0 fail（922.7 ms，`D:\esp\tmp\opencode\absolute-solver-baseline-test.txt`）。工作树原有未提交改动全部保留。
- 仓库外备份：`D:\esp\tmp\opencode\absolute-solver-three-timelines-backup\`；含 `git-status.txt`、`head.txt`、`working-tree.diff` 与未跟踪文件副本。未执行 commit/stash/reset/clean。
- 阶段 A：已冻结状态、基线与补丁；基线失败数为 0，无需先修无关项。
- 阶段 B：`2026-12-05-thin-tools-and-voice-refactor.md` 改为废止说明；`2026-12-02-world-llm-machine-control-framework.md` 加被取代横幅；删除两份未跟踪执行文档（备份在仓库外）；`docs/ARCHITECTURE.md` 顶部加入三条时间线正典；另给 `2026-11-26-cardputer-protocol-canon.md` 加历史横幅。
- 阶段 C：删除 `DeviceTaskRunner` 及其导出、任务/等待/状态/取消语义；`devices.js` 只保留 `normalizeDeviceDescriptor` 与 `BoundedSemanticEventQueue`；fixture 改为 `dispatch/subscribe/close`，删除 `slow-adapter.mjs`。定向测试 6/6 通过。
- 阶段 D：`adapters.js` 只做装配、dispatch 与订阅；删除 `.runner`；固定 128 条 callId 接收缓存；`world.js` 新增语义/播报两个有界队列并删除 `adapterTerminalEvents`/`publishAdapterResult`/`onTerminal`；事件类型改为 `absolute-solver.robot-event`；配置新增 `robotEventQueueCapacity`/`robotEventIntervalMs`/`robotAnnouncementQueueCapacity`。
- 阶段 E：`robot-tools.js` 只保留 `robot_play_motion`/`robot_stop`；sim `dispatch` 立即返回 accepted，计时器只发事件；KISS 删除公共 `execute/status/cancel`，私有轮询 ≥100 ms，只跟踪已受理 taskId；删除参数化 `move_head` 与 `adapter-tools.js`。
- 阶段 F：删除 `speech.js` 和 `SpeechQueue`；`outputTap` 恢复原子回合文本路径与 `onRoundEnd` 单次自动朗读；移除 `synthesizeSegments()`；机器播报只走独立队列与 `hub.notify`，Persona 正文只走 `outputTap`/`solver_speak`；删除 `tools/laptop-device/`。
- 阶段 G：从 core 删除 confirm/approval 代码、导出、帧、能力与设置；删除 `approvals.js`、`action.js`、`approvals.test.mjs`；轨迹工具原地保留私有 canonical JSON；World/Cardputer 删除 `ApprovalStore`、`confirmTimeoutMs`、`cp_confirm`；Cardputer caps 改为 `text/display`；跨 Host `solver_request_access/access_status` 保留且独立。
- 阶段 H：重写 `adapters.test.mjs`（10 项）、`robot-tools.test.mjs`（7 项，含慢消费者/有界丢弃）、`runtime.test.mjs`（22 项，通道分离）；改写 `task-acceptance.mjs`、两个 package smoke、`check-core-package.mjs` 和 agent 说明；全部测试离线，KISS 用 fake fetch。另同步 `docs/north-star.md`、`docs/RELEASING.md`、`docs/protocol.md`、`src/ENV_PROMPT.md` 和 `check-core-package.mjs.agent.md`/`adapters-package-smoke.mjs.agent.md`，删除现行文档中的审批/runner 口径。
- 静态 grep：`packages/**/src` 对 `DeviceTaskRunner|initialWaitMs|robot_move_head|robot_status|task_status|task_cancel|solver_device_|solver_confirm|SpeechQueue|synthesizeSegments|publishAdapterResult|adapterTerminalEvents` = **0**；`packages/**/src` 对 `consumeApproval|requestConfirm|ApprovalStore|goalOutcome|observation/v1|normalizeAction|pendingConfirms` = **0**。把 `tools/` 和测试也算入后，只有 `test/robot-tools.test.mjs` 的 `goalOutcome` 否定断言和验收脚本中的禁用工具名清单命中；剩余匹配只在历史任务文档、已标注 CORE.md 或**否定断言**中，没有现行实现引用。
- 定时器/调用检查：源码中只有 KISS 私有状态轮询、sim 私有动作计时器、请求超时和队列限频；没有 `.execute(`/`.status(`/`.cancel(`，没有等待动作终态的循环。
- `npm test`：**94 tests / 94 pass / 0 fail**（1179.0 ms，`D:\esp\tmp\opencode\absolute-solver-final-test.txt`）。定向：core devices 6/6；World robot-tools+adapters+runtime 39/39（robot-tools 7/7、adapters 10/10、runtime 22/22）。
- `npm run demo`：PASS；hello/message/delta/receipt 全部 ok，`simulated:true`，`physicalAcceptance:not_run`。
- `npm run doctor`：ok；文件与运行时依赖检查通过，hello/message/delta/receipt 全部 ok，`physicalAcceptance:not_run`。
- `npm run test:pack`：退出码 0；`tools/world-package-smoke.mjs` 与 `tools/adapters-package-smoke.mjs` 由该入口在仓库外安装后执行（不在仓库根直接运行，避免把 workspace 链接当独立分发证据）。core 仓库外安装、公开导出、包内测试、demo、doctor 通过；World 归档外部安装后 `robot_play_motion` 返回 `state:"accepted"`、`taskId:"sim-task-1"`，事件 `["started","completed"]`，2 条机器播报独立到达，receipt `sent=1/acked=1/timedOut=0`；适配器组合 checks 通过。
- 模拟 accepted/event 验收：`node tools/task-acceptance.mjs --adapter sim --action look-left` 退出码 0：
  - 工具返回：`{"ok":true,"accepted":true,"state":"accepted","action":"play_motion","callId":"acceptance-motion","taskId":"sim-task-1","simulated":true}`；无 `completed/terminal/evidence`。
  - 后续事件：`{"type":"absolute-solver.robot-event","origin":"internal","source":"absolute-solver","text":"look_left_and_center completed","meta":{"channel":"robot.semantic","transition":"completed","taskId":"sim-task-1","callId":"acceptance-motion","simulated":true}}`。
  - 工具面：`["robot_play_motion","robot_stop"]`，`forbidden:[]`，无任务查询工具。
  - 有界丢弃：`capacity=2, pending=2, dropped=8, inFlight=true, dispatches=8, slowestDispatchMs=0`；`pushEvent` 永不 resolve，dispatch 仍立即返回。
  - 完整输出：`D:\esp\tmp\opencode\absolute-solver-task-acceptance.json`。
- 通道分离证据：`runtime.test.mjs` 的 “machine announcements and Persona responses keep separate owners” 通过。机器人 `started/completed` 各产生 1 条独立 `notice`（2 条，文本含 `look_left_and_center`），同时 Cortico 收到独立 `absolute-solver.robot-event`；Persona `outputTap` delta 只到设备 delta，announcement 队列 `delivered` 不增加，也未产生 `absolute-solver.message`。
- 真机：`physicalAcceptance: not_run`。本轮未连接 KISS/机器人、未加载现场、未修改原生控制器、未发布或部署。
- World 控制/通信补充（2026-12-06）：callId 接收缓存由固定 128 条补上完成后 60 秒过期，避免长进程把已完成受理当作永久任务表；sim 在显式 `taskId` 不存在时返回 `task_not_found`，不再误停其他动作；KISS 私有状态轮询串行化，同一时刻最多一个 status 请求，停止/关闭后的迟到回执不得复活已移除任务。新增三项测试后 `npm test` = **97 tests / 97 pass / 0 fail**（1908.6 ms）。
- 真机参考链（2026-12-06 晚，§2.6）：以 xuegeros 实验一的真机链路校准三时间线——Coo → world(ws robotd) → robotd/cerebellum（同一提案同一阈值）→ 原生 xuegeros + safety（teleop lease 2 s、mux 0.2 s、clamp 0.1 m/s & 0.5 rad/s、1 Hz 零速 keepalive）→ `/cmd_vel` → 底盘 → `/odom`。记录实测：`dispatched=true` 后 −0.350 rad/s ≈3.2 s、`qz=−0.5747`；`forward` 净空 0.199 < 0.25 两阶段一致否决；DDS 卡死时进程/日志都在但 keepalive 消失，故健康判据用 keepalive 新鲜度。同节记录三处待收敛偏差：world 事件类型/`origin`/`meta` 不符合 §2.3 正典；触发用 preempt/flush/debounce 而非 piggyback；播报文案与事件 text 未拆分。另指出 `motion_started`/goal 的 `motion_done` 被静默，导致 Coo 只能靠 `observe(full)` 得知到位（建议放行 started/completed/preempted/stopped）。本节只写文档，未改 world 运行时。
- 未完成项与原因：无计划内未完成项。真机运动/安全现场验收按计划明确排除，需另行签收。
