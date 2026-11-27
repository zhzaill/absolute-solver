# 发布与弃用

状态：2026-11-27 首次发布流程；core 与 World 尚未发布，旧包尚未弃用。本文只记录已确认的包状态和可复现步骤，执行结果必须回填到这里和任务台账。

## 包与顺序

发布顺序不能反：World 依赖 `absolute-solver-core@^0.1.0`，core 不在 registry 时 World 装不上。

| 包 | 当前 registry 状态 | 角色 |
|---|---|---|
| `absolute-solver-core` | 尚未发布（404） | 基座引擎：协议、会话、审批、回执 |
| `cortico-world-absolute-solver` | 已有 `0.3.1`；`0.4.0` 未发布 | 产品 World：hub、WebSocket、profile、目录与投影 |
| `cortico-world-cardputer` | `private`，不发布 | 兼容壳，依赖 World `^0.4.0` |
| `cortico-world-xuegeros` | 已有 `0.3.7` | 保留，不动 |
| `cortico-world-camera` | 已有 `0.2.0` | 眼睛 World，整体弃用，指向 xuegeros |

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

## 回滚

- 弃用可逆：清空 deprecate 消息即可。
- 发布不可撤销：已发布版本只能 deprecate，不能修改或删除后重发同一版本号；需要修复时发新补丁版本。
- 推送前保留 `git bundle --all` 和当前工作树备份；本轮不重写历史，只做正常提交。
