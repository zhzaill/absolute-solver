# Absolute Solver World 交接说明

2026-12-01 本地候选：World 0.4.2 依赖 core ^0.1.1，尚未发布/加载现场。本文也覆盖新增 `adapters.js` / `adapter-tools.js` 和主机 profile 注册 API。`registerAdapter()` 或 cfg.adapterModules 的可信本地模块工厂负责显式接入；主机扩展字段不进入 wire-v1。Microduck 的实现只从鸭包 `/adapter` 公共出口导入。`solver_devices.hostAdapters` / `solver_device_query/invoke/status/cancel/confirm` 统一走 core broker；终态仅在调用/查询观察到原任务 confirmed terminal 时单次 pushEvent（不是新建自动轮询）。注册失败和 stop 的在途初始化会清理；清理失败的适配器保留到下次 stop 重试。审计日志只留请求元数据，不写 args 或原始证据正文。

覆盖工具：本包 `src/definition.js`、`world.js`、`runtime.js`、`config.js`、`runtime-config.js`、`profiles/`、`asr.js`、`tts.js`、`endpoint.js` 及 `test/`；多文件包以本说明为统一入口。

## 用途与边界

Coo 安装/启用的产品单位。`definition` 提供 defaults/preflight/create，`AbsoluteSolverWorld` 持有共享 `DeviceWorldRuntime` 的 hub、WebSocket、宿主事件、输出旁路、运行阶段、工具与事实日志；原服务目录、访问许可、串门和网页链接仍是该 World 的能力。公共协议/会话/审批/回执机制只从 `absolute-solver-core` 导入，不复制，也不反向依赖 Cardputer 兼容包。

`profiles/cardputer` 保留旧欢迎名、缺省 deviceKind/caps 和 sender key；默认 web profile 要求设备显式声明 deviceKind，省略 caps 时仅具备 text。profile 不授予权限，不替代 robotd/KISS 安全层；此轮未迁入外部投影 HTTP 服务或实现机器人驱动。

## 前置条件与入口

Node 22+、ESM，运行时依赖 core 与 ws。仓库根目录 `npm ci --ignore-scripts` 通过 npm workspaces 链接本地版本。默认导出为 Coo API 6 WorldDefinition；`create({cfg,secret,dataDir})` 后调用 `start({pushEvent,log})`，结束必须 `await stop()`。兼容包通过公开 runtime/profile/服务适配子路径复用。

## 输入、输出与影响

World 启动监听 cfg.bind/port；非回环监听必须配置 token。cfg.profile 选择 hello 方言。设备消息通过宿主 pushEvent 入队，模型 delta/phase 回到发起设备；通知、审批与播放工具返回真实回执，不把 sent 当显示或播放完成。审批执行前必须 consumeApproval，不能跳过 digest、服务端有效期和 nonce。

cfg.eventLogPath 控制事实 JSONL，路径相对 dataDir；审批文件也位于 dataDir。测试使用临时目录，避免污染仓库。可选 ASR/TTS、目录、跨 Host 访问和投影请求会访问显式配置的端点；不要写密钥到日志、状态或工具结果。directoryUrl 空值禁用目录预读，不阻止独立 World 启动。

停机先关闭设备 hub/监听，再恢复本 World 为串门保存的本机桌宠与 audio-play 设置。远端设置只完成一部分时也必须尝试恢复；恢复失败保留 saved 值与 lastError，不能报告已恢复，重复 stop 可以重试。恢复依赖本机 Cortico 控制接口可达。

## 安全调用与验证

- 根目录 `npm test`：引擎、World、Cardputer 壳的回归。
- `npm run test:pack`：core 打包验收及 World 仓库外组合归档安装，按 Coo definition/create/start 与真实本机 WebSocket 验证 hello/message/delta/confirm/receipt/stop。
- 无须在线 ASR/TTS/LLM 或真实设备；证据必须标注 simulated/physicalAcceptance:not_run。

## 发布与限制

manifest 使用版本范围，仓库链接由 workspaces 完成。推荐先独立公开 core，再发布 World；本轮没有执行发布。打包验收显式供应 core/ws 的归档，只证明组合产物可安装；不证明 registry 已有新版本或真实 Coo UI 安装。Cardputer 壳保留旧配置/工具名，不能与同端口的新 World 同时启用。

origin 路由由 core 的单活动连接锁保护，其他连接明确 busy；真实 idle 释放，工具轮结束不释放，stop/close 清理。不是完整并发或持久化 turn 路由，也未增加持久化游标补投、完整 active/broadcast 或真实硬件验收。目录与网页投影服务仍由外部工具运行。配置动态模块只允许可信操作者指定的本机文件/已安装包，不接受设备远端指定模块。
