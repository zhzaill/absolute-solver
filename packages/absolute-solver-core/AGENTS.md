# absolute-solver-core 交接说明

覆盖工具：`src/hub.js`、`src/session.js`、`src/protocol.js`、`src/devices.js`、`src/audio.js`、`src/settings.js`、`src/index.js`、`src/trajectory.js`，以及 `bin/demo.mjs`、`bin/doctor.mjs`、`bin/verify-trace.mjs`、`harness/`、`test/`。这些文件组成独立多文件工具包，本说明为统一交接入口。

## 用途与边界

面向消费者的协议、会话、设备描述符、有界语义事件队列和回执机制。Node.js 22+，ESM，仅用内置模块。不能导入 Cortico、world、具体硬件、其他 workspace 的源码；新增外部运行时依赖必须先重新评估便携标准。公开 API 见 README.md、package.json exports。

`DeviceHub` 不监听网络、不读取环境、不调用在线服务。传输由 `attach(socket)` 注入，大脑通过 `pushUserMessage` 注入，音频客户端显式注入。缺省消息处理器抛错，音频客户端禁用。通用动作审批链已删除；跨 Host ASR/TTS 访问许可属于 World 服务能力，不在 core 中。

## 输入、输出与影响

输入为 JSON 文本或 PCM 二进制帧，输出为协议帧、事实回调与回执结果。每连接一条串行链。hub/session 持有计时器，调用方结束时必须 `hub.close()`；关闭会唤醒待决回执。不要将 `sent`、在线或模拟成功当作真实回执。

模拟设备必须在 hello 自报 `simulated: true`。`false` 或缺省仅表示没有自报模拟，不是物理设备证明。demo/doctor/conformance 不接外部服务，不作为真机 L2 证据。

## 安全调用与验证

在目录内运行 `npm test`、`npm run demo`、`npm run doctor`；均无须 npm install。独立安装使用 `npm pack` 的结果；验收应在仓库外安装包，再运行 demo/doctor，防止遗漏包内文件或依赖 sibling 目录。

旧 hub/session 动作审批和 `confirm` 帧已删除，不要重新引入 digest/nonce/`requestConfirm`。机器人驱动端的租约、限位与停止约束由原生端负责，适配器只转发意图和事件，不迁入模型参数。

core 是 World 内部引擎；Coo 安装/启用单位为 `cortico-world-absolute-solver`。Cardputer 是该 World 的 profile，旧包通过公开依赖和兼容导出复用运行层与 core。变更通用默认值时保留 profile 显式方言：welcome.server、缺省 deviceKind、旧 caps；不要往 core 重新塞消费者品牌或 UI。

## 已知限制

ack 及通知等待缓存为进程内存，重启失效；尚未接入持久化游标补投或目录发现。首版活动对话绑定原始连接，其他连接收到 conversation_busy；仅真实运行 idle 阶段释放。该保护不等于完整 active/broadcast 并发策略。硬件显示、播放和动作结果仍需真实消费者验证。

不同通知必须使用独立的 notice ID；通知等待尚未合并。设备 `action_result`、`awaitActionResult`、动作结果缓存与超时配置已删除，机器人结果只经 World 的原生语义事件回流。单帧预算在 DeviceHub 构造时要求为 256..4096 的整数；可热改的超时配置保留调用方 getter。

`src/devices.js` 只导出 `normalizeDeviceDescriptor` 和 `BoundedSemanticEventQueue`，不扩展 wire-v1，不拥有任务执行器、状态或取消。队列默认容量 64（1–256）、间隔 100 ms（100–1000），满时 drop oldest；`offer()` 同步返回；同一时刻一个 `deliver` 在途；`close()` 丢弃未交付项且不补投。World 注册和加载适配器；适配器契约是 `start/describe/dispatch/subscribe/close`。

`src/trajectory.js` 和 `bin/verify-trace.mjs` 是本地候选的确定性录制反馈验证器。
输入源时间/序号/会话、facts 与声明式条件；输出阶段帧区间、失败帧或 unknown。
不加载适配器、执行动作、发许可或改写工具受理结果。硬件字段映射留在仓库 tools；
文件哈希形成的 session 只能表示同一输入文件，不得声称验证了真实 boot/session。
