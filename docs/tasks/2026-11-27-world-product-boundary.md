# World 是产品，core 是内部引擎

- 日期：2026-11-27（Asia/Shanghai）。
- 需求：将 Coo 的对外安装单位收敛到 `cortico-world-absolute-solver`，从只读目录 World 变成持有 hub 与传输的 World；将打包验收从 core 扩展到 World，不改变协议。
- 状态：World `0.4.0` 本机装配、兼容壳、55 项整体测试与组合归档验收通过；发布和真实安装/硬件验收未运行。恢复失败后可在下次启动自动重试，也可调用恢复工具。
- 范围：World/runtime/profile 装配、Cardputer 兼容壳、版本依赖与根锁、World 仓库外安装验收、文档和生命周期回归。
- 不在范围：npm 发布、生产部署、Coo 安装界面操作、真实 Cardputer 10/10、robotd/KISS 迁移、外部网页投影服务迁入 npm 归档、协议变更、按 turn 关联 origin、持久化游标补投和完整 active 策略。

## 实现

1. `cortico-world-absolute-solver` 的 definition 提供设备配置预检、事件/工具目录与 create；World 的公共 runtime 持有 `DeviceHub`、WebSocket、pushEvent/outputTap/onRunPhase、可选 ASR/TTS、事实日志与审批路径。
2. 既有目录、访问许可、串门及 webUi 保留为同一 World 的工具/能力；目录地址为空可独立启动设备链路。原 `worlds.absolute-solver.envPrompt` key 保留，新增 devicePrompt，目录和设备状态分别报告。
3. `profiles/cardputer` 为固件方言的唯一来源，保留 welcome.server、缺省 kind/caps、sender key。默认 web profile 要求显式 deviceKind；省略 caps 时仅 text，不预先授予显示/审批能力。
4. 旧 Cardputer world 变成公共 runtime 的兼容壳，保留旧 namespace、cp_*、配置与说明；其服务适配器仅重导出，不再另写一套机制/传输。
5. World 与兼容壳使用版本依赖；仓库内由根 npm workspaces 链接。删除已被统一根锁取代的 Cardputer 嵌套锁文件，避免残留 sibling file 依赖。core 源码的 8 个机制模块与本轮前备份字节相同。
6. `test:pack` 保留 core 检查，在另一空目录与空 npm 缓存安装 core、锁定版本 ws、World 归档，导入默认 definition，按 preflight/create/start + 真实回环 WebSocket 验证五步。公共子路径均从安装归档解析并导入，不链接仓库源码。
7. 生命周期复核发现串门隐藏桌宠/关闭本机自动播放后，stop 未恢复原设置；已修复正常及部分失败路径。恢复失败仍关闭 hub/监听并保留 saved/lastError；下次 start 自动重试，`solver_restore_local_output` 提供主动重试入口，失败不伪报恢复。保存值仍仅在 World 实例内存中，进程崩溃或重建后的恢复尚未持久化。

## 分发决策边界

推荐 core 独立公开发布，World `0.4.0` 依赖 `absolute-solver-core@^0.1.0`，Cardputer 壳的 World 范围同步为 `^0.4.0`。本轮未执行 npm publish。只读 registry 查询显示 World 当前已有 `0.3.1`、尚未找到 `0.4.0`；`absolute-solver-core` 当前返回 E404。正式 registry 安装需先发布 core，再发布 World；本地组合归档验收不能代替这一步，发布权限也尚未验证。

## 验证证据

- 环境：本机 Windows PowerShell，Node `24.12.0`，npm `11.6.2`。
- `npm ci --offline --ignore-scripts --no-audit --no-fund`：退出码 0；`npm ls --workspaces --depth=0` 显示 core/World/兼容壳的本地 workspace 链接，ws 为根锁的 `8.23.0`。
- `npm test`：当前工作树完整运行 55/55（30 项 core、22 项主 World、3 项 Cardputer 兼容），包含成功恢复、部分设置失败后恢复、失败保留状态、下次 start 自动重试与工具主动重试。
- `npm run test:pack`：当前工作树退出码 0；core 9 个导出、归档内 30 项测试、demo、doctor 通过；World 所有公开导出成功导入，五步输出为 hello legacyDefaults=true、message deliveries=1/duplicateDeliveries=0、delta outputTap/onRunPhase=true、confirm consumed/replayRejected=true、receipt sent=1/acked=1/timedOut=0、lifecycleClosed=true。
- 同一棵树的两项完整验收输出保存在 `artifacts/world-shape/final-verification.log`。归档证据明确为 `simulated: true`、`physical: false`、`physicalAcceptance: not_run`、`registryAvailability: not_checked`。真实本机 WebSocket 不等于真实终端显示/播放证据。
- npm registry 查询：`cortico-world-absolute-solver` 当前版本为 `0.3.1`，`0.4.0` 未找到；`absolute-solver-core` 未找到。没有执行发布或验证发布权限。
- `git diff --check`（本轮目标文件）无空白错误。既有工作树的大量其他修改保留，未提交、推送或部署。
- `git diff --check`（本轮已跟踪目标）无空白错误；仅有仓库既有 CRLF 转换提示。
- 本轮前备份：`D:\11\Backup\absolute-solver-world-20261127-223853.zip`；共享状态 gate `artifacts/world-shape/gate.txt` 为 PASS 3/3。既有工作树的大量其他修改保留，未提交、推送或部署。

## 未决项

- 发布 core → World，并使用 Coo 扩展验证实际安装结果。
- 本轮只按现有 API 6 入口契约做加载/装配，未取得真实宿主的完整工具 schema，未声称完成真实 Coo UI 安装。
- 远端 Windows/Linux × Node 22/24 CI 未触发；Cardputer 真机 10/10 未运行。
- MicroDuck/xuegeros 保留独立执行安全层；其接入、origin 按 turn 关联及其他 core 后续迁移仍需独立任务。

## 2026-11-27 补充：发布与清理决定

- 用户决定：core 独立公开发布；旧包只 deprecate，不 unpublish；「眼睛 World」= `cortico-world-camera`；清理范围只含 camera 与 `cortico-world-absolute-solver@0.3.1`；`cortico-world-xuegeros` 保留；GitHub 只重写内容，不重写历史。
- registry 实测：`absolute-solver-core` 404；`cortico-world-absolute-solver` latest 为 0.3.1，0.4.0 未发布；`cortico-world-camera` 0.2.0；`cortico-world-xuegeros` 0.3.7。
- 本机 npm 当前未认证（`npm whoami` 返回 E401），因此 deprecate 与 publish 尚未执行；不要在任务卡或日志中记录 token。
- 本地已准备：`docs/RELEASING.md`；core/World 的 `repository`/`homepage`/`bugs`；根 README 的发布指引。发布后回填实际版本与 registry 安装结果。

## 2026-11-28 发布执行结果

- 用户决定的事项全部执行：core 独立公开发布、World `0.4.0` 发布、camera 与 World `0.3.1` 只 deprecate 不 unpublish、xuegeros 保留。
- 认证：`npm whoami` 返回 `zhzaill`；账户启用 2FA，publish/deprecate 在非 TTY 下返回 `EOTP`，改在交互式终端触发 npm web-auth 确认后完成。
- registry 回读：`absolute-solver-core` latest `0.1.0`（tarball 19 文件、126.6 kB）；`cortico-world-absolute-solver` latest `0.4.0`，依赖 `absolute-solver-core@^0.1.0` 与 `ws@^8.18.0`；`cortico-world-absolute-solver@0.3.1` 弃用文案为 “Superseded by 0.4.0: World now owns device hub and transport. Install ^0.4.0.”；`cortico-world-camera` 整包弃用并指向 `cortico-world-xuegeros`；xuegeros `0.3.7` 未改动。
- 首次发布新包名时 npm 11 先写入 staged 占位版本 `0.0.0-stage`（描述 “Temporary package placeholder for staged publishing”），约 1 分钟内 `0.1.0` 落入并接管 `latest`；未重复 publish。
- 仓库外安装验证：在 `%TEMP%\solver-install` 空目录 `npm init -y` + `npm install cortico-world-absolute-solver`，安装 3 个包（World `0.4.0`、core `0.1.0`、`ws 8.23.0`），`node -e "import('cortico-world-absolute-solver')..."` 输出 `absolute-solver 11`，退出码 0，不依赖仓库路径或 `127.0.0.1`。
- 发布后本地复验：`npm test` 55/55；`npm run test:pack` 退出码 0，core 9 个公开导出、归档内 30/30、demo、doctor 与 World 五步链路（hello/message/delta/confirm/receipt）全部 PASS。
- 证据边界：上述为 registry 回读与仓库外安装事实；归档与设备链路证据仍为 `simulated: true`、`physical: false`、`physicalAcceptance: not_run`。真实 Coo 安装界面、Cardputer 真机 10/10、远端 CI 未运行，不在本轮范围。

## 2026-11-28 补丁 0.4.1：Coo WebUI Cookie

- 变更：本机 Coo WebUI 启用访问密码时，World 原先不带 `cortico_session` Cookie、panel 请求体也不是 `{ args }` 信封，导致 `solver_request_visit` 串门与 `audio-play` 调整返回 401。`0.4.1` 新增配置 `worlds.absolute-solver.corticoWebUiPasswordSecret`（默认 secret 名 `COO_WEBUI_PASSWORD`），调用 `/api/auth/login` 换 Cookie、401 重登一次，密码为空时照旧直连；密码错误按失败处理，不伪装成“无需登录”。
- 版本联动：World `0.4.1`、Cardputer 兼容壳依赖 `^0.4.1`、根 `package-lock.json` 同步；core 未改动，不重发。
- 验收：`npm test` 60/60（新增 5 项 WebUI 会话用例）；`npm run test:pack` 退出码 0，core 9 个导出、归档内 30/30、demo、doctor 与五步链路 PASS。
- 发布过程：发布后约 12 小时，本机 `~/.npmrc` 里的 token 失效（`npm whoami` E401），重新 `npm login` 后恢复；账户 2FA 为 auth-and-writes，本会话的子进程控制台在非交互桌面（`MainWindowHandle = 0`），无法在窗口里完成 web-auth，最终由发布者在可见终端执行 `npm publish` 并确认浏览器授权。
- registry 回读：`cortico-world-absolute-solver` latest `0.4.1`，tarball 16 文件、25.7 kB，依赖 `absolute-solver-core@^0.1.0` 与 `ws@^8.18.0`；`0.3.1` 仍为弃用。
- 仓库外安装：`%TEMP%\solver-install-041` 空目录 `npm install cortico-world-absolute-solver`，得到 World `0.4.1`、core `0.1.0`、`ws 8.23.1`；导入默认 definition 输出 `absolute-solver 11`，退出码 0。
- 证据边界：仍为 registry 回读与组合归档模拟验收；真实 Coo 安装界面、Cardputer 真机 10/10、远端 CI 未运行。
