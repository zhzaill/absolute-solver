# Core 与 World 归档仓库外验收

2026-12-03 扩展：始终加入 Cardputer 兼容壳归档并验其 cp_* / 配置 / profile；可传 `--microduck=../microduck-rl-official/tools/coo-world-microduck` 加入鸭包，运行 `adapters-package-smoke.mjs` 的公开出口、意图 dispatch、语义事件和 callId 去重验收。可用 `--adapters-only` 在 core/旧 World 链已验证后定向重验新增组合，跳过 core tests/demo/doctor 和旧 World transport smoke；最终输出明确说明该模式的边界。未传该参数仍执行完整原检查。新增脚本边界见 `adapters-package-smoke.mjs.agent.md`。

- 用途与入口：`check-core-package.mjs` 为 core 及对外 World 的打包验收入口；根目录执行 `npm run test:pack`，或直接执行 `node tools/check-core-package.mjs`。
- 前置条件与依赖：Node.js 22+、随附 npm；脚本只依赖 Node 内置模块。通过 npm script 调用时复用当前 npm CLI；Windows 直接调用默认从 Node 安装目录寻找 npm CLI。
- 输入与影响：读取 `packages/absolute-solver-core`、`packages/cortico-world-absolute-solver`、根锁文件及已安装的 `ws`，在系统临时目录创建互为同级的仓库外独立消费者项目。core 项目只安装 core 归档；World 项目同时离线安装 World/core/ws 三份归档，并使用一个初始为空的 npm 缓存。ws 版本必须等于根锁文件。不会修改源码或根依赖，不访问注册表；World smoke 会短暂监听 `127.0.0.1` 的随机端口，不连接真实设备。
- 输出：core 打包/安装检查、包内契约测试、demo、doctor 和全部公开 exports 检查，以及 World 入口与回环链路证据写 stdout/stderr；任何失败均为非零退出码。临时项目、缓存、归档和临时 World 数据目录在 finally 中随临时根目录删除。
- 常用安全调用：`npm run test:pack`。安装与打包禁用生命周期脚本，安装禁止注册表联网；不需要密钥、模型服务或硬件配置。
- 验证方法：先执行 `npm ci --ignore-scripts`，再运行入口。World 源 manifest 和归档安装后的 manifest 都必须在 `dependencies` 中声明 core 与 ws；当前只接受稳定版 `^major.minor.patch` 范围，并检查实际供应的归档版本满足该范围（包含 ^0.x 的上界规则），防止组合安装掩盖漏声明或不兼容版本。确认归档安装后所有公开导出均从临时项目中解析，安装目录不是指向源码的链接，已安装依赖没有 file/link/workspace 或本地路径运行时声明；core 测试/demo/doctor 全部成功。World smoke 通过默认导出执行 defaults/preflight/create/start，真正经过 WebSocket 的 hello → message → delta → robot intent → semantic events → receipt，再验证 stop。smoke 独立说明见 `world-package-smoke.mjs.agent.md`。
- 限制与未决项：该检查预供应 core 和 ws 归档，证明的是 World 与其依赖的组合归档可以脱离仓库安装和接线，不能证明尚未发布的 core/World 已经可从公开 registry 单独安装，也不执行 npm publish。安装禁用可选 peer 模块，ws 使用纯 JavaScript 路径。未启动真实 Coo 应用；按其 World 契约提供测试宿主，模拟闭环不构成物理设备 L2 证据，physical acceptance 始终为 not_run。
