# Absolute Solver World 交接说明

Cortico 的控制是工具（MCP / World tools）加 LLM 决策。World 只做接线，不另建规划器、工作流或 Agent 程序执行框架。设备 `action_result`、core 动作结果等待/缓存/超时配置与 profile 的 `confirm` 能力入口已删除；动作结果只经原生语义事件回流。

2026-12-06 三条时间线清理后的本地候选：机器人原生 50 Hz 不属于 Solver；适配器只
`dispatch` 意图并把语义跃迁写入有界队列；LLM 工具只有 `robot_play_motion` /
`robot_stop`，只返回 accepted + 原生 taskId，结果只从 `absolute-solver.robot-event`
获知。`DeviceTaskRunner`、任务查询/取消工具、参数化 `move_head`、通用动作审批和
新语音框架均已删除。内置 sim 完全离线；KISS 通过 `/api/performance` 受理 start/cancel，
私有事件出口以 ≥100 ms 间隔读取原任务状态，启动需显式 `kissPhysical`、secret token、
现场 profile 与 capability deployment 三元组。`registerAdapter()/adapterModules` 接受
`start/describe/dispatch/subscribe/close` 契约；旧 invoke/execute 适配器需外部迁移。
注册失败与 stop 的在途初始化会清理，清理失败保留供重试。callId 接收缓存固定上限
128 条、完成后保留 60 秒，不是任务表。审计日志只留任务元数据，不写 args 或原始证据正文。

覆盖工具：本包 `src/definition.js`、`world.js`、`runtime.js`、`config.js`、`runtime-config.js`、
`profiles/`、`asr.js`、`tts.js`、`endpoint.js`、`adapters.js`、`robot-tools.js`、
`adapters/` 及 `test/`；多文件包以本说明为统一入口。

## 用途与边界

Coo 安装/启用的产品单位。`definition` 提供 defaults/preflight/create，
`AbsoluteSolverWorld` 持有共享 `DeviceWorldRuntime` 的 hub、WebSocket、宿主事件、
输出旁路、运行阶段、工具、有界语义队列/播报队列与事实日志；原服务目录、访问许可、
串门和网页链接仍是该 World 的能力。公共协议/会话/描述符/队列机制只从
`absolute-solver-core` 导入，不复制，也不反向依赖 Cardputer 兼容包。

`profiles/cardputer` 保留旧欢迎名、缺省 deviceKind/caps 和 sender key；默认 web profile
要求设备显式声明 deviceKind，省略 caps 时仅具备 text。设备方言 profile 与 KISS
现场执行 profile 是两个配置。限位、租约、手柄接管、急停仍由 KISS/robotd 执行；
World 不生成关节目标，也不保存机器人任务表。

## 前置条件与入口

Node 22+、ESM，运行时依赖 core 与 ws。仓库根目录 `npm ci --ignore-scripts` 通过 npm
workspaces 链接本地版本。默认导出为 Coo API 6 WorldDefinition；
`create({cfg,secret,dataDir})` 后调用 `start({pushEvent,log})`，结束必须 `await stop()`。
兼容包通过公开 runtime/profile/服务适配子路径复用。

## 输入、输出与影响

World 启动监听 cfg.bind/port；非回环监听必须配置 token。cfg.profile 选择 hello 方言。
设备消息通过宿主 pushEvent 入队，模型 delta/phase 回到发起设备；通知与语音工具等待
真实回执，不把 sent 当显示或播放完成。机器人工具只发意图；`accepted` 不代表开始、
到位或完成。事件使用 `{ trigger:'piggyback' }` 投递，不伪装成用户消息。

机器播报走独立的有界 `announcementQueue`（默认容量 8），只经 `hub.notify` 到 origin
设备；Persona 正文只走 `outputTap` 或显式 `solver_speak`。二者不得互相冒充。语义事件
队列默认容量 64（1–256）、间隔 100 ms（100–1000 ms），满时 drop oldest；LLM 慢只导致
丢弃，不反压机器。

cfg.eventLogPath 控制事实 JSONL，路径相对 dataDir。测试使用临时目录，避免污染仓库。
可选 ASR/TTS、目录、跨 Host 访问和投影请求会访问显式配置的端点；不要写密钥到日志、
状态或工具结果。directoryUrl 空值禁用目录预读，不阻止独立 World 启动。

停机先停止适配器订阅并关闭队列，再关闭设备 hub/监听，最后恢复本 World 为串门保存的
本机桌宠与 audio-play 设置。远端设置只完成一部分时也必须尝试恢复；恢复失败保留 saved
值与 lastError，不能报告已恢复，重复 stop 可以重试。关闭不取消原生机器任务。

## 安全调用与验证

- 根目录 `npm test`：引擎、World、Cardputer 壳的回归。
- `npm run test:pack`：core 打包验收及 World 仓库外组合归档安装，按 Coo
  definition/create/start 与真实本机 WebSocket 验证
  hello/message/delta/robot intent/semantic events/receipt/stop。
- `node tools/task-acceptance.mjs --adapter sim --action look-left`：离线验证
  accepted → started/completed、无任务查询工具、慢消费者有界丢弃；
  `physicalAcceptance` 固定 `not_run`。真机现场记录格式见
  `tools/task-acceptance.mjs.agent.md`，不能用模拟替代现场签收。
- 无须在线 ASR/TTS/LLM 或真实设备；证据必须标注 simulated/physicalAcceptance:not_run。

## 发布与限制

manifest 使用版本范围，仓库链接由 workspaces 完成。推荐先独立公开 core，再发布 World；
本轮没有执行发布。打包验收显式供应 core/ws 的归档，只证明组合产物可安装；不证明
registry 已有新版本或真实 Coo UI 安装。Cardputer 壳保留旧配置/工具名，不能与同端口的
新 World 同时启用。

origin 路由由 core 的单活动连接锁保护，其他连接明确 busy；真实 idle 释放，工具轮结束
不释放，stop/close 清理。不是完整并发或持久化 turn 路由，也未增加持久化游标补投、
完整 active/broadcast 或真实硬件验收。目录与网页投影服务仍由外部工具运行。配置动态
模块只允许可信操作者指定的本机文件/已安装包，不接受设备远端指定模块。
