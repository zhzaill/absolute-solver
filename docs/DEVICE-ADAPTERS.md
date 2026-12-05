# 主机设备适配契约 · 2026-12-01 本地候选

World 持有适配器注册表和 Coo 接线；core 统一请求幂等、审批消费与回执关联。
设备驱动仍由设备仓库维护。候选版本 core 0.1.1、World 0.4.2、Cardputer 壳
0.1.1、鸭包 0.1.1 尚未发布或加载现场。World/core 依赖下界为 ^0.1.1，不能
让缺少 `/devices` 的旧 core 被当作有效依赖。

## 接入入口

主机可 `await world.registerAdapter(adapter)`，或在 worlds.absolute-solver 内部设置：

```json
{
  "profile": "web",
  "adapterModules": [{
    "module": "cortico-world-microduck/adapter",
    "exportName": "createMicroduckAdapter",
    "options": {
      "deviceId": "microduck-01",
      "config": { "shadowMode": true }
    }
  }]
}
```

这个示例只运行本地模拟。鸭包由鸭仓维护，另行安装，不成为 Solver 对 sibling
checkout 的依赖。模块只能由可信操作者配置为本机绝对路径或已安装包；设备消息
不能指定模块。真实 KISS 设置须先验身份和认证，再显式设置 consoleUrl 及
kissShadowTasks，且先禁用同设备独立 Microduck World。

## 稳定契约

- 描述：deviceId/deviceType/adapterVersion/simulated/capabilities/freshness/evidence；
  能力含 id/supported/available/reason/modes，可选 `skillContract` 声明固定参数、前置、时限、
  停止和完成证据。支持、后端可用、批准、物理前置和确认各自表达。profile 只描述方言、
  默认值和界面，不授予动作权限。
- 生命周期：World register 先判重，再 start 和注册；stop 等待在途注册回滚，
  逐个清理。清理失败保留实例供重复 stop 重试。适配器 start 应幂等。
- 请求：deviceId/capability/requestId/correlationId/mode/args，模式 read/shadow/physical。
  Broker 生成关联号并固定适配器对象；同设备同 requestId 重试不重做，不允许改参数或模式。
- 回执：三种 ID 必须原样匹配，保留原 taskId/state/terminal/confirmed/physical/simulated/
  evidence/reason。旧连接、错任务、缺回执或超时不能结算成功；原始原因留在结果中。
- 观察与目标：`solver_device_observe` 只允许通过声明为 read 的能力，并保留不可变
  `observation/v1`（观察 ID、设备/请求/correlation、适配器会话、时间、源序号、新鲜度、
  模拟标记与 `facts`）。重复 requestId 返回同一时间戳和观察，不刷新缓存。`solver_device_evaluate`
  只接受受限 `facts.*` 路径与标量比较条件；跨设备/会话、过期、未确认或缺会话/新鲜度的
  依据返回 unknown。目标结果为 achieved/not_achieved/unknown，绑定观察证据，不改变执行
  的 ok/terminal/confirmed。观察与请求缓存均为进程内，重启失效。
- `deviceRequestAction()` 生成精确审批动作；physical 在副作用之前消费原 nonce。
  后端仍须校验租约和现场前置。Microduck 首版只开放 read/shadow，物理、维护、
  演出和 TTS 均关闭。shadow 动作回执必为 simulated:true，真实遥测来源可单独保留。
- wire-v1 的严格字段与能力枚举不变；遥测、运动、physical 和 SHA-256 不塞进旧
  hello/playback_ack。未来协议扩展必须明确版本协商。

## World 工具与路由

`solver_devices.hostAdapters` / `solver_device_query` 查询描述；
`solver_device_observe/evaluate` 记录只读事实并按显式条件评估目标；
`solver_device_invoke/status/cancel` 调用并追踪原任务；`solver_device_confirm` 只申请
确定 physical 请求的一次性许可，不执行。取消受理不代表停稳。

调用或查询实际观察到原任务 confirmed terminal 后，World 才单次投递
absolute-solver.device-result，带有效时间戳。未新增后台事件轮询，不承诺持久补投。
审计文件仅记请求元数据，不写完整 args/证据正文。

Core 暂时只允许一个活动设备对话，其他连接明确 busy。Coo 真正 idle 才释放，
工具轮 onRoundEnd 不释放，close/stop 兜底；不是完整并发或持久 turn 路由。
公开 profiles.registerProfile/listProfiles/resolveProfile 允许主机注册方言，web 直接
支持新 deviceKind，省略 caps 仍只有 text。

请求去重与鸭包 owner guard 均为进程内机制。跨进程、重启持久幂等、完整并发、
全自动事件消费均未实现。部署必须确认同设备只有一个发布/执行 owner。

## 验证与恢复边界

`npm test` 分别覆盖 core、World、Cardputer 壳；鸭包在自己的目录执行 npm test。
`npm run test:pack -- --microduck=../microduck-rl-official/tools/coo-world-microduck`
显式打包并离线安装 core/World/壳/鸭包/ws，验证公开出口和原任务终态关联。
`--adapters-only` 用于前面已通过后定向复验组合，不代替完整 core/旧链检查。

模拟兼容通过、现场 Coo/播声/KISS 恢复、真机动作开放分别签收。不能把归档可安装
当作 registry 已发布、真实 Coo 已安装、板端身份已确认或物理动作已通过。
