# Node 基座 CI 交接

覆盖 `ci.yml` 和根目录 `package.json` 的 `test`、`doctor`、`demo`、`test:pack` 入口；打包检查实现与交接见 `tools/check-core-package.mjs` 及其 `.agent.md`。

- 用途：在 Windows/Linux、Node 22/24 上运行 core、World 和 Cardputer 兼容壳测试、假设备闭环，以及 core 与 World 打包后的仓库外安装检查；Rust Hub 为 legacy，不在主线 CI 中构建。
- 前置条件：Node 22+ 与随附 npm；先在根目录运行 `npm ci --ignore-scripts`，按已提交的唯一根锁文件统一安装 `packages/*` 的依赖并链接 World 与内部 core；锁文件与依赖声明不一致时安装应失败。首次安装需访问 npm registry，已有缓存可离线；测试允许绑定本机回环临时端口，不需要真实凭据、硬件或在线模型服务。
- 本地调用：仓库根目录运行 `npm ci --ignore-scripts`，然后运行 `npm test`、`npm run doctor`、`npm run demo`、`npm run test:pack`。
- 输入输出：测试和自检结果写 stdout/stderr；失败使用非零退出码。假设备证据均标记 `simulated:true` / `physical:false`，不证明真实设备通过。
- 验证：在没有 node_modules 的干净副本中安装并运行上述命令；core 归档检查公开导出、包内测试、demo 和 doctor。World 检查把 core、锁定版本 ws 和 World 组合归档安装至另一个空项目与空 npm 缓存，经 definition/create/start 和真实回环 WebSocket 验证 hello/message/delta/confirm/receipt/stop。检查 workflow 的平台和 Node 矩阵；远端 CI 状态须在实际运行后确认。
- 限制：World 设备 WebSocket 依赖自身声明的 ws；外部网页投影工具的依赖仍在 `tools/package.json`，不属于 `packages/*` workspaces。组合归档检查不证明 registry 已发布或真实 Coo UI 已安装。本 CI 不访问真实硬件、不验证线上服务、不生成 legacy Rust schema。
