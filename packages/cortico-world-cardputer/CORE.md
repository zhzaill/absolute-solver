# 核心批注（Cardputer 通信中控）

> **已被取代（2026-12-06）**：本文只保留为历史实现批注，不是执行手册。当前机器人架构以
> [`docs/ARCHITECTURE.md`](../../docs/ARCHITECTURE.md) 与
> [`docs/DEVICE-ADAPTERS.md`](../../docs/DEVICE-ADAPTERS.md) 为准；通用动作审批、
> `confirm` 帧、`ApprovalStore`、`consumeApproval`、`cp_confirm` 和审批文件均已删除。
> 下文涉及审批、 digest、nonce 的段落只用于理解历史，不得据此恢复实现。

> **基座抽取更新（2026-11-27）**：本文以下旧章节保留为原实现的设计批注。通用机制的源码现位于 [`absolute-solver-core/src`](../absolute-solver-core/src/)，本包 `hub.js` 是消费者配置适配，`session.js` / `approvals.js` / `action.js` / `audio.js` 是兼容导出；`protocol.js` 只额外保留 Cardputer 默认值与 senderKey。基座接口与独立演示见 [`absolute-solver-core/README.md`](../absolute-solver-core/README.md)，三层架构见 [`ARCHITECTURE.md`](../../docs/ARCHITECTURE.md)。本文的缺省 caps 指 Cardputer 方言，基座缺省只声明 text。审批消费现要求服务端签发的 nonce 与原有效期完全一致；不能用记住的 digest 自造 nonce。

这份文件是 `src/` 的逐层批注，不是使用说明。目标是：你问“为什么这样、边界在哪、坏了会怎样、我当时为什么没选另一个方案”，都能在这里找到答案；每个答案都指向具体文件/函数。

只批注核心。测试、模拟器、WebUI 面板、打包说明都不在核心范围内。

> **状态：草稿（2026-11-27 已做正典对齐）。** 本包是实现细节，不是架构正典；架构以 [`docs/ARCHITECTURE.md`](../../docs/ARCHITECTURE.md) 为准。`package.json` 仍是 `private`，不宣称生产可用。
>
> 2026-11-27 已实现：
> - `delta`/`phase`/`confirm`/`notice`/TTS 默认只发发起设备（`origin`）；`notice` 只有显式 `broadcast` 才广播；
> - `notice_ack` / `playback_ack` / `action_result` 三个设备回执帧；
> - 审批绑定动作摘要 `{tool,args,target,risk,summary}` + `digest` + `nonce` + `expiresAt`；
> - 高风险动作只允许「同意一次」，禁止本会话/永久；
> - `consumeApproval` 一次性消费与重放拒绝；
> - 新增 `noticeAckTimeoutMs` / `playbackAckTimeoutMs` / `actionResultTimeoutMs`。
>
> 仍未实现：真实设备 conformance、执行端对 `consumeApproval` 的实际接线、设备侧动作工具。旧章节中与本节冲突的，以本节为准。

---

## 0. 一句话

设备只看见一条 WebSocket；Core 只看见事件、工具和输出旁路；中间的状态机、幂等、心跳、审批、音频窗口全在中控里。**中控是唯一所有者，WebView/托盘/设备屏幕都不是。**

---

## 1. 拓扑与数据流

```text
ADV / MicroDuck
      │  ws://<本机IP>:7789
      ▼
world.js  ── 装配 WorldHost、WS 服务端、工具、outputTap
      │
      ├── hub.js      多连接、广播、审批、音频、幂等
      │      │
      │      └── session.js   单连接状态机、心跳、帧预算、音频窗口
      │              │
      │              └── protocol.js  解析/校验/拆帧/UTF-8
      │
      ├── pushEvent({type:'user_message', …}, {trigger:'interrupt'})
      │        └── Cortico Core 主 session
      │
      ├── outputTap() → {t:'delta'} → hub → 设备
      └── onRunPhase() → {t:'phase'} → hub → 设备
```

数据方向只有三条：

1. **设备 → Core**：`message` / `audio_end` → `pushEvent`。
2. **Core → 设备**：`outputTap` 的正文增量 → `delta` 帧；`onRunPhase` → `phase` 帧。
3. **工具 → 设备 → 工具**：`cp_notify` / `cp_confirm` / `cp_speak`。

没有第四条“World 直接改设备状态”的暗路；所有设备动作都经过 hub。

---

## 2. 文件职责

| 文件 | 职责 | 不做什么 |
|---|---|---|
| `src/protocol.js` | 线协议常量、字段校验、严格 UTF-8、按码点拆帧 | 不碰 socket、不碰 Cortico |
| `src/session.js` | 一条连接：hello、心跳、顺序链、音频窗口、关闭 | 不做业务决策 |
| `src/hub.js` | 多连接、广播、幂等、审批、ASR/TTS 调度、事实日志 | 不 import Cortico |
| `src/world.js` | World 契约：start/stop、pushEvent、outputTap、onRunPhase、tools、webUi | 不实现协议细节 |
| `src/config.js` | `worlds.cardputer` 默认值与配置组 | 不读写文件 |
| `src/definition.js` | `WorldDefinition`、preflight、configOptions、describe | 不启动服务 |
| `src/approvals.js` | “本会话/永久”审批记忆 | 不决定动作是否安全 |
| `src/audio.js` | PCM16 16 kHz mono：WAV 头、容器校验、分块 | 不转码、不重采样 |
| `src/asr.js` | OpenAI 兼容 `/v1/audio/transcriptions` | 不编造文本 |
| `src/tts.js` | OpenAI 兼容 `/v1/audio/speech`，只收 PCM/WAV | 不猜容器 |
| `src/endpoint.js` | http(s) 根地址校验、固定路径拼接、响应体上限 | 不跟随重定向 |
| `src/ENV_PROMPT.md` | 给模型的通信契约与工具用法 | 不写实现细节 |

依赖方向是单向的：`world → hub/session/protocol/audio/asr/tts/approvals/config`；`hub → session/protocol/audio`；`session → protocol/audio`。没有反向 import，所以 hub/session 可以在没有 Cortico 的环境里单独跑。

---

## 3. 不变量总表

把这些当成“任何修改都不能破坏”的断言。

| 编号 | 不变量 | 由谁保证 |
|---|---|---|
| I1 | 出站文本只能拆帧，不能截断/替换；拼接后与原文逐码点相等 | `protocol.splitUtf8` + `buildTextFrames` |
| I2 | 入站先量字节，再严格 UTF-8 解码；非法帧进不了业务层 | `protocol.parseFrame` |
| I3 | 版本判定先于其它 hello 字段 | `protocol.validateHello` |
| S1 | hello 之前只接受 hello；其它帧一律 4402 | `session.handleText` |
| S2 | 每条连接的帧按到达顺序处理 | `session.chain` |
| S3 | 任何关闭都会注销连接并唤醒待决审批 | `session.close` + `hub.sessionClosed` |
| A1 | 没有设备 = 拒绝 | `hub.requestConfirm` |
| A2 | 超时 = 拒绝，`reason='timeout'` | `hub.requestConfirm` 的 timer |
| A3 | 同一 requestId 只结算一次 | `hub.pendingConfirms` 的 delete-first |
| A4 | “本会话”只在内存；“永久”才落盘 | `approvals.ApprovalStore` |
| U1 | 录音与放音互斥 | `session.beginRecording` + `hub.speak` |
| U2 | TTS 超出预算就拒绝，不截断 | `hub.speak` |
| W1 | 设备上行只变成外部 `user_message` | `world.pushUserMessage` |
| W2 | delta 从设备连上后的下一批输出开始，不补发半句 | `world.outputTap` + Core 每批现取 |
| W5 | bind/port/token/maxFrameBytes 快照；其余超时热改 | `world.start` 的 settings getter |

---

## 4. 线协议逐帧批注

### 4.1 方向

- **设备 → 中控**：JSON 文本，字段 `type`。二进制只用于 PCM。
- **中控 → 设备**：握手/控制用 `type`；流式用 `t`。
- 为什么混用？固件按方向切字段最省事：上行永远读 `type`，下行流式永远读 `t`。t3 用统一 `type`，但它没有“同一条连接上两种消费模式”的需求；这里把流式单独命名，避免把 `delta` 当成命令分支。

### 4.2 hello

```json
{"type":"hello","v":1,"token":"…","deviceId":"adv-01",
 "deviceKind":"cardputer-adv","fw":"0.1.0","maxFrameBytes":4096,
 "caps":["text","confirm","display","audio"]}
```

校验顺序（`validateHello`）：

1. `type === 'hello'`；
2. `v` 是整数；
3. `v === 1`，否则 `protocol_version` + 4400；
4. 未知字段；
5. token（配置了才要求）；
6. `deviceId` / `deviceKind` / `fw` / `maxFrameBytes` / `caps`。

为什么版本先判？如果先查字段，未来版本的 hello 可能因为字段形状不同而得到“缺字段”的错误，设备会以为是固件 bug，而不是“该升级/降级”。版本错误必须一眼可辨。

`maxFrameBytes` 取 `min(服务端 4096, 设备声明值)`：设备可能只有更小的接收缓冲；中控尊重它。设备声明最小值 256，因为 `welcome`/`error` 这类握手帧也要塞得下。

`caps` 默认 `['text','confirm','display']`，必须包含 `text`。`audio` 不默认给：没有麦克风的 MicroDuck 不应收到音频帧。`display` 是屏幕能力，对应中控下行的 `notice` 帧；没有声明 `display` 的设备不会收到 `notice`。`text` 是基础文本能力，对应 `delta` / `phase` / `confirm` 的正文。

### 4.3 message

```json
{"type":"message","id":"a1b2c3d4","text":"…","mode":"interrupt"}
```

- `id`：1-16 位 `[A-Za-z0-9_-]`。为什么这么短？t3 的 1-16 位是设备端最容易生成、最容易在屏幕上显示的尺寸；8 位十六进制足够 24 h 内不碰撞。
- `mode`：`interrupt` → `pushEvent` trigger `interrupt`；`queue` → `piggyback`（只入队，随下一批投递，不刷新计时器）。默认 `interrupt`，因为掌机输入通常是“打断当前动作，先看这句话”。
- `text`：完整 UTF-8。桥不 trim、不截断、不替换。空串拒绝。
- 幂等键是 `${deviceId}\0${id}`，缓存 ack 24 h。缓存的是 **结果**，不只是请求：失败 ack 也会被重复返回。要重试失败，必须换新 id（和 t3 一致）。

### 4.4 confirm

设备回：

```json
{"type":"confirm","id":"c1","requestId":"9f3c2a1b7d4e","choice":1}
```

- `choice` 1=同意一次，2=拒绝，3=本会话，4=永久。
- 只有声明了 `confirm` 能力的设备才接受。
- 同一 `id` 的重复 confirm 会返回缓存 ack，不会二次结算。
- 同一 `requestId` 的第二次选择（不同 id）会得到 `ack ok:false "request no longer pending"`。
- 谁先回答谁生效；**正典没有 cancel 帧**。其它设备屏幕上的 confirm 会自然过期；迟到的选择得到 `ack ok:false "request no longer pending"`，不会被二次结算。

### 4.5 ping/pong

- 设备可以发 `{"type":"ping","id":"p"}`，中控回 `{"type":"pong","id":"p"}`。
- 中控同时用 WebSocket 协议层 ping/pong 做心跳；设备发应用层 ping 不能替代 WS pong，反之亦然。
- 为什么两套？应用层 ping 让设备能主动探活；WS ping 让服务端能主动发现死链。两者互不干扰。

### 4.6 音频

```json
{"type":"audio_start","id":"a1","sampleRate":16000,"format":"pcm16","channels":1}
```

- 二进制帧：裸 PCM，signed 16-bit LE、mono、16 kHz、无头。
- `audio_end` 立即 ack，然后异步转写；`transcript_final` 晚到。
- `audio_cancel` 丢弃缓冲，永远 ack ok。
- 窗口外二进制帧 → `audio_not_started`，丢帧但不断连接。
- 空帧/奇数字节 → `bad_audio`，窗口保持。
- 超时/超预算 → 丢弃窗口并报错。

### 4.7 中控下行的流式帧

```json
{"t":"delta","text":"…"}
{"t":"phase","state":"tools","round":2,"running":["cp_notify"],"enteredAt":"…"}
{"t":"round_end"}
{"t":"abort","reason":"interrupt"}
```

- `delta` 可能有多条，带 `part`/`total` 时表示同一条长文本被拆帧；设备按 `part` 拼接。
- `phase.running` 最多 16 个工具名，防止极端情况下帧过大；这是展示裁剪，不是协议截断。
- `phase` 有去重：相同 JSON 不重复发；新连接 hello 后会收到最近一次快照。

### 4.8 notice / confirm（下行控制）

- `notice`：`{type:'notice', id?, title?, text, level}`。只有声明 `display` 的设备会收到；标题超过 64 字节时并入正文，不截断。
- `confirm`：`{type:'confirm', requestId, action, digest, nonce, expiresAt, options, text}`。`text` 可能带 `part`/`total`；`action` 是 `{tool,args,target,risk,summary}`；高风险动作的 `options` 不含 3/4。
- **没有 `confirm_cancel` 帧。** 第一个有效选择结算后，其它设备不收到任何撤回帧；它们按自己的 `expiresAt` 到期。迟到的 confirm 得到 `ack ok:false`。

### 4.9 帧总表（方向见列）

设备 → 中控的帧**全部带 `type`**，没有 `t`。中控 → 设备握手/控制帧带 `type`，模型流与运行阶段带 `t`。

| 帧 | 方向 | 形状（确切的键） |
|---|---|---|
| `welcome` | 中控→设备 | `{type:'welcome', v, server, deviceId, maxFrameBytes}` |
| `ack` | 中控→设备 | `{type:'ack', id, ok, error?, cursor?}`；`cursor` 只在成功的 message ack 上出现 |
| `error` | 中控→设备 | `{type:'error', code, message}` |
| `pong` | 中控→设备 | `{type:'pong', id?}`；回应设备 `ping` |
| `delta` | 中控→设备 | `{t:'delta', text, refusal?, part?, total?}` |
| `phase` | 中控→设备 | `{t:'phase', state, round?, running, retryAt?, enteredAt}` |
| `round_end` | 中控→设备 | `{t:'round_end'}` |
| `abort` | 中控→设备 | `{t:'abort', reason}` |
| `notice` | 中控→设备 | `{type:'notice', id, title?, level, text, part?, total?, broadcast?}`；需要 `display` 能力；默认 origin |
| `confirm` | 中控→设备 | `{type:'confirm', requestId, action, digest, nonce, expiresAt, options, text, part?, total?}`；`action={tool,args,target,risk,summary}` |
| `audio_start` | 中控→设备 | `{type:'audio_start', id?, sampleRate, format, channels, bytes}` |
| `audio_end` | 中控→设备 | `{type:'audio_end', id?}` |
| `transcript_final` | 中控→设备 | `{type:'transcript_final', text, part?, total?}` |
| `notice_ack` | 设备→中控 | `{type:'notice_ack', id, displayedAt}`；L2 通知回执 |
| `playback_ack` | 设备→中控 | `{type:'playback_ack', id, startedAt, finishedAt, bytes}`；L2 播放回执 |
| `action_result` | 设备→中控 | `{type:'action_result', correlationId, ok, readback?, detail?}`；设备侧执行结果与回读 |
| 二进制 | 中控→设备 | 裸 PCM16 / 16 kHz / mono，100 ms 或设备 `maxFrameBytes` 允许的更小块 |

`part`/`total` 只在长文本被拆帧时出现；单帧放得下时不出现。

### 4.10 关闭码

| 码 | 触发 | 设备应做什么 |
|---|---|---|
| 4000 | 同 deviceId 新连接 | 不要重连（旧连接被替换） |
| 1009 | 单帧超限 | 检查帧大小，不要原样重发 |
| 1013 | 连接数满 | 退避重连 |
| 4400 | 协议版本不匹配 | 升级固件或中控 |
| 4401 | token 被拒 | 不要重连，检查 token |
| 4402 | 首帧/hello 非法 | 修固件，不要靠重连解决 |
| 4408 | hello 超时 | 保留 token，退避重连 |
| 4409 | 心跳超时 | 退避重连 |

---

## 5. 连接状态机

```text
connect
  │
  ├─ hello timer (10 s)
  │
  ├─ 非 hello / 非法帧 ──> error + close 4402
  ├─ 版本错 ──> error protocol_version + close 4400
  ├─ token 错 ──> error auth + close 4401
  ├─ 超时 ──> error hello_timeout + close 4408
  │
  └─ 合法 hello ──> ready
                     │
                     ├─ message/confirm/audio/ping
                     ├─ WS ping 每 30 s；漏 2 次 pong ──> error heartbeat_timeout + close 4409
                     └─ close/error ──> closed（注销 + 唤醒审批）
```

实现位置：`session.js` 的 `handleText` / `handleHello` / `startHeartbeat` / `close`。

**为什么用一条 promise 链？** WebSocket 的 `message` 事件是同步回调，但 `pushEvent` 是异步的。如果两条消息几乎同时到达，`await pushEvent` 可能让第二条先完成，事件库里顺序就反了。`session.chain = chain.then(...)` 把每条连接的文本和二进制都串行化，保证：
- `audio_start` 一定在它后面的二进制帧之前；
- 同一设备的连续消息按到达顺序进入 Core；
- 不同设备之间不互相阻塞。

**心跳检测延迟**：第 1 跳记 missed=1，第 2 跳记 missed=2，第 3 跳才关闭。也就是“漏 2 次”约 90 s 才确认。这是 WS 心跳的固有延迟：第 2 跳时无法知道第 2 个 pong 是否还在路上。

**关闭幂等**：`close()` 先置 `closed=true`，`handleClose()` 看到已关闭就返回。这样 `socket.close` 触发的 `'close'` 事件不会二次 `unregister` 或二次结算审批。

---

## 6. 幂等与顺序

- 缓存位置：`hub.acks`，键 `${deviceId}\0${id}`，值 `{ack, expiresAt}`。
- 只对 `message` 和 `confirm` 生效。`ping`/`audio_*` 不缓存：它们没有“重复执行会产生副作用”的语义，缓存反而会让设备拿到过期 ack。
- 缓存的是 ack 对象，包括 `ok:false`。重复失败不会变成成功。
- 清理：每 10 分钟扫一次过期项；进程重启即清空（与 t3 的“重启忘记”一致）。
- 为什么不做磁盘持久化？24 h 幂等是为了“断线重连后补收 ack”，不是跨重启事务。把 ack 写盘会引入文件损坏、版本迁移和隐私问题；设备在重启后应使用新 id。

顺序：
- 同一连接：`session.chain` 串行。
- 同一设备重连：旧连接被 4000 替换，旧连接上尚未完成的 `pushEvent` 可能仍在跑；新连接不会重放旧事件。Core 侧由事件库游标保证不重复投递（`pushEvent` 落库后水位推进）。
- 多设备：各自独立串行；hub 广播不保证两台设备之间的相对到达顺序，协议不依赖它。

---

## 7. 审批

### 7.1 状态

```text
requestConfirm
  ├─ key 已永久允许 ──> allow_always (remembered)
  ├─ key 已本会话允许 ──> allow_session (remembered)
  ├─ 没有 confirm 设备 ──> deny / device_offline
  └─ 广播 confirm
        ├─ 设备按 1 ──> allow_once
        ├─ 设备按 2 ──> deny
        ├─ 设备按 3 ──> allow_session + 内存记忆
        ├─ 设备按 4 ──> allow_always + 落盘
        ├─ 超时 ──> deny / timeout
        └─ 所有目标断开 ──> deny / device_offline
```

### 7.2 记忆语义

- `session`：`ApprovalStore.session` Set，只在进程内存；World 重启失效。
- `always`：`ApprovalStore.always` Set，写 `dataDir/cardputer-approvals.json`，原子写（tmp + rename）。
- key 是调用方给的稳定标识（建议 `动作:对象`）。key 不记录提示词正文，避免把命令/密钥写进磁盘。
- 为什么“同意一次”不记忆？一次授权用完即弃；把它记下来会让下一次同 key 的请求静默通过，违背“一次”的语义。
- 为什么没有“拒绝记忆”？拒绝是安全的默认值；记住拒绝会让用户以后无法通过同一 key 重新授权，除非手动清。当前只提供 `revoke` 清理已允许项。

### 7.3 多设备

- 请求广播给所有声明 `confirm` 的设备。
- 第一个有效选择结算；**不向其它设备发 cancel**（正典没有 cancel 帧）。其它设备的 confirm 按 `expiresAt` 自然过期，迟到选择得到 `ack ok:false`。
- 如果一台设备先断开，它的 `pending.sessions` 移除；全部断开才按 `device_offline` 拒绝。
- 不做“主设备”角色：谁先按谁生效，符合“平权设备”的简单模型。如果以后要限制审批权，应加 `role` 字段，而不是在 hub 里猜。

### 7.4 2026-11-27 审批实现

- `src/action.js` 的 `normalizeAction` 把 `{tool,args,target,risk,summary}` 规范化，`digestAction` 算 SHA-256；`args` 键排序后参与 digest。
- `hub.requestConfirm({action, allowRemember})` 返回 `{decision, digest, nonce, action, requestId}`；高风险判定是 fail-closed：`risk !== 'read'` 或工具名不匹配只读前缀（read/get/list/search/inspect/observe/status）都算高风险，强制 `allowRemember=false`，`options` 只含 1/2。
- 选择 1 写入一次性 grant `grants[digest+nonce]`；选择 3/4 只对同一 digest 记入 `ApprovalStore`，且低风险才可选。
- `hub.consumeApproval({action,digest,nonce,expiresAt})` 校验 digest 一致、未过期、nonce 未用过、grant/记忆存在；消费后写 `usedNonces`，重放返回 `nonce_replayed`。
- 执行端（Cortico 工具或设备动作）必须在副作用前调用 `consumeApproval`；本包不替执行端做这个判断，也不提供 shell 执行。

---

## 8. 音频通道

### 8.1 上行

```text
audio_start → binary PCM × N → audio_end
                                  │
                                  ├─ 拼 WAV
                                  ├─ POST /v1/audio/transcriptions
                                  ├─ transcript_final → 设备
                                  └─ pushEvent(user_message, via='asr') → Core
```

- `audio_end` 先 ack，转写异步；设备可以立刻继续发消息。
- ASR 失败：`error {code:'asr_failed', message}`，不产生 user_message。
- 空录音：`ack ok:false "no audio received"`。
- 上限：`audioMaxSeconds` 秒 × 32 000 B/s；超限丢弃窗口并报错，不截断后转写。

### 8.2 下行

```text
tts.synthesize(text) → PCM
  → audio_start {bytes}
  → 3200 B 二进制块 × N
  → audio_end
```

- 只接受 PCM16/16 kHz/mono 或同格式 WAV。MP3/OGG 等容器直接报错，绝不把压缩字节当 PCM 播。
- 长文本按句切段合成后拼接；不截断。
- 目标只取第一台声明 `audio` 的设备，避免多台同时外放回声。

### 8.3 ES8311 麦克风/扬声器互斥

- 录音窗口打开 → `hub.speak` 返回 `audio_busy`。
- `speakerBusy` 为真 → `audio_start` 返回 `ack ok:false "speaker_busy"`。
- `speakerBusy` 从合成开始保持到“PCM 时长 + 500 ms”。
- 设备固件也必须先停 Mic 再开扬声器；桥在两端都拒绝并发，避免把回采当用户输入。
- 为什么不在桥里自动停 Mic？桥不能替设备改硬件状态；它只能拒绝并发，把约束说清楚。固件必须实现自己的 ES8311 切换。

---

## 9. World ↔ Core 契约

### 9.1 start / stop

- `start(host)`：读配置 → 建 approvals/ASR/TTS → 建 hub → 建 WS 服务端 → 等 `listening`。
- 绑定非回环地址且 token 为空 → 直接抛错，不启动。这是 preflight 之外的第二道门。
- `stop()`：先 `hub.close()`（关闭所有连接、唤醒审批），再 `server.close()`，1.5 s 兜底。
- `start` 失败会清理 server 并置 offline，不会留下半开的监听。

### 9.2 pushEvent

```js
host.pushEvent({
  type: 'user_message',
  ts, source: 'cardputer',
  text,
  senderKey: 'cardputer' | 'microduck' | <kind>,
  meta: { deviceId, deviceKind, msgId, via },
}, { trigger: 'interrupt' | 'piggyback' });
```

- 永远 `origin: external`（默认），不伪造 internal。
- `senderKey` 由 `deviceKind` 决定，不信任设备自报的任意 senderKey。
- `trigger` 由 `mode` 决定；默认 interrupt。
- 为什么用 `user_message`？让设备输入和桌宠/控制台的用户消息同级；Persona 的 `eventDelivery` 决定它进 tool 帧还是 user 消息。

### 9.3 outputTap

- Core 每批投递时现取 `world.outputTap()`；没有 ready 设备返回 `undefined`。
- 只转发 `response.output_text.delta` 和 `response.refusal.delta`；reasoning 不转发（避免把内部推理推上屏）。
- `externalizes` 与 Core 默认一致：正文/拒答/函数调用一旦出现，preempt 不再取消该轮。
- `onRoundEnd` 发 `round_end`；`ttsAuto` 为真时把本轮正文交 TTS。
- `onAbort` 发 `abort` 并清空本轮正文缓存。
- **不补发**：设备在流中途连上，只能收下一批；这是有意的，避免把半句话当完整消息。

### 9.4 onRunPhase

- Core 在主循环调用栈上同步调用；这里只做 `ws.send` 入队，不等待 I/O。
- 相同 phase 去重；新连接 hello 后收到最近快照。
- 隐藏 World 不接收通知（Core 侧保证）。

### 9.5 工具

| 工具 | 失败语义 |
|---|---|
| `cp_notify` | 没设备 → `sent:0`，不抛错（通知不是事务） |
| `cp_confirm` | 没设备/超时/断开 → `decision:'deny'`，不抛错（拒绝是有效结果） |
| `cp_speak` | 没 TTS/录音中/扬声器忙 → 抛错（模型应知道这次没说出来） |
| `cp_devices` | 只读；hub 未启动返回 offline 快照 |

`cp_confirm` 标 `barrierAfter: true`：模型必须等到设备真实选择才能继续，不能在同一条输出里接着执行危险动作。

### 9.6 webUi / configOptions

- `webUi()` 只声明 `config`、`lamps`、`badges`、`promptDocs`；没有自定义面板。
- 配置组由 `CONFIG_GROUP` 渲染；`bind` 下拉由 `definition.configOptions('cardputer.bind')` 现列本机 IPv4。
- 没有 `webUiClient`：核心不附带浏览器 bundle；需要自定义面板时再加，不要让面板成为核心依赖。
- `x-hot:false` 的项（bind/port/token/maxFrameBytes/各超时）改完需要重启 World；其余热改在下次使用时生效（settings getter）。

---

## 10. 配置：快照 vs 热改

`world.start` 里：

- **快照**：`bind`、`port`、`token`、`maxFrameBytes`。它们在 `start` 时读一次，之后不变；改这些必须重启 World，因为要重新 bind/重新鉴权/重新算帧预算。
- **热改**：`maxClients`、`helloTimeoutMs`、`heartbeatMs`、`heartbeatMaxMissed`、`idempotencyTtlMs`、`confirmTimeoutMs`、`audioMaxSeconds`、`audioIdleTimeoutMs`。用 getter 每次现取；下一次连接/下一次审批/下一次音频窗口生效。
- **ASR/TTS 地址与模型**：在 `start` 时构造 adapter，改 URL 需要重启；token 从 `ctx.secret(name)` 读取，不写配置。
- **eventLogPath**：`start` 时解析；改路径需要重启。

为什么不全热改？重新 bind 一个已监听的端口不是“热更新”，是重建；半热半不热比明确重启更容易排错。

---

## 11. 多设备与 MicroDuck

- 设备平权：所有 ready 设备收 `delta`/`phase`；声明了 `display` 的设备才收 `notice`；任一台可发 `message`；审批谁先按谁生效。
- 同一 `deviceId` 新连接替换旧连接（close 4000），避免两个“同一设备”同时写事件。
- `deviceKind` 只影响 `senderKey` 和 `caps` 默认值；协议不认具体硬件。
- MicroDuck 接同一协议时：
  - `deviceKind: "microduck"` → `senderKey: "microduck"`；
  - `caps` 可只声明 `text`/`confirm`，不声明 `audio`；
  - 现有 `cortico-world-microduck` 仍是运动权威（SSH/robotd）；本 World 不复制运动工具，只承载消息/屏幕/审批/可选音频。
- 复用核心：`import { CardputerHub, DeviceSession } from 'cortico-world-cardputer'`；这两个模块不 import Cortico。

---

## 12. 失败矩阵

| 输入/事件 | 结果 | 连接 |
|---|---|---|
| 首帧不是 hello | `error bad_message` | close 4402 |
| hello.v ≠ 1 | `error protocol_version` | close 4400 |
| token 错 | `error auth` | close 4401 |
| 10 s 内无 hello | `error hello_timeout` | close 4408 |
| 入站帧 > 4096 B | `error bad_message` | close 1009 |
| 入站非法 UTF-8/JSON | `error bad_message` | 保持（ready 时） |
| 未知字段 | `error bad_message` | 保持（ready 时） |
| message 无 id | `error bad_message` | 保持 |
| message 重复 id | 原 ack | 保持 |
| pushEvent 抛错 | `ack ok:false push_failed` | 保持 |
| confirm 无 pending | `ack ok:false request no longer pending` | 保持 |
| 审批超时 | `decision:deny, reason:timeout` | 保持 |
| audio_start 无 ASR | `ack ok:false asr_unavailable` | 保持 |
| audio_start 录音已开 | `ack ok:false recording_already_open` | 保持 |
| audio_start 扬声器忙 | `ack ok:false speaker_busy` | 保持 |
| 窗口外二进制 | `error audio_not_started` | 保持，丢帧 |
| 空/奇数二进制 | `error bad_audio` | 保持，窗口不关 |
| 录音超时/超预算 | `error bad_audio` | 保持，窗口丢弃 |
| ASR 失败 | `error asr_failed` | 保持 |
| TTS 未配置 | 工具抛错 / `ack ok:false tts_unavailable` | 保持 |
| TTS 超预算 | `{ok:false,error:'tts_too_long'}` | 保持 |
| 心跳漏 2 次 | `error heartbeat_timeout` | close 4409 |
| 连接数满 | `error busy` | close 1013 |
| 同 deviceId 重连 | 旧连接 `replaced` | 旧 close 4000 |

---

## 13. 设计取舍（被拒绝的方案）

**为什么不做成 Tauri 托盘程序的一部分？**
旧 Host 把 WS 和状态机放在隐藏 WebView 里；托盘动作、租约过期、上报都依赖前端存活。World 是 Node 进程内的一等公民，没有窗口依赖；托盘可以以后单独做一个原生壳，调 World 的 HTTP/WS，而不是反过来。

**为什么不沿用 t3 的 64 KB 帧和 ASCII-only？**
需求明确 4096 B 和设备有 `efontCN_16`。ASCII-only 会强迫设备侧做中文渲染或 transliteration，违背“桥不截断不替换”。4096 B 是卡在“一条中文短句 + JSON 外壳”的安全值；超过就拆帧。

**为什么不用 URL 让 Hub 指定设备地址？**
本 World 只监听，不主动连设备；设备地址由设备自己连入。没有“让远端指定任意 URL”的入口，减少 SSRF/任意连接面。

**为什么 token 放在配置而不是 `ctx.secret`？**
需求写的是 `worlds.cardputer (port 7789 / token)`。它仍是共享 token，不是设备级身份；放配置方便设备配对。ASR/TTS 的密钥走 `ctx.secret(name)`，不写配置，因为那是上游服务凭据，泄露后果更重。

**为什么审批不做成“主设备专属”？**
最初想过 `role: primary/observer`，但需求只给了一台 ADV，且多设备平权更简单。审批权限制应通过显式 `role` 字段加，不要在 hub 里隐式猜；当前谁先按谁生效。

**为什么 `delta` 不缓存/重放？**
模型输出是流，不是命令。重放半句话会让设备显示重复或断裂；Core 的 `outputTap` 是“当前批”的旁路，不是可恢复日志。要完整正文，读 Core 的 transcript/事件库，不靠设备缓存。

**为什么 ASR/TTS 只支持 OpenAI 兼容接口？**
选型自由，但帧格式固定。OpenAI 兼容是最低共同面；vtuber/asr 扩展可以通过适配器接进来，不需要核心知道它们的内部协议。

**为什么不用 `fs.writeFile` 直接写 approvals？**
崩溃可能留下半个 JSON。`ApprovalStore.save` 用 tmp + rename，读者要么看到旧文件，要么看到完整新文件。

**为什么 `eventLogPath` 只记事实，不记正文？**
审计需要“谁在什么时候做了什么”，不需要把用户消息和审批提示词复制到另一个文件。正文已经在 Core 事件库里；重复落盘会扩大泄露面。

---

## 14. 已知边界 / 未做

- **无 TLS**：WS 明文，信任局域网 + token。要抵抗恶意局域网，需要 wss 或每设备密钥。
- **共享 token**：不是设备级身份；同一 token 可以冒充任何 `deviceId`。设备级身份是下一期。
- **幂等不跨重启**：进程重启后旧 id 可能重复投递一次。
- **无设备角色**：所有 ready 设备都能发消息和审批；需要只读观察者时加 `role`。
- **delta 不补发**：设备在流中途连上只能收下一批。
- **音频不转码**：只收 PCM16/16 kHz/mono 或同格式 WAV；MP3/OGG 明确失败。
- **TTS 长文本串行合成**：按句切段逐段请求；极长文本会慢，但没有截断。
- **无重试**：ASR/TTS 失败直接报给设备/模型；重试策略留给上层，避免重复副作用。
- **`notice` 无 ack**：通知是尽力而为；需要确认用 `cp_confirm`。
- **`confirm` 的 key 由模型给**：模型写错 key 会导致“本会话/永久”记忆错位；工具描述要求写成 `动作:对象`。

---

## 15. Q&A 索引

**Q：设备发来一条消息，Core 里到底长什么样？**
A：`world.pushUserMessage` 构造 `{type:'user_message', ts, source:'cardputer', text, senderKey, meta}`，`trigger` 默认 `interrupt`。见 §9.2。

**Q：为什么我的设备收不到 delta？**
A：Core 每批现取 `outputTap()`；如果设备还没 ready，`outputTap` 返回 undefined。设备连上后从下一批开始收，不补发。见 §9.3 / W2。

**Q：重复发同一个 id 会怎样？**
A：返回缓存 ack，`pushEvent` 不再执行；失败 ack 也缓存。24 h 后或进程重启后失效。见 §6。

**Q：审批超时为什么是拒绝？**
A：A1/A2：没设备或没回答都不能当成同意。`cp_confirm` 返回 `decision:'deny', reason:'timeout'`。见 §7。

**Q：设备按 3 和按 4 有什么区别？**
A：3 只存在进程内存，World 重启失效；4 写 `dataDir/cardputer-approvals.json`，重启后仍允许。见 §7.2。

**Q：为什么录音时不能放音？**
A：ES8311 麦克风/扬声器互斥；桥在 `beginRecording` 和 `speak` 两端拒绝并发，避免回采。见 §8.3 / U1。

**Q：单帧 4096 B 包括 JSON 外壳吗？**
A：包括。`buildTextFrames` 用 `maxBytes - JSON 外壳` 做正文预算，并带 part/total 重试。见 §4.7 / I1。

**Q：中文会被截断吗？**
A：不会。`splitUtf8` 按码点切；代理对/emoji 不会被劈开；拼接后与原文逐码点相等。见 I1。

**Q：能接 MicroDuck 吗？**
A：能。`deviceKind:'microduck'` → `senderKey:'microduck'`；`caps` 可不声明 audio。运动仍由现有 MicroDuck World 管。见 §11。

**Q：为什么 World 里没有 WebUI 面板？**
A：核心只保留 `webUi().config/lamps/badges/promptDocs`；配置页由框架渲染。自定义面板是外围，不属于核心。见 §9.6。

**Q：改端口/token 要重启吗？**
A：要。bind/port/token/maxFrameBytes 在 `start` 时快照；其余超时热改。见 §10 / W5。

**Q：为什么没有“主设备”概念？**
A：需求是一台 ADV；多设备平权最简单。需要限制审批权时加显式 `role`，不要隐式猜。见 §13。

**Q：事件日志会不会泄露消息正文？**
A：不会。`fact` 只记 deviceId、字符数、字节数、cursor、审批 decision 等事实，不记正文。见 §13。

**Q：Core 重启后设备要做什么？**
A：重新连、重新 hello；旧 id 幂等缓存已清空，重复旧 id 可能再投递一次；审批的 `session` 记忆也清空，`always` 仍在。见 §14。

**Q：设备断线时正在等的审批怎么办？**
A：从 pending 目标中移除；所有目标都断开才按 `device_offline` 拒绝；其它设备仍可回答。见 §7.3。

**Q：为什么 `phase.running` 最多 16 个？**
A：展示上限，防止极端帧过大；不是协议截断。见 §4.7。

**Q：为什么 `delta` 用 `t` 而 `ack` 用 `type`？**
A：方向约定：上行永远 `type`；下行控制 `type`，下行流式 `t`。固件按方向切字段即可。见 §4.1。

**Q：能不能把 World 挂在别的 Persona 上？**
A：可以。World 只依赖 `WorldHost` 的 `pushEvent`/`log`，以及 Core 对 `outputTap`/`onRunPhase`/`tools` 的调用；不依赖具体 Persona。

**Q：为什么 `cp_notify` 没设备不抛错？**
A：通知不是事务；模型需要知道“送了几台”，而不是把整个轮次失败。`sent:0` 是事实。见 §9.5。

**Q：为什么 `cp_confirm` 没设备要返回 deny 而不是抛错？**
A：拒绝是有效结果，模型可以据此停止危险动作；抛错会让模型重试或绕过。见 §9.5 / A1。

---

## 16. 修改核心时的检查单

1. 任何新的出站文本路径是否只走 `buildTextFrames`？（I1）
2. 任何新的入站字段是否先过 `parseFrame` + 对应 validate？（I2）
3. 新的关闭路径是否调用 `close()`，从而 unregister + 唤醒审批？（S3）
4. 新的异步副作用是否串在 `session.chain` 或明确不依赖顺序？（S2）
5. 新的审批分支是否遵守 A1-A4？
6. 新的音频动作是否检查 `speakerBusy` / `recording`？（U1）
7. 新的设备能力是否加进 `CAPS` 和 hello 校验？
8. 新的配置项是否同时更新 `DEFAULTS`、`CONFIG_GROUP`、`preflight`、`definition.describe`？
9. 新的工具是否在 `definition.describe.tools` 里有对应项？
10. 是否把正文/token/审批提示词写进了 fact 日志？（不允许）

---

## 17. 需求 → 代码映射

| 需求 | 落点 |
|---|---|
| `ADV → ws://<本机IP>:7789 → World` | `config.DEFAULTS.bind/port`；`world.start` 的 `WebSocketServer` |
| 设备消息 → `pushEvent({type:'user_message', senderKey:'cardputer'}, trigger:'interrupt')` | `hub.handleUserMessage` → `world.pushUserMessage` |
| 模型流 → `outputTap() → {t:'delta'}` | `world.outputTap` → `hub.streamDelta` → `session.sendDelta` |
| `onRunPhase → {t:'phase'}` | `world.onRunPhase` → `hub.streamPhase` → `session.sendPhase` |
| hello 首帧 10 s 内 | `protocol.DEFAULT_HELLO_TIMEOUT_MS`；`session` 的 hello timer |
| 版本不匹配先 error 再 close 4400 | `protocol.validateHello` + `session.handleHello` |
| id 幂等 24 h | `protocol.DEFAULT_IDEMPOTENCY_TTL_MS`；`hub.acks` |
| 心跳 30 s × 2 失联断 | `protocol.DEFAULT_HEARTBEAT_*`；`session.startHeartbeat` |
| 单帧 ≤ 4096 B | `protocol.MAX_FRAME_BYTES`；`parseFrame` / `session.send` / `handleBinary` |
| 文本帧 UTF-8 全集，不截断/替换 | `protocol.splitUtf8` + `buildTextFrames` |
| 按住说话 → PCM16/16 kHz/mono 上行 | `session.beginRecording` / `appendRecording`；`asr.AsrAdapter` |
| TTS 同格式下行到扬声器 | `tts.TtsAdapter` → `hub.speak` → `session.sendAudio` |
| ES8311 麦克风/扬声器互斥 | `session.beginRecording` 查 `speakerBusy`；`hub.speak` 查 `recording` |
| ASR/TTS 选型自由，帧格式固定 | `asr.js` / `tts.js` 的 OpenAI 兼容适配器；`audio.js` 只认 PCM/WAV |
| `cp_notify` | `world.tools()` → `hub.notify` |
| `cp_confirm` 1/2/3/4 | `world.tools()` → `hub.requestConfirm`；`approvals` |
| `worlds.cardputer`（port 7789 / token） | `config.DEFAULTS` + `CONFIG_GROUP` |
| WebUI configOptions 设置页 | `definition.configOptions('cardputer.bind')` + `world.webUi().config` |
| MicroDuck 侧 | `protocol.senderKeyFor`；`caps`；`CORE §11` |

