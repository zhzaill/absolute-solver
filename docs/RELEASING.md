# 发布与弃用

状态：2026-11-28 完成发布；`absolute-solver-core@0.1.0` 已发布，`cortico-world-absolute-solver` 已发布 `0.4.0` 与 `0.4.1`（`0.4.1` 为当前 latest，修复 Coo WebUI Cookie），`cortico-world-camera` 与 `cortico-world-absolute-solver@0.3.1` 已弃用。本文只记录已确认的包状态和可复现步骤。

## 包与顺序

发布顺序不能反：World 依赖 `absolute-solver-core@^0.1.0`，core 不在 registry 时 World 装不上。

| 包 | 当前 registry 状态 | 角色 |
|---|---|---|
| `absolute-solver-core` | 已发布 `0.1.0`（latest `0.1.0`） | 基座引擎：协议、会话、有界语义事件队列、回执 |
| `cortico-world-absolute-solver` | 已发布 `0.4.1`（latest `0.4.1`）；`0.3.1` 已弃用 | 产品 World：hub、WebSocket、profile、目录与投影 |
| `cortico-world-cardputer` | `private`，不发布 | 兼容壳，依赖 World `^0.4.1` |
| `cortico-world-xuegeros` | 已有 `0.3.7` | 保留，不动 |
| `cortico-world-camera` | 已有 `0.2.0`，整包已弃用 | 眼睛 World，指向 `cortico-world-xuegeros` |

## 认证

- 使用 `npm login` 或用户级 `~/.npmrc`；不要把 token 写进仓库、日志、任务卡或聊天记录。
- 任何在对话、截图、日志中出现过的 token 都按已泄露处理，先 revoke 再换新。
- 发布前确认 `npm whoami` 返回预期账号；`E401` 表示没有有效凭据，不要重试到锁定。

## 弃用（可逆）

```sh
# 眼睛 World：整包弃用
npm deprecate cortico-world-camera "*" "Deprecated: 眼睛 World 已停止维护；相机与观察能力请使用 cortico-world-xuegeros。"

# 只弃用旧版本；不要用 "*"，否则 0.4.0 也会被标记
npm deprecate cortico-world-absolute-solver@0.3.1 "Superseded by 0.4.0: World now owns device hub and transport. Install cortico-world-absolute-solver@^0.4.0."
```

`npm deprecate <pkg>@<range> ""` 可以清除弃用标记。不要使用 `npm unpublish`：它不可逆，且可能因 72 小时规则或存在依赖被 registry 拒绝。

## 发布

```sh
cd packages/absolute-solver-core
npm publish
npm view absolute-solver-core version

cd ../cortico-world-absolute-solver
npm publish
npm view cortico-world-absolute-solver version dist-tags
```

`publishConfig.access` 已在两个包的 `package.json` 中设为 `public`。发布前确认版本号未在 registry 出现过；同一个版本号不能覆盖发布。

npm 11 首次发布**新包名**时走两步：`PUT` 先返回 401 并要求浏览器 web-auth（2FA），确认后 `PUT 202`，registry 先用占位版本 `0.0.0-stage`（描述为 staged publishing 占位）占住包名，约 1 分钟内真实版本落入并接管 `latest` 标签。看到 `0.0.0-stage` 时先查 `npm view <pkg>@<version>` 与 `npm dist-tag ls`，不要重复 publish。非 TTY 下 deprecate/publish 会直接返回 `EOTP`，需在交互式终端执行以触发 web-auth。

## 仓库外验证

发布成功不等于可安装。必须在一个与仓库无关的空目录验证：

```sh
mkdir /tmp/solver-install && cd /tmp/solver-install
npm init -y
npm install cortico-world-absolute-solver
node -e "import('cortico-world-absolute-solver').then(m => console.log(m.default.id, m.default.describe.tools.length))"
```

同时保留仓库内两项验收：

```sh
npm test
npm run test:pack
```

`test:pack` 预供应 core/ws 归档，只证明组合产物可安装；它不能替代 registry 安装，也不能替代真实 Coo 安装界面。

## 发布后回填

- 更新 `packages/cortico-world-absolute-solver/README.md` 的安装段：去掉“尚未发布”，写入实际版本。
- 更新根 `README.md` 的发布状态和 `docs/tasks/2026-11-27-world-product-boundary.md`。
- 更新 GitHub 仓库描述；卡片式旧描述“Server-authoritative multi-body voice runtime with protocol v1”已不代表当前形态。
- 记录 `npm view` 输出、仓库外安装结果和 Coo 安装结果；没有实际宿主截图或回执时，不写成 accepted。

## 0.4.1 · Coo WebUI Cookie

`0.4.1` 修复本机 Coo WebUI 访问密码启用时的 401：World 原先不带 `cortico_session` Cookie，且 panel 请求体未使用 `{ args }` 信封。

- 新配置 `worlds.absolute-solver.corticoWebUiPasswordSecret`，默认 secret 名 `COO_WEBUI_PASSWORD`。
- 密码为空时直接访问；有密码时调用 `/api/auth/login` 换 Cookie，401 时重登一次。
- 密码错误必须失败，不能当作“无需登录”。
- 发布前验收：`npm test` 60/60；`npm run test:pack` 退出码 0。发布已完成，命令与回读：

```sh
cd packages/cortico-world-absolute-solver
npm publish
npm view cortico-world-absolute-solver version dist-tags
```

当前 registry：`version 0.4.1`，`dist-tags.latest 0.4.1`；tarball 16 个文件、25.7 kB。仓库外安装解析为 World `0.4.1` + core `0.1.0` + `ws`，导入默认 definition 仍为 `absolute-solver` 的 11 个工具。

说明：账户 2FA 为 auth-and-writes，发布需 web-auth 确认。非 TTY（含本次会话的子进程控制台）只能拿到 `EOTP` 或无法交互；可用路径是发布者自己在可见终端执行 `npm publish` 并确认浏览器授权页，或提供 6 位 OTP 交给 `--otp` 使用。

## 执行记录（2026-11-28）

- `npm whoami`：`zhzaill`（账户 2FA 已启用，发布/弃用均需 web-auth 确认）。
- `npm deprecate cortico-world-camera "*"`：成功，registry 回读得到弃用文案。
- `npm publish`（core）：`absolute-solver-core@0.1.0` 发布成功；发布瞬间先出现 `0.0.0-stage` 占位，约 1 分钟后 `0.1.0` 接管 `latest`，tarball 19 个文件、126.6 kB。
- `npm publish`（World）：`cortico-world-absolute-solver@0.4.0` 发布成功，`latest` 为 `0.4.0`，依赖解析为 `absolute-solver-core@^0.1.0`、`ws@^8.18.0`。
- `npm deprecate cortico-world-absolute-solver@0.3.1`：成功，回读文案为 “Superseded by 0.4.0: World now owns device hub and transport. Install ^0.4.0.”；`cortico-world-xuegeros` 未改动。
- 仓库外安装（`%TEMP%\solver-install`）：`npm install cortico-world-absolute-solver` 安装 3 个包（World `0.4.0`、core `0.1.0`、`ws 8.23.0`），导入默认 definition 输出 `absolute-solver 11`（11 个工具），退出码 0。
- 发布后本地复验：`npm test` 55/55；`npm run test:pack` 退出码 0（core 9 个公开导出、归档内 30/30、demo、doctor、World 五步链路全部通过，证据仍标 `simulated: true`、`physicalAcceptance: not_run`）。
- `0.4.1` 补丁：修复 Coo WebUI 启用密码时的 401（`cortico_session` Cookie 与 `{ args }` 信封）。`npm test` 60/60、`npm run test:pack` 通过后，由发布者在可见终端执行 `npm publish` 完成 web-auth；回读 World `0.4.1` 为 latest，tarball 16 文件。仓库外 `npm install`（`%TEMP%\solver-install-041`）得到 World `0.4.1`、core `0.1.0`、`ws 8.23.1`，导入仍为 11 个工具。

## 回滚

- 弃用可逆：清空 deprecate 消息即可。
- 发布不可撤销：已发布版本只能 deprecate，不能修改或删除后重发同一版本号；需要修复时发新补丁版本。
- 推送前保留 `git bundle --all` 和当前工作树备份；本轮不重写历史，只做正常提交。
