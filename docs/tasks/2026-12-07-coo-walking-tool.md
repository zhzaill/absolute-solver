# Coo 身体走路工具接线

用户的完成标准：Coo 能看见身体实际支持的走路动作；调用到达板端并执行；不可执行时能说明原因。离线通过与真机签收分别记录。

## 找到的缺口

实际运行的 Coo 同时启用了 Absolute Solver 与 Microduck World。Solver 的 `robot_play_motion` / `robot_stop` 使用默认 sim；专用 Microduck World 通过本地源码链接安装，却没有走路工具。KISS 演出接口目前只登记头部命名动作，不能据此宣称走路已接通。

鸭子的原生入口是 robotd 的 JSON-RPC `robot.move({vx,vy,vyaw})`。带请求 ID 时返回意图受理结果；原生没有对应的走路任务 ID，也没有距离完成回执。不需要修改旧实验脚本 `drive_walk.py`。

## 接通位置

走路工具由实际身体提供方 `microduck-rl-official/tools/coo-world-microduck` 维护，继续使用 Coo 现有的 World tools，不建立另一套规划或审批框架：

```text
Coo md_walk / md_stop
  → 现有 SSH 客户端
  → 板端有限时 walk_bridge.py
  → robotd robot.move
  → 原生受理 / 明确拒绝
  → 新鲜 robot.state 的命令反馈
  → microduck.walk 事件回到 Coo
```

板端薄桥只续发有界速度意图并清零；50 Hz 策略推理、平衡与原生 deadman 仍在 robotd。调用标识用于关联本次意图，不能冒充原生任务 ID。

`accepted` 表示原生受理；`command_observed` 表示新鲜状态帧出现相应速度命令；`zero_command_observed` 表示新鲜状态帧的命令归零。上述反馈都不证明实际位移或物理停稳，事件明确标记 `displacement_verified:false`。

当前原生速度入口没有速度租约；padd 会持续补发手柄速度。因此有实体手柄连接时走路明确拒绝，运行中新连接则退出让出控制。不能在 World 中假装解决多个控制源竞争。

Solver 源码及本机安装副本同步补充身体身份与模拟标识，使工具描述及环境提示明确说明 sim 不能控制真机。Solver 不重复拥有鸭子的控制入口。

## 验证记录

- Absolute Solver：`npm test` 102/102，`npm run test:pack` 通过。
- Microduck World：Node 测试 58/58；WSL Ubuntu 中 AF_UNIX + flock 的板端桥接测试共 13 项通过（原 11 项全量通过，最后修复后重跑受影响 4 项及新增的 2 项）。覆盖受理、反馈、停止竞争、手柄接管、旧帧、回执丢失及未知结果；全部是离线测试。
- Microduck 打包：包含 `src/walk.js`、`src/walk_bridge.py`，排除 Python 字节码。归档已在仓库外离线安装，验证 World 工具、Python 源码与 `/adapter` 导出均可加载。
- 已通过官方重启接口重新加载运行中的 Coo。其 `/api/tool-schemas` 确认 `md_walk` / `md_stop` 归属 Microduck World；Solver 的工具明确标记 sim 不能控制真机。
- 当前配置的板端 SSH 连接超时；未下发真机走路、初始化、上力或策略切换。`physicalAcceptance:not_run`。

运行中的 Coo 已实际调用一次 `md_repertoire`：`walking.supported:true`、
`walking.available:false`、`reason:walk_connection_timeout`，并返回工具名
`md_walk` / `md_stop`。Coo 的答复引用了这些字段并指出缺少板端连接，没有用模拟动作冒充。
本次只读检查没有调用走路、停止、初始化或上力工具。

证据记录于 `artifacts/body-walk/2026-12-07/`：`after-tools.json` 为实际工具表，
`live-coo-toolcall.json` 为真实 `md_repertoire` 调用记录，`live-coo-repertoire.json`
为该次对话运行阶段。状态为“身体工具已安装，可解释当前连接失败；真机执行未签收”。
没有完成板端执行与现场观察前，不得把本记录写成“鸭子已经能走”。
