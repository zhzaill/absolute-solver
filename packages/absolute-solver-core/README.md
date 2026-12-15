# absolute-solver-core

Absolute Solver World 内部复用的便携引擎。只依赖 Node.js 22+ 的内置模块；不需要 Cortico、world、具体硬件、WebSocket 服务、ASR 或 TTS。Coo 安装和启用的是 `cortico-world-absolute-solver`；World 注入传输和消息入口，其他 World 也可依赖同一 core 版本。

当前抽取范围：v1 帧契约、会话状态机、UTF-8 帧预算、心跳、消息 ack 缓存、通知/播放/动作回执、PCM 工具，以及主机设备描述符校验和有界语义事件队列。通用动作审批链已删除；目录发现、持久化游标补投、完整活动受众策略仍需后续接入；首版只允许一条设备连接拥有活动对话。

## 独立运行

在本目录运行，无须安装依赖：

```sh
npm test
npm run demo
npm run doctor
```

demo 使用自报 `simulated: true` 的内存设备，演示 `hello → message → delta → notice receipt`。doctor/conformance 的模拟成功只证明契约闭环，不能作为真机 L2 或 Cardputer 10/10 验收。

可以用 `npm pack` 打包后安装到独立 Node 项目。入口与子路径均为 ESM：

```js
import { DeviceHub, BoundedSemanticEventQueue, normalizeDeviceDescriptor } from 'absolute-solver-core';
import { runConformance } from 'absolute-solver-core/harness';

const hub = new DeviceHub({
  pushUserMessage: async ({ text, deviceId }) => {
    // 将输入交给调用方自己的大脑/事件系统；返回其实际游标。
    return { cursor: 1 };
  },
  fact: (type, data) => console.log(type, data),
});
// hub.attach(socket): 传输接好之后注入 socket。
// 结束时调用 hub.close()，清理会话、计时器和待决回执。
```

机器人事件由消费者自己的适配器产生，core 只提供有界队列原语：

```js
const queue = new BoundedSemanticEventQueue({
  capacity: 64,        // 1–256
  intervalMs: 100,     // 100–1000 ms
  deliver: async event => pushToBrain(event),
  onDrop: stats => record('robot.event_dropped', stats),
});
queue.offer(event);    // 同步；绝不等待大脑
queue.close();         // 丢弃未交付项，不补投
```

core 不掌握机器人任务、执行器、状态查询或取消。

独立 demo 的 L2 是内存假设备发出的 `notice_ack`，不验证真实显示、音频播放或设备动作。它不启动网络监听。

## 消费者接口

`new DeviceHub(options)` 接受以下可选参数：

| 参数 | 契约 |
|---|---|
| `settings` | 覆盖 `DEFAULT_SETTINGS` 的预算、超时、准入 token；不自动监听端口或读取环境变量 |
| `pushUserMessage` | 异步 `{text,mode,deviceId,deviceKind,msgId,via}` → `{cursor?}`；缺省时消息失败，不伪造接受 |
| `serverName` | welcome 的服务名，默认 `absolute-solver-core` |
| `helloDefaults` | 缺省 `deviceKind: 'generic'`、`caps: ['text']`；方言可显式覆盖 |
| `asr` / `tts` | 默认禁用；消费者提供 `{enabled, transcribe(pcm)}` / `{enabled, synthesize(text)}` |
| `log` / `fact` | 可选日志与事实回调；异常不会关闭 hub |

`hub.attach(socket, request?)` 需要兼容下列最小传输接口：`on(event, listener)`、`send(data, callback?)`、`ping()`、`close(code, reason)`、可选 `terminate()`，以及 `readyState === 1`、`bufferedAmount`。输入事件为 `message(data,isBinary)`、`pong`、`close`、`error`。这些接口可由 WebSocket 或内存适配器提供。每条连接的文本和二进制输入共用一条串行链。

设备首帧为 `hello {v:1,deviceId,fw,caps?,deviceKind?,token?,maxFrameBytes?,simulated?}`。`simulated` 若出现必须为布尔值；模拟器必须主动声明 `true`。未声明或 `false` 不能证明物理设备存在。后续帧、close code、分帧工具见 `absolute-solver-core/protocol`。

`hub.streamDelta/streamPhase/streamRoundEnd/streamAbort` 面向当前 origin。第一条设备消息锁定活动连接；其他连接的消息明确返回 `conversation_busy`。同一连接仍可发送后续消息。仅 `streamPhase({state:'idle'})` 释放对话；模型工具轮的 `streamRoundEnd()` 不释放。调用方必须接入真实运行阶段，不能以消息投递完成代替运行结束。活动连接断开后，新连接不继承旧轮输出，仍等待运行 idle。

通知使用 `await hub.notify({text,...})` 等待 `notice_ack`，返回 `sent/acked/timedOut/devices`。`speak(text)` 等待 `playback_ack`。发送成功与设备回执始终分别记录。机器人动作结果只由 World 转发原生语义事件；core 不提供动作结果等待、缓存或设备执行回读入口。

调用方必须为不同通知使用独立的 notice ID。ack 与通知回执状态随进程重启失效。

World 负责启动传输、注入大脑、设备 UI/固件方言、可选的服务客户端与存储路径。Cardputer 是 Absolute Solver World 的 profile，legacy 包复用其运行层和本包机制，core 不会导入 World 或兼容壳。

## 主机设备适配契约

`absolute-solver-core/devices` 导出 `normalizeDeviceDescriptor` 和 `BoundedSemanticEventQueue`。World 持有适配器装配、生命周期和事件订阅；core 不加载硬件模块，不启动轮询，也不保存任务表。

- `describe()` 返回 `{deviceId,deviceType,simulated,actions}`。每项动作为 `{name,parameters?}`，`parameters.name` 是命名动作数组；`executor/readOnly/yaw/pitch/durationMs/joint/rad` 等字段会被拒绝。
- `dispatch(action,args,{callId,turnId})` 只返回原生受理事实，通常是 `{accepted:true,taskId}` 或 `{accepted:false,reason}`。适配器不通过 dispatch 返回完成、证据或任务进度。
- `subscribe(emit)` 注册同步事件出口，`emit` 只发 `started/completed/interrupted/failed/abnormal/preempted/stopped` 等语义跃迁；返回 unsubscribe。
- `close()` 只断开适配器并释放本地资源，不停止或取消原生任务。

```js
const queue = new BoundedSemanticEventQueue({
  capacity: 64,
  intervalMs: 100,
  deliver: event => publish(event),
  onDrop: stats => record('robot.event_dropped', { reason: stats.reason, dropped: stats.dropped }),
});
adapter.subscribe(payload => queue.offer(payload));
await adapter.dispatch('play_motion', { name: 'look_left_and_center' }, { callId: 'r1' });
// started/completed 由 queue 后续投递；dispatch 不等待它们。
```

队列满时丢弃最旧项并递增 `dropped`；`offer()` 同步返回；同一时刻只有一个 `deliver` 在途；`close()` 丢弃未交付项且不补投。缓存只在进程内。simulated 必须由适配器显式声明并保留，不能把模拟完成当作真机证据；simulated:false 本身也不证明物理执行。

## 反馈轨迹验证（本地候选）

`verifyTrajectory(trace, contract)` 是离线、确定性的只读验证器。它按源时间验证
依次到达、持续保持、限时回中等条件，输出每阶段的帧区间、实际保持时长和样本数；
失败或证据不足时返回具体帧及比较值。调用不加载适配器，不改变执行状态或许可。

```js
import { verifyTrajectory } from 'absolute-solver-core';
const result = verifyTrajectory({ frames: recordedFrames }, {
  version: 1, id: 'look-and-return', maxGapMs: 50,
  invariants: [{ path: 'facts.policy', op: 'eq', value: 'walk' }],
  stages: [
    { id: 'look', withinMs: 2000, holdMs: 120,
      conditions: [{ path: 'facts.yawDeg', op: 'gte', value: { baseline: 'facts.yawDeg', offset: 10 } }] },
    { id: 'return', withinMs: 3000, holdMs: 300,
      conditions: [{ path: 'facts.yawDeg', op: 'within', value: { baseline: 'facts.yawDeg' }, tolerance: 3 }] },
  ],
});
```

每帧为 `{timeMs, sequence, sessionId, simulated, facts}`；`timeMs` 使用同一源时钟，
`sequence` 是严格递增的非负安全整数或最多 30 位十进制整数字符串。
条件路径只读取自有 `facts.*` 字段，支持 `eq/neq/gt/gte/lt/lte/within`，不执行代码。
`baseline` 引用首帧数值，可加 offset；`within` 是目标值 ± tolerance。
`withinMs` 从上一阶段完成时起算，首阶段从首帧算起；`holdMs` 必须连续满足，
失败样本清空当前保持计数。`minSamples` 默认 2，单帧不能完成两个阶段。

所有帧先通过会话、模拟标记、源序号、时间和最大间隔校验。断帧、重放、会话变化、
缺字段或记录在截止前结束返回 `unknown`；已证实的约束违反或超时返回
`not_achieved`。全局 invariants 检查整个输入，包括完成阶段后的尾部；有限采样
只能证明记录中的连续性，不能排除采样之间未观测的行为。trace/contract 的 SHA-256
用于复现实验，不证明采样者身份或记录真实性；结果仅覆盖该记录，不签收真机技能。

独立命令：`node bin/verify-trace.mjs TRACE.json CONTRACT.json`。退出码
0/1/2 分别表示 achieved/not_achieved/unknown 或输入错误。鸭子的 MD-01 历史录制
可在仓库根目录通过 `npm run replay:head -- --recording FILE.ndjson --output NEW_DIRECTORY`
转换并验证；机器人字段映射留在仓库工具中，不进入本包。
