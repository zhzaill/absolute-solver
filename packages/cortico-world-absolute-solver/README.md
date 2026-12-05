# cortico-world-absolute-solver

> 2026-12-01：当前本地候选为 **World 0.4.2 / core 0.1.1 / Cardputer 壳 0.1.1**，
> 尚未发布或加载现场。下文 0.4.1 为既有发布记录；新主机适配契约、配置和验收见
> 仓库 `docs/DEVICE-ADAPTERS.md`，公共代码出口为 `./adapters`、`./profiles`。

给 Cortico/Coo 安装的 Absolute Solver World。它持有设备 hub 与 WebSocket 传输，用 profile 接入 Cardputer 等终端，复用 `absolute-solver-core` 的协议、会话、审批与回执机制；服务目录、Coo 原版“大肥鱼”桌宠投影和短时串门是它的工具与网页能力。

World 不拥有 Persona 或推理循环。网页链接继续打开 Coo 原版“大肥鱼”桌宠；设备输出通过宿主 `outputTap/onRunPhase` 接线回到发起设备。

```text
cortico-world-absolute-solver
  ├─ definition / preflight / create
  ├─ start/stop + hub + WebSocket
  ├─ pushEvent / outputTap / onRunPhase
  ├─ tools / webUi / config / facts
  ├─ profiles/cardputer、profiles/web
  └─ absolute-solver-core
```

## 安装

包依赖 `absolute-solver-core@^0.1.0` 与 `ws`，不含 sibling `file:` 路径。`0.4.1` 与 core `0.1.0` 已发布到 npm registry；在 Cortico/Coo 扩展目录执行：

```powershell
pnpm add cortico-world-absolute-solver@0.4.1
```

registry 安装已在仓库外空目录验证：`npm install` 解析出 `cortico-world-absolute-solver@0.4.1`、`absolute-solver-core@0.1.0` 与 `ws`，导入默认 definition 得到 `absolute-solver` 的 11 个工具。该验证只证明包可安装、可导入，不替代 Coo 安装界面与真机验收。旧版 `0.3.1` 已弃用，升级到 `^0.4.1`。

安装后启用 `worlds.absolute-solver`。以下例子使用 Cardputer profile；token 必须替换为设备共享值，非回环监听不能留空：

```json
{
  "worlds": {
    "absolute-solver": {
      "enabled": true,
      "profile": "cardputer",
      "bind": "0.0.0.0",
      "port": 7789,
      "token": "REPLACE_WITH_DEVICE_TOKEN",
      "directoryUrl": "http://192.168.1.178:18111",
      "projectionHubUrl": "http://192.168.1.166:18100",
      "projectionTargetHostId": "solver-server",
      "projectionSourceInstance": "coo-local"
    }
  }
}
```

把地址换成运行 `tools/host-projection.mjs` 的那台电脑的局域网地址。不要填 `127.0.0.1`，手机或另一台电脑看不到它。

默认监听 `127.0.0.1:7789`，默认 profile 为 `web`，要求 hello 显式声明 `deviceKind`，省略 `caps` 时仅具备 `text`。Cardputer profile 保留旧固件的 welcome 名、缺省 kind/caps 与 sender key；它复用同一 hub 与传输。旧 `cortico-world-cardputer` 只是兼容壳，旧 `worlds.cardputer.*` 与 `cp_*` 保留，迁移后不要同时启用两个监听相同端口的入口。MicroDuck/xuegeros 的 robotd/KISS 安全层仍可由各自独立 World 承担；此轮未实现这些驱动。

目录与投影配置可选；`directoryUrl: ""` 禁用启动目录预读，不影响设备链路。网页投影服务仍由外部工具启动，不随本 World 自动启动。

本机 Coo WebUI 若启用了访问密码，`0.4.1` 起可设置 `worlds.absolute-solver.corticoWebUiPasswordSecret` 指向 secret 名（默认 `COO_WEBUI_PASSWORD`），由 World 登录换取 `cortico_session` Cookie 后再调用隐藏桌宠与 `audio-play` 接口；密码只从 secret 读取，不写进配置，密码错误按失败返回。

## 使用

启用后，Cortico 会看到服务目录、访问许可和投影工具：

- **当前投影网页**：打开 Coo 原版桌宠、对话、菜单和动作。
- **服务目录**：打开 `${directoryUrl}/services`，查看 Coo、TTS、ASR、LLM 等服务状态。
- `solver_request_visit`：向配置的目标 Host 请求一次 Coo 原生页面串门；目标机器本地点击允许后才打开。
- `solver_environment`：读取当前 `local/remote` 位置、Host 在线状态、底部显示和声音输出事实。
- `solver_return_visit`：结束租约并请求回到本机。

设备工具为 `solver_devices`、`solver_notify`、`solver_confirm`、`solver_speak`。输入通过 `absolute-solver.message` 与 `host.pushEvent` 入队；通知/语音等待设备回执，动作审批返回 digest/nonce，执行端必须在副作用前消费许可。没有设备或回执时明确失败，不把发送成功当作显示或播放成功。事实日志和审批文件使用 Coo 提供的 World dataDir。

主机设备调用采用 `solver_device_query → solver_device_observe → solver_device_invoke → solver_device_status/cancel`；需要核对用户目标时，再用 `solver_device_evaluate` 提交 observation ID 与显式 `facts.*` 条件。观察按 requestId 幂等并绑定适配器会话和新鲜度；执行终态不会自动变成目标达成。当前 Microduck 适配器只暴露 read/shadow，`physical` 真机动作仍关闭。完整契约和离线组合验收见 Absolute Solver 仓库 `docs/DEVICE-ADAPTERS.md`。

网页投影声音继续走 Coo 原版 `tts → tts.voice → audio-play` 链路。设备 profile 的可选 ASR/TTS 服务适配由本 World 持有，通过 secret 名称取凭据并转发 PCM；工具结果和状态不返回密钥。

## 启动投影网页

在 Absolute Solver 仓库目录运行：

```powershell
node tools/host-projection.mjs
```

默认监听 `0.0.0.0:18111`。在浏览器打开：

```text
http://这台电脑的局域网地址:18111/
```

第一次播放前，在页面点一下或按一下键解锁浏览器声音。手机可以播放已有语音；原版麦克风输入需要 HTTPS。

## 二阶段访问许可

本包还提供 `solver_request_access` 和 `solver_access_status`，用于一次性的 TTS/ASR 跨主机访问请求。请求必须由目标机器本地用户确认；本包不会接收 grant、API key 或完整音频。未配置 Hub 时，普通投影和服务目录仍可使用。

## 三阶段 Coo 串门

`solver_request_visit` 只提出固定的 `coo-pet`、屏幕底部、远端声音请求，不接受 URL、命令或浏览器参数。服务器 Host 打开的是 Coo 原生 `/pet`，不启动第二个 Coo。Cortico 读取 `solver_environment` 后才知道当前是否在 `192.168.1.166`；Host-online 事实不会自动替 Persona 决定。

串门期间 World 调用 Cortico 原生 WebUI 隐藏本机桌宠，并临时关闭本机 `audio-play` 的自动播放，保存原设置；返回、过期、撤销或断线后根据读取到的环境恢复。停用 World 时也尝试恢复，包括远端设置中途失败的情况。若本机控制接口不可用，环境结果会包含 `local_output.lastError`，不会伪报隐藏、静音或恢复成功。

## 不工作时先看三件事

1. `directoryUrl` 是否是运行投影电脑的局域网地址，而不是 `127.0.0.1`。
2. `http://服务器地址:18080/healthz` 是否返回 `"ok":true`。
3. Cortico 的 World 状态里，`tts` 是否 online、`audio-play` 是否显示“本机扬声器”。

如果停用时本机显示或自动播放设置未能恢复，World 会保留待恢复状态；下次启动会自动重试，也可以调用 `solver_restore_local_output` 主动重试。恢复失败时工具会返回错误和待恢复状态，不会清除保存值。

## 版本与证据

既有 `0.4.1` 为 Coo WebUI Cookie 修复发布记录；当前本地兼容候选见本文开头。`npm run test:pack` 在仓库外安装 core、锁定版本 ws 和 World 的归档，按默认 definition/create/start 和真实本机 WebSocket 验证 `hello → message → delta → confirm → receipt → stop`。这是组合归档的模拟验收，不证明真实 Coo UI 安装或 Cardputer 真机 L2。项目当前架构与证据见 `docs/ARCHITECTURE.md`、`docs/tasks/` 和 `D:\11\Logs`。
