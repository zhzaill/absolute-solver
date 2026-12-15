# 控制边界清理

- 日期：2026-12-07
- 状态：已完成；离线模拟及打包验证通过。
- 用户要求：Cortico 的控制就是 MCP 加 LLM 发挥，删除不合规定的过度设计。

Cortico 通过工具让 LLM 决定动作和组合。现有 World tools 已提供宿主工具入口；Solver 只做意图转发、原生语义事件接线和终端通信，不另建 MCP 服务、规划器、工作流引擎或 Agent 程序执行框架。本次清理不宣称已交付 Agent 自编程序执行能力。

## 删除内容

- core 的 `handleActionResult`、`awaitActionResult`、`pendingActions` 和 `actionResults`，包括动作等待计时器、断连/关闭处理、缓存清理和状态快照字段。
- 设备协议与会话中的 `action_result` 入口。机器人结果统一由 `absolute-solver.robot-event` 传入，不再预留第二条设备执行结果通路。
- core、World、Cardputer 兼容配置中的 `actionResultTimeoutMs`，包括配置界面字段。
- profile 注册中已废止的 `confirm` 能力。
- 两个依赖旧动作结果通路的测试，替换为旧帧不能生成执行事实的验证；现有 profile 测试补充拒绝 `confirm` 的检查。

架构、产品目标、README、运行提示和交接说明已同步。原生 KISS/robotd 的控制、安全和原生回执校验仍属于设备适配契约；离线录制分析不进入控制环。历史记录不作为恢复旧实现的依据。

## 验证

- `npm test`：102/102 通过，0 失败、0 跳过。此前为 103 项；本次移除两项旧通路测试并新增一项拒绝旧帧的测试。
- `npm run test:pack`：通过。仓库外安装的 core 测试、demo、doctor，以及 World、Cardputer 兼容壳、回环 WebSocket 与意图/事件链路通过。
- `npm run doctor`、`npm run demo`：通过。
- sim 验收：accepted 后通过事件收到 started/completed；慢消费者下容量 2、pending 2、dropped 8，8 次调用均受理。
- 当前三个包的 `src` 中，旧动作结果接口、缓存和超时配置搜索命中为 0；`git diff --check` 通过。

所有运行证据均为 `simulated:true`、`physicalAcceptance:not_run`。本轮未连接真机、未部署、未发布。

本地证据：`artifacts/control-cleanup/2026-12-07-acceptance.json`、`artifacts/control-cleanup/2026-12-07-pack.log`。删除前的相关源文件与旧测试备份位于 `artifacts/control-cleanup/2026-12-07-before/`；清理保留了原工作树的其他修改。
