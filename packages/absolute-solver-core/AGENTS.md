# absolute-solver-core 交接说明

覆盖工具：`src/hub.js`、`src/session.js`、`src/protocol.js`、`src/approvals.js`、`src/action.js`、`src/audio.js`、`src/settings.js`、`src/index.js`，以及 `bin/demo.mjs`、`bin/doctor.mjs`、`harness/`、`test/`。这些文件组成独立多文件工具包，本说明为统一交接入口。

## 用途与边界

面向消费者的协议、会话、动作审批和回执机制。Node.js 22+，ESM，仅用内置模块。不能导入 Cortico、world、具体硬件、其他 workspace 的源码；新增外部运行时依赖必须先重新评估便携标准。公开 API 见 README.md、package.json exports。

`DeviceHub` 不监听网络、不读取环境、不调用在线服务。传输由 `attach(socket)` 注入，大脑通过 `pushUserMessage` 注入，音频客户端显式注入。缺省消息处理器抛错，音频客户端禁用。`ApprovalStore()` 默认内存，只有显式文件路径才会产生文件读取和写入；其永久许可保存使用相邻 `.tmp` 后 rename。

## 输入、输出与影响

输入为 JSON 文本或 PCM 二进制帧，输出为协议帧、事实回调、审批与回执结果。每连接一条串行链。hub/session 持有计时器，调用方结束时必须 `hub.close()`；关闭会唤醒待决审批及回执。不要将 `sent`、在线或模拟成功当作真实回执。

模拟设备必须在 hello 自报 `simulated: true`。`false` 或缺省仅表示没有自报模拟，不是物理设备证明。demo/doctor/conformance 不接外部服务，不作为真机 L2 证据。

## 安全调用与验证

在目录内运行 `npm test`、`npm run demo`、`npm run doctor`；均无须 npm install。独立安装使用 `npm pack` 的结果；验收应在仓库外安装包，再运行 demo/doctor，防止遗漏包内文件或依赖 sibling 目录。

执行动作必须先 `consumeApproval`，使用 `requestConfirm` 返回的原 digest、nonce、expiresAt 和动作。只读记忆仍需服务端签发的全新 nonce；不要只凭 ApprovalStore.lookup 放行动作。不要放松未知风险 fail-closed，或用调用方有效期替换服务端有效期。

core 是 World 内部引擎；Coo 安装/启用单位为 `cortico-world-absolute-solver`。Cardputer 是该 World 的 profile，旧包通过公开依赖和兼容导出复用运行层与 core。变更通用默认值时保留 profile 显式方言：welcome.server、缺省 deviceKind、旧 caps；不要往 core 重新塞消费者品牌或 UI。

## 已知限制

ack、待决审批、nonce、动作回执及主机适配请求缓存为进程内存，重启失效；尚未接入持久化游标补投或目录发现。首版活动对话绑定原始连接，其他连接收到 conversation_busy；仅真实运行 idle 阶段释放。该保护不等于完整 active/broadcast 并发策略。硬件显示、播放和动作回读仍需真实消费者验证。

不同通知/动作必须使用独立的 notice ID / correlation ID；同一会话同一 action correlation ID 的等待合并，通知等待尚未合并。单帧预算在 DeviceHub 构造时要求为 256..4096 的整数；可热改的超时配置保留调用方 getter。

`src/devices.js` 是主机设备适配契约，不扩展 wire-v1。World 注册和加载适配器，DeviceRequestBroker 固定请求身份/模式/参数、合并请求并关联原始任务。physical 必须消费 hub 签发的精确动作许可；设备租约与现场前置仍由适配器负责。缺回执保留 unknown，不自动重执行；替换适配器不能结算旧任务。

`src/trajectory.js` 和 `bin/verify-trace.mjs` 是本地候选的确定性录制反馈验证器。
输入源时间/序号/会话、facts 与声明式条件；输出阶段帧区间、失败帧或 unknown。
不加载适配器、执行动作、发许可或改写 broker 回执。硬件字段映射留在仓库 tools；
文件哈希形成的 session 只能表示同一输入文件，不得声称验证了真实 boot/session。
