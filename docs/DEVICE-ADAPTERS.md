# 主机设备适配契约

2026-12-06 起，本文件描述机器人三条时间线中的**薄适配器契约**；旧 broker / observe / evaluate /
invoke / confirm / runner 契约已删除，不可按旧接口接入。

World 持有适配器注册表、Cortico 接线和有界事件队列；适配器只负责连接原生系统、声明意图、
转发意图和输出语义跃迁。50 Hz 控制、租约、限位、平衡、人工接管和急停始终由原生
KISS/robotd 或设备端执行。

Cortico 的控制就是 LLM 调用工具（MCP / World tools）。动作选择、组合和后续判断属于 LLM，
接线层不增加规划器、工作流引擎或 Agent 程序执行框架。设备 `action_result` 及 core 的动作
结果等待/缓存/超时配置已删除；动作结果只走下述原生语义事件出口。

## 适配器接口

```js
{
  async start(),                         // 只连接原生服务，不启动动作
  describe(),                            // 设备身份和意图级 action 声明
  async dispatch(action, args, ctx),     // 只取得原生 accepted + taskId
  subscribe(emit),                       // emit 必须同步返回；返回 unsubscribe
  async close(),                         // 只断开适配器，不停止机器任务
}
```

`ctx` 只含 `{ callId, turnId }`。公共接口中不存在
`execute / status / cancel / runner / observe / evaluate / invoke`；原生 API 可以在适配器
私有函数里继续使用这些名字，但不得暴露给 LLM 或 core。

`describe()` 只声明意图：

```json
{
  "deviceId": "kiss-microduck",
  "deviceType": "microduck",
  "simulated": false,
  "actions": [
    { "name": "play_motion", "parameters": { "name": ["look_left_and_center"] } },
    { "name": "stop", "parameters": {} }
  ]
}
```

禁止 `executor`、`readOnly`、`yaw/pitch/durationMs`、`joint/rad` 等执行器或关节控制字段。
`normalizeDeviceDescriptor` 会拒绝这些字段。

## 接入入口

主机可 `await world.registerAdapter(adapter)`，或在 worlds.absolute-solver 内部设置：

```json
{
  "profile": "web",
  "adapterModules": [{
    "module": "cortico-world-microduck/adapter",
    "exportName": "createMicroduckAdapter",
    "options": {
      "deviceId": "microduck-01",
      "config": { "shadowMode": true }
    }
  }]
}
```

模块只能由可信操作者配置为本机绝对路径或已安装包；设备消息不能指定模块。
鸭包由鸭仓维护，另行安装，不成为 Solver 对 sibling checkout 的依赖。

## dispatch 契约

- 只透传意图、参数和 `callId`；同一 `callId` 的并发重复调用只 dispatch 一次。
- 原生受理返回 `{ accepted: true, taskId }`；`taskId` 优先使用原生 ID，不伪造第二个任务真相。
- World 只返回 `ok/accepted/state:'accepted'` + `taskId`；不返回 `completed/terminal/evidence`。
- 即使原生动作瞬间完成，工具也只返回 `accepted`；完成由随后的事件报告。
- 明确拒绝返回 `{ accepted: false, reason }`；传输结果不明时不得自动重发或写成已执行。
- 接收缓存固定上限 128 条、完成后保留 60 秒，只是 callId 去重，不是任务状态表。
- `robot_stop` 是动作意图，不是适配器生命周期 `close()`；二者互不调用。

## 事件契约

允许的 `transition`：

```text
started / completed / interrupted / failed / abnormal / preempted / stopped
```

适配器 `emit()` 同步返回，World 只做字段白名单和 `queue.offer()`，绝不 `await` Cortico。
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

原始回执、伺服数组、图像、token、50 Hz 遥测不进入 `meta`。原生适配器按
`(taskId, transition)` 或原生序号去重，不得用无界 Set 永久保存所有事件。
事件使用 `{ trigger:'piggyback' }`，不伪装成用户消息，不强制打断当前对话。

## 有界语义事件队列

`absolute-solver-core/devices` 导出 `BoundedSemanticEventQueue`：

```js
const queue = new BoundedSemanticEventQueue({
  capacity: 64,        // 1–256
  intervalMs: 100,     // 100–1000 ms，即 1–10 Hz
  deliver: async event => { /* 唯一慢消费者 */ },
  onDrop: stats => { /* 只记审计事实 */ },
});
queue.offer(event);   // 同步返回，绝不返回需要机器 await 的 Promise
queue.close();        // 清队列、停计时器、不补投
```

- 满时 drop oldest，保留较新的机器事实；递增 `dropped`，不阻塞、不重试。
- 同一时刻只有一个 `deliver` 在途；Cortico 慢只导致丢弃，不影响机器。
- 不做持久化、补投、无限去重缓存或隐式背压到机器。
- 关闭后丢弃未交付项并计数，没有“关闭前必须全部播完”的等待。
- 连续遥测必须在适配器内先降采样/转为跃迁，队列不是原始帧垃圾桶。

World 配置：`robotEventQueueCapacity`（默认 64，1–256）、`robotEventIntervalMs`
（默认 100，100–1000）、`robotAnnouncementQueueCapacity`（默认 8，1–64）。

## 两条语言通道

| 通道 | 所有者 | 输入 | 输出口 | 禁止 |
|---|---|---|---|---|
| `robot.announcement` | 机器/适配器 | 开始动、到位、被打断、失败、异常、被抢占等人类可感知事实 | 独立有界播报队列 → 现有文字/TTS | 不经过 Persona，不写成模型 delta |
| `persona.response` | Cortico Persona | 对话回合正文 | 现有 `outputTap` / 显式 `solver_speak` | 不冒充动作回执，不承载机器事件队列 |

播报队列默认容量 8，满时 drop oldest；无输出设备/TTS 时记录 `announcement_unavailable`
并丢弃。它不等待 LLM，不调用 `pushUserMessage`，不生成 `response.output_text.delta`，
也不得堵住语义事件队列。

## 内置适配器

- `sim`：`dispatch` 创建模拟原生 taskId 后立即返回 accepted；独立计时器只发
  `started/completed/stopped` 事件。`close` 只清理订阅和计时器。
- `kiss`：`dispatch('play_motion')` 只 POST start 并校验原生 `score_id`、请求关联和
  deployment；`dispatch('stop')` 只请求原生 cancel。没有原生事件流，因此适配器私有
  事件出口以 ≥100 ms 间隔读取原任务状态，只跟踪自己已受理的 taskId；原始 receipt
  留在适配器内部。`close()` 只停止出口并释放 owner，不取消真机任务。

## World 工具与路由

工具面只有：

```text
robot_play_motion({ name })
robot_stop({ taskId? })
```

`robot_play_motion` 的参数枚举来自当前适配器描述；成功返回只说明原生受理。
不存在 `robot_move_head / robot_status / task_status / task_cancel / solver_confirm /
solver_device_*`。结果只从 `absolute-solver.robot-event` 获知；LLM 不轮询、不重复发动作。

真机的具体能力也可以由其专用 World 直接提供。当前 Coo 使用 Microduck World 的
`md_walk({vx,vy,vyaw,duration_ms})` / `md_stop({})` 连接鸭子的原生 `robot.move`；
`md_repertoire.walking` 查询该入口的可用性和拒绝原因，执行命令反馈走 `microduck.walk`。
该实现位于鸭仓，Solver 不重复拥有设备。内置 KISS 的头部命名动作不能代替走路工具，
默认 sim 不能控制真机；工具描述和环境提示会明确显示当前适配器身份与模拟标识。
受理及新鲜命令反馈都不等于实际位移，当前交付与真机签收见
[走路工具记录](tasks/2026-12-07-coo-walking-tool.md)。

Core 暂时只允许一个活动设备对话，其他连接明确 busy。Coo 真正 idle 才释放，
工具轮 `onRoundEnd` 不释放，close/stop 兜底；不是完整并发或持久 turn 路由。
公开 `profiles.registerProfile/listProfiles/resolveProfile` 允许主机注册方言，web 直接
支持新 deviceKind，省略 caps 仍只有 text。

## 生命周期

- World register 先判重，再 start 和订阅；stop 等待在途注册回滚，逐个 unsubscribe，
  再调用适配器 `close()`，最后关闭队列和传输。
- 清理失败保留实例供重复 stop 重试。
- 关闭不补投、不等待全部播报、不自动停止原生任务；迟到原生事件不能进入已关闭队列。
- 重启后不恢复旧任务表，因为 Solver 根本没有任务表。

## 验证与恢复边界

`npm test` 分别覆盖 core、World、Cardputer 壳；`npm run test:pack` 在仓库外安装
core/World/壳/ws 归档并验证公开出口、意图受理与语义事件。
`node tools/task-acceptance.mjs --adapter sim --action look-left` 离线验证
accepted → started/completed、无查询工具、有界丢弃；`physicalAcceptance` 固定为 `not_run`。

模拟兼容通过、现场 Coo/播声/KISS 恢复、真机动作开放分别签收。不能把归档可安装
当作 registry 已发布、真实 Coo 已安装、板端身份已确认、物理动作或现场安全已通过。
