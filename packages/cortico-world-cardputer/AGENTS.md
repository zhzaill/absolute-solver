# Cardputer 兼容 World 交接

覆盖本目录 `src/*.js` 的兼容 World、配置和协议/服务适配器兼容导出。Node.js 22+，依赖 `absolute-solver-core` 与 `cortico-world-absolute-solver` 的公开包接口。设备传输与 Coo 接线只在 Absolute Solver World 实现，通用协议/会话/描述符/队列/回执只在 core 实现；通用动作审批链已删除。

## 入口与影响

`src/index.js` / `src/definition.js` 暂留旧 Cortico World 入口；`src/world.js` 仅继承新 World 的 `DeviceWorldRuntime` 并注入旧 namespace、cp_* 工具名、配置和说明文档。Cardputer 固件方言的唯一来源是新 World 的 `profiles/cardputer`；`src/hub.js`、`src/protocol.js` 都引用同一 profile，保留旧欢迎名、hello 缺省值与 senderKey。`asr.js`、`tts.js`、`endpoint.js` 仅重导出新 World 的服务适配器，其余机制兼容文件从 core 重导出。

`worlds.cardputer.*` 配置决定监听地址、端口、token、可选服务端点和落盘日志。绑定非回环地址必须配置 token；不要在日志中记录 token。直接实例化 `CardputerHub` 不会打开端口，调用方需要提供兼容 socket，并负责结束时 close。

## 调用与验证

仓库根目录执行 `npm install --ignore-scripts`，通过 workspaces 统一链接 core 和产品 World；ws 由产品 World 依赖。根目录 `npm test` 包含兼容测试；局部可执行 `node --test packages/cortico-world-cardputer/test/*.test.mjs`。基础契约验收也可在 core 目录执行 `npm test` / `npm run demo` / `npm run doctor`。兼容默认值应验证 welcome.server=cortico-world-cardputer，省略 deviceKind 时 cardputer，省略 caps 时 text/display；`cp_confirm` 与动作审批已删除，不得复活。真实硬件检查仍按 docs/ARCHITECTURE.md 的 Cardputer 10/10 清单进行，模拟结果不能替代真机。

## 限制

旧包暂留以兼容既有安装，新的产品安装入口是 `cortico-world-absolute-solver`，选择 cardputer profile 即可。不要同时启用两个监听同一端口的 World。新 World/runtime 绝不能反向导入本包；不要在兼容层复制机制、服务客户端或 Coo 接线。MicroDuck/robotd 等独立机器人 World 的安全层不由这个兼容 profile 提供。
