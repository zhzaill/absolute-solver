# 已安装 World 的真实回环验收

- 用途与入口：`world-package-smoke.mjs` 由 `check-core-package.mjs` 复制到仓库外的独立 npm 项目根目录执行；主入口为仓库根目录 `npm run test:pack`。它只使用包名导入已安装 World 和 ws，不从仓库源码导入机制或直接调用 hub.attach。
- 前置条件：Node.js 22+；同级 `node_modules` 中真实安装 `cortico-world-absolute-solver`、`absolute-solver-core`、`ws`。测试目录为可写临时目录，可在 loopback 上监听随机端口；不需要模型、ASR/TTS、真实硬件或真实 Coo 进程。
- 输入与影响：加载 World 默认 definition；组合 defaults 与 `profile: cardputer`、loopback、port 0、测试专用 token、关闭目录探测/事件文件的配置，依次 preflight/create/start。测试宿主收集 pushEvent、日志；模拟设备自报 simulated。
- 检查内容：公开导出文件及 core/ws 都来自当前安装目录；World 元数据声明 api 6/kind world；hello 保留 Cardputer welcome 与缺省 kind/caps；message 通过 pushEvent 并对重复 ID 去重；delta/phase/round_end 通过 outputTap/onRunPhase；机器人工具只返回 accepted + 原生 taskId，started/completed 只经 `absolute-solver.robot-event` 到达，且无任务查询工具；通知经 notice_ack 得到 sent/acked/timedOut 实数；token 不出现在事实/UI/输出帧/日志；stop 关闭 hub 和监听且重复 stop 安全。
- 输出与失败：JSON 逐步证据写 stdout，明确 `simulated:true`、`physical:false`、`physicalAcceptance:not_run`、`registryAvailability:not_checked`。任一断言、帧等待超时或连接错误都会以非零退出码结束，finally 调用 World.stop 并终止客户端 socket。
- 安全调用：优先执行 `npm run test:pack`；不要直接在仓库根目录运行本文件，避免把 workspace 链接误当独立分发证据。主脚本负责拷贝、离线安装和清理。
- 限制：只验证符合 World API 的测试宿主与真实本机传输，不声称真实 Coo 安装 UI、公开 registry 可用、真机显示/播放或物理动作成功；不执行任何外部副作用或真实机器人动作。
