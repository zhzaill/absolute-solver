# 便携基座的第一刀

- 任务 ID：portable-foundation-1
- 需求来源：2026-11-27 用户提出大脑 / 基座 / 消费者三层，先上提协议、会话与审批并提供假设备闭环。
- 目标：同一套协议与机制可脱离 Cortico、具体 world、硬件和在线模型运行，并由 Cardputer 复用。
- 优先级：P1
- 范围：新增 `packages/absolute-solver-core`，Cardputer 接线与兼容导出，根命令与 CI，三层架构文档。
- 不在范围：真机验收、生产部署、固件实现、网页运输重打包、持久化回执与游标补投、完整 active/broadcast 路由注册表、服务目录迁移。
- 前置条件：Node 22+；演示与自检无需安装依赖或服务配置。
- 输出位置：`D:\11\Projects\Absolute Solver\packages\absolute-solver-core\`、根 `package.json`、`.github/workflows/ci.yml` 及架构文档。
- 验收条件：根目录 `npm test` / `npm run doctor` / `npm run demo` 成功；hello → message → delta → confirm → receipt 完成；假设备自报 simulated；独立打包后仍可自检、演示、测试；Cardputer 保留固件默认方言并复用同一实现。
- 风险与回滚：当前工作树已有其他任务修改，不覆盖或清理；新增包可独立审阅，消费者仅保留适配层。审批 nonce 与回执归属的修正由针对性测试约束。
- 状态：accepted（仅本轮独立基座与模拟契约；真机集成仍未验收）。

## 验证记录

- 本机 Node `24.12.0`：`npm test` 36/36，通过的 29 项为独立基座测试，7 项为现有目录 World 测试。
- `npm run demo`：完整五步闭环，`notice_ack` 回执 `sent=1 / acked=1 / timedOut=0`，全部自报 `simulated:true / physical:false`。
- `npm run doctor`：Node 版本、8 个源码模块的便携导入、零运行时依赖、五步契约检查全部通过。
- `npm pack`：生成 35,664 B 的 `absolute-solver-core-0.1.0.tgz`；在隔离目录离线安装，包内 29 项测试、demo、doctor 和 9 个公开导出检查通过。
- 在仓库外再次离线安装同一包，demo/doctor 通过，未依赖 sibling world 或仓库源码。
- Cardputer 兼容检查：仍为 `CardputerHub extends DeviceHub`，旧 `welcome.server`、省略 kind/caps 时的默认值，以及消息 ack 游标保留。
- CI 已改为 Windows/Linux × Node 22/24；远端工作流尚未触发，本机实测版本仅为上述 Node 24。
- 审批修正：服务端签发 nonce 与原有效期才可消费；记住的只读许可也须签发新 nonce；回执缓存按设备关联；公共入口拒绝超出 256..4096 的帧预算。

当前唯一后续集成目标仍是架构 §9 的 Cardputer 真机 10/10；模拟成功不改变该状态。持久化游标补投、发现契约和完整 active 受众策略保留为后续迁移项。

## 2026-11-27 补充：workspace 与打包 CI

- 需求：Cardputer 兼容测试使用裸包导入；干净 checkout 缺少安装步骤时，不能依赖开发机已有的 node_modules 链接。
- 根目录新增 `workspaces: ["packages/*"]` 和从空环境生成的 `package-lock.json`；统一入口为 `npm install --ignore-scripts`。CI 在测试前安装，并在 Windows/Linux × Node 22/24 矩阵追加 `npm run test:pack`。
- `tools/check-core-package.mjs` 将基座归档在仓库外临时项目中离线安装，检查全部公开导出，再运行归档内的测试、demo 和 doctor；临时产物自动清理。
- 本机 Windows / Node `24.12.0`：在不含任何 node_modules 的仓库外源码副本中，安装、workspace 依赖检查、39/39 仓库测试、doctor、demo 与 test:pack 全部成功；安装未改变根锁文件。
- 打包后：9 个公开导出与 DeviceHub 构造检查通过，30/30 基座测试、demo 和 doctor 成功。证据为 `artifacts/workspace-ci-check/verification.log`（本地忽略产物）；不声称远端矩阵已运行。
- 后续：`origin` 目前仍为 hub 全局单值；按 turn 携带需在接入第二个消费者之前完成。真机验收、持久化游标补投、发现契约和完整 active 策略仍待完成。

## 2026-11-27 补充：CI 严格使用锁文件

- 需求：CI 安装不能通过自动改写锁文件掩盖依赖声明与锁文件不一致。
- 将 `.github/workflows/ci.yml` 的安装步骤改为 `npm ci --ignore-scripts`，同步同目录交接说明；此前 workspace 安装补充记录中的 `npm install` 为当时的操作，当前 CI 以 `npm ci` 为准。
- 本机 Windows / Node `24.12.0` / npm `11.6.2`：在仓库根目录依次执行 `npm ci --ignore-scripts`、`npm test`、`npm run test:pack`，随后补跑 `npm run doctor`、`npm run demo`，全部退出码 0。
- 仓库测试 39/39；仓库外归档安装后，9 个公开导出与 DeviceHub 构造检查、30/30 基座测试、demo 和 doctor 均通过。
- 根 `package-lock.json` 验证前后 SHA-256 均为 `831EEC9D0D056AB8BFD56D5331B6CA462F895AD12E668BFA048A4EB87A225E3E`，字节内容未变。
- 本地证据：`D:\11\Projects\Absolute Solver\artifacts\ci-lockfile-check\verification.log`；状态追加 gate 为 PASS 3/3，信封为同目录 `gate.txt`。
- 边界：仅本机 Windows / Node 24 实测；远端 CI 矩阵、Cardputer 真机 10/10 均未运行；`origin` 按 turn 携带仍待第二消费者接入前完成。
