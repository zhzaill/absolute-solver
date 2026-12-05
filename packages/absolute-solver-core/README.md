# absolute-solver-core

Absolute Solver World 内部复用的便携引擎。只依赖 Node.js 22+ 的内置模块；不需要 Cortico、world、具体硬件、WebSocket 服务、ASR 或 TTS。Coo 安装和启用的是 `cortico-world-absolute-solver`；World 注入传输和消息入口，其他 World 也可依赖同一 core 版本。

当前抽取范围：v1 帧契约、会话状态机、UTF-8 帧预算、心跳、消息 ack 缓存、动作摘要审批与一次性消费、通知/动作/播放回执、PCM 工具，以及主机设备适配契约和请求关联。目录发现、持久化游标补投、完整活动受众策略仍需后续接入；首版只允许一条设备连接拥有活动对话。

## 独立运行

在本目录运行，无须安装依赖：

```sh
npm test
npm run demo
npm run doctor
```

demo 使用自报 `simulated: true` 的内存设备，演示 `hello → message → delta → confirm → receipt`。doctor/conformance 的模拟成功只证明契约闭环，不能作为真机 L2 或 Cardputer 10/10 验收。

可以用 `npm pack` 打包后安装到独立 Node 项目。入口与子路径均为 ESM：

```js
import { DeviceHub, normalizeAction } from 'absolute-solver-core';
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

执行动作由消费者自己实现，必须先消费返回的许可：

```js
const approval = await hub.requestConfirm({ action });
const permit = hub.consumeApproval(approval);
if (!permit.ok) throw new Error(permit.error);
await applyAction(approval.action); // 只有这里才产生调用方的副作用。
```

独立 demo 的 L2 是内存假设备发出的 `notice_ack`，不验证真实显示、音频播放或设备动作。它不启动网络监听。

## 消费者接口

`new DeviceHub(options)` 接受以下可选参数：

| 参数 | 契约 |
|---|---|
| `settings` | 覆盖 `DEFAULT_SETTINGS` 的预算、超时、准入 token；不自动监听端口或读取环境变量 |
| `pushUserMessage` | 异步 `{text,mode,deviceId,deviceKind,msgId,via}` → `{cursor?}`；缺省时消息失败，不伪造接受 |
| `serverName` | welcome 的服务名，默认 `absolute-solver-core` |
| `helloDefaults` | 缺省 `deviceKind: 'generic'`、`caps: ['text']`；方言可显式覆盖 |
| `approvals` | `ApprovalStore`，默认只在内存保存；显式文件路径才会读写磁盘 |
| `asr` / `tts` | 默认禁用；消费者提供 `{enabled, transcribe(pcm)}` / `{enabled, synthesize(text)}` |
| `log` / `fact` | 可选日志与事实回调；异常不会关闭 hub |

`hub.attach(socket, request?)` 需要兼容下列最小传输接口：`on(event, listener)`、`send(data, callback?)`、`ping()`、`close(code, reason)`、可选 `terminate()`，以及 `readyState === 1`、`bufferedAmount`。输入事件为 `message(data,isBinary)`、`pong`、`close`、`error`。这些接口可由 WebSocket 或内存适配器提供。每条连接的文本和二进制输入共用一条串行链。

设备首帧为 `hello {v:1,deviceId,fw,caps?,deviceKind?,token?,maxFrameBytes?,simulated?}`。`simulated` 若出现必须为布尔值；模拟器必须主动声明 `true`。未声明或 `false` 不能证明物理设备存在。后续帧、close code、分帧工具见 `absolute-solver-core/protocol`。

`hub.streamDelta/streamPhase/streamRoundEnd/streamAbort` 面向当前 origin。第一条设备消息锁定活动连接；其他连接的消息明确返回 `conversation_busy`。同一连接仍可发送后续消息。仅 `streamPhase({state:'idle'})` 释放对话；模型工具轮的 `streamRoundEnd()` 不释放。调用方必须接入真实运行阶段，不能以消息投递完成代替运行结束。活动连接断开后，新连接不继承旧轮输出，仍等待运行 idle。审批通过 `requestConfirm({action,timeoutMs?,allowRemember?})` 请求，通过 `consumeApproval(result)` 在执行副作用前消费。动作变更、未签发 nonce、修改有效期、过期及重复消费都会失败；只有明确只读的动作可记住许可。

通知使用 `await hub.notify({text,...})` 等待 `notice_ack`，返回 `sent/acked/timedOut/devices`。`awaitActionResult(correlationId,timeoutMs?)` 绑定请求时的 origin 会话，接收 `action_result`；缓存按设备与关联 ID 隔离。`speak(text)` 等待 `playback_ack`。发送成功与设备回执始终分别记录。

调用方必须为不同操作使用独立的 notice ID / correlation ID；同一会话对同一 action correlation ID 的等待合并，其他会话不会覆盖该等待。ack、许可及回执缓存随进程重启失效。

World 负责启动传输、注入大脑、设备 UI/固件方言、可选的服务客户端与存储路径。Cardputer 是 Absolute Solver World 的 profile，legacy 包复用其运行层和本包机制，core 不会导入 World 或兼容壳。

## 主机设备适配契约

`absolute-solver-core/devices` 导出 `normalizeDeviceDescriptor`、`DeviceRequestBroker` 和 `deviceRequestAction`。World 持有适配器注册表，并向 broker 注入 `resolveAdapter(deviceId)`；core 不加载硬件模块，不启动轮询。适配器仅使用以下公开接口：

- `describe()` 返回 `{deviceId,deviceType,adapterVersion,simulated,capabilities,freshness,evidence}`。每项能力为 `{id,supported,available,reason,modes}`；`modes` 仅允许 `read/shadow/physical`。支持能力、后端可用、审批、物理租约与执行确认是独立字段。
- `invoke({deviceId,capability,requestId,correlationId,mode,args})` 返回包含同一 `deviceId/requestId/correlationId` 的回执。回执显式给出 `{taskId?,state,terminal,confirmed,physical,simulated,evidence,reason?}`；后端原始任务号和原始证据保留在 `evidence`。缺失确认不得报终态完成。
- 可选 `status({...request,taskId})` / `cancel({...request,taskId})` 查询和取消同一后端任务；取消受理不等于停止确认。物理租约、现场前置和 readback 仍由执行适配器检查并保留在结果中。

Broker 另附版本化的 `goalOutcome: {version:1,status:'unknown',reason:'goal_not_evaluated',evidence:[]}`。它刻意不从 `ok`、`state:'settled'` 或 `terminal:true` 推断用户目标完成；现阶段只表示执行任务回执已归一化，目标评估仍由更高层基于独立观察完成。旧字段保持原样，wire-v1 不变。

```js
const broker = new DeviceRequestBroker({
  resolveAdapter: (id) => adapters.get(id),
  consumeApproval: (grant) => hub.consumeApproval(grant),
  fact: (type, result) => record(type, result),
});
const request = { deviceId: 'device-1', capability: 'task', requestId: 'r1', mode: 'shadow', args: {} };
const accepted = await broker.invoke(request);
const status = await broker.status({ deviceId: 'device-1', requestId: 'r1' });
// 物理请求需先用 deviceRequestAction(request) 请求 hub 审批，将原始返回值作为 approval。
broker.close();
```

请求缓存按 `deviceId/requestId` 隔离，绑定最初适配器对象、参数、模式和原始后端任务。同请求合并且不重执行；复用 ID 改参数返回冲突。无回执、断线、超时和适配器替换保持 `unknown` 与原原因，重复 invoke 不自动重试执行；后续 status 可继续读取已知任务。缓存仅在本进程内保留，不声称具有跨重启幂等性。`close()` 结束等待，不能作为实体停止证据。

所有扩展字段均属于主机契约与事实记录；wire-v1 的 hello、能力枚举和 playback_ack 严格字段保持不变。模拟标记必须显式：shadow 请求的动作回执始终为 `simulated:true`，即使 describe 的遥测后端为真实来源；真实遥测身份和新鲜度继续保留在 describe 和回执 evidence 中。其他模式的回执模拟标记必须与设备描述一致。`simulated:false` 本身不是真机执行证据。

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
