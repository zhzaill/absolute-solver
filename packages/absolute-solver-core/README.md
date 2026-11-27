# absolute-solver-core

Absolute Solver World 内部复用的便携引擎。只依赖 Node.js 22+ 的内置模块；不需要 Cortico、world、具体硬件、WebSocket 服务、ASR 或 TTS。Coo 安装和启用的是 `cortico-world-absolute-solver`；World 注入传输和消息入口，其他 World 也可依赖同一 core 版本。

当前抽取范围：v1 帧契约、会话状态机、UTF-8 帧预算、心跳、消息 ack 缓存、动作摘要审批与一次性消费、通知/动作/播放回执及 PCM 工具。目录发现、持久化游标补投、完整活动受众策略仍需后续接入；现有 origin 路由已复用原实现。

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

`hub.streamDelta/streamPhase/streamRoundEnd/streamAbort` 面向当前 origin；消息成功接收时更新 origin。审批通过 `requestConfirm({action,timeoutMs?,allowRemember?})` 请求，通过 `consumeApproval(result)` 在执行副作用前消费。动作变更、未签发 nonce、修改有效期、过期及重复消费都会失败；只有明确只读的动作可记住许可。

通知使用 `await hub.notify({text,...})` 等待 `notice_ack`，返回 `sent/acked/timedOut/devices`。`awaitActionResult(correlationId,timeoutMs?)` 绑定请求时的 origin 会话，接收 `action_result`；缓存按设备与关联 ID 隔离。`speak(text)` 等待 `playback_ack`。发送成功与设备回执始终分别记录。

调用方必须为每个并发操作使用独立的 notice ID / correlation ID；当前不支持对同一 ID 同时创建多个等待。ack、许可及回执缓存随进程重启失效。

World 负责启动传输、注入大脑、设备 UI/固件方言、可选的服务客户端与存储路径。Cardputer 是 Absolute Solver World 的 profile，legacy 包复用其运行层和本包机制，core 不会导入 World 或兼容壳。
