# 实验一：xuegeros 架空抬轮物理验收（Coo 经已装 World 驱动）

- 日期：2026-12-06
- 状态：**已完成**（架空/轮子悬空，未落地行驶）；收尾：阈值缺陷已修复并完成真机 A/B 复测、安全链自愈体检已上线
- 参与方：主 agent Coo（`cortico-world-xuegeros-0.4.1`，未新写适配器）、桌宠 typed 授权通道、车端 `agent_control robotd`（`ros_cerebellum:main`，`physical_enable:=true -p confirm_physical:=true`）

## 结论

1. **主 agent 真的推动了车。** Coo 经桌宠 typed 输入获授权后调用 `xuegeros_goal(intent=look, sector=3)`，车端小脑 `dispatched=true`；服务端独立抓到 `/cmd_vel_nav → /cmd_vel → /odom` 三段证据，`/odom` 偏航由 0 积分到 **qz=-0.5747 / yaw≈-1.225 rad**，与 Coo 随后 `observe` 的 `pose=[0,-0.001,-1.225]` 一致。轮子确实转了约 70°。
2. **否决也真实生效。** 车头 ±25° 锥内净空只有 ≈0.199 m（支架本身），低于 0.25 m 阈值，`forward` 在 propose 与 goal 两个阶段都被否决，`/cmd_vel` 全程零速、`/odom` 不动。安全否决不是装饰。
3. **本轮最大障碍不是世界工具，而是安全链 DDS 掉线。** `twist_mux` / `cmd_vel_watchdog` / `teleop_lease` 三个节点进程活着但不在 ROS 图里，导致 `/cmd_vel` 永远收不到命令；`systemctl restart xuegeros-safety` 后立即恢复。
4. **发现一处真实代码缺陷并已修复**：无扇区转向技能在 `propose` 与 `execute` 用的净空阈值不一致（0.12 vs 0.25），造成「预检通过、执行否决」且回执自相矛盾。现两阶段共用同一阈值来源。
5. **安全链自愈已上线**：`xuegeros-safety-health.service` 只盯 `/cmd_vel` keepalive 是否新鲜，超时先强制零速、留证，再只重启 `xuegeros-safety`；有冷却和连续重启上限。
6. **事件出口有缺口**：robotd 原生会发 `motion_started` / `motion_done`，但已装 world 的 `MOTION_TRIGGERS` 只放行 veto/block/fail/tour·nav 完成，Coo 拿到 `dispatched=true` 后就不知道「开始转 / 已到位」，只能回头 `observe(full)`——恰是「12 扇区只作诊断」要避免的用法。已在 `docs/tasks/2026-12-06-three-timelines-executable-cleanup.md` §2.6 记录并给出两种收敛方式。
7. **阈值修复做了真机 A/B**：同一净空约 0.20 m，旧版 propose 收（0.12）/execute 拒（0.25）、不动车；新版两阶段同为 0.12 放行，`/cmd_vel_nav` −0.35 rad/s 约 1.55 s，`/odom` 偏航 −0.602 rad。`forward` 仍在 0.20 < 0.25 被否决。

## 执行序列（Coo 侧，均经桌宠 typed 授权）

| 步 | 调用 | 关键回执 | 物理结果 |
| --- | --- | --- | --- |
| 1 | `xuegeros_observe(detail=full)` | seq 71438，state DONE/reason timeout，12 扇区读数 | 只读 |
| 2a | `xuegeros_propose(intent=forward)` | `ok=false`，`error=obstacle:0.20`，`clearance_m=0.198 < threshold_m=0.25` | 未下发 |
| 2b | `xuegeros_propose(intent=right)` | `ok=true`，`clearance_m=0.198`，`min_clearance_for_this_skill_m=0.12` | 未下发 |
| 2c | `xuegeros_goal(intent=right)` | `dispatched=false`，`error=obstacle:0.20` | 未下发（阈值缺陷） |
| 3a | `xuegeros_goal(intent=look, sector=3)` | `dispatched=true`，state ACTIVE | **未动**：安全链掉线，`/cmd_vel` 0 条 |
| — | 运维：`systemctl restart xuegeros-safety` | 三节点重新出现在 `ros2 node list` | 链路恢复 |
| 4 | `xuegeros_goal(intent=look, sector=3)` → `stop` | `dispatched=true`；stop `state=DONE` | **原地转了 -1.225 rad** |
| 4b | `xuegeros_observe(detail=full)` | seq 112801，`pose=[0,-0.001,-1.225]`，`traveled_m=0` | 朝向真的变了 |
| 5 | `xuegeros_goal(intent=forward, distance_m=0.05)` → `stop` | `ok=false`，`obstacle:0.20`，`clearance_m=0.199` | 未下发，`/cmd_vel` 78 条全零 |

## 独立取证（车端 `192.168.67.166`，与 Coo 无关的旁路采集）

采集脚本：rclpy 订阅 `/cmd_vel_nav`、`/cmd_vel`、`/odom`、`/motion/lease`，逐帧打 `monotonic` 时间戳。

### 第 4 步（成功那次）

```
14.948 NAV lin=0.000 ang=-0.350        # 小脑下发，角速度上限 0.35
...
18.232 NAV lin=0.000 ang=-0.331        # 比例收敛尾段
18.581 NAV lin=0.000 ang=-0.162
18.698 NAV lin=0.000 ang=0.000

14.948 LEASE {"lease_id":"cerebellum-1796538374948","expires_at":...376.948}
15.950 LEASE {"lease_id":"cerebellum-1796538375949","expires_at":...377.949}
17.000 LEASE {"lease_id":"cerebellum-1796538376999","expires_at":...378.999}

14.981 CMD lin=0.000 ang=-0.350        # 过 watchdog/lease 门禁后的 /cmd_vel
15.982 CMD lin=0.000 ang=-0.350
17.032 CMD lin=0.000 ang=-0.350
18.232 CMD lin=0.000 ang=-0.331        # 共 12 条非零，随后零速

15.063 ODOM x=-0.0000 y=0.0000 qz=-0.0017 qw=1.0000   # 轮子开始转
...
71.900 ODOM x=-0.0003 y=-0.0010 qz=-0.5747 qw=0.8184  # yaw = 2*atan2(qz,qw) = -1.2254
```

- `/motion/lease` 与小脑命令同源发布（`_publish_command` 内先发 lease 再发 twist），`expires_at = now+2s`，每 1 s 一条。
- `traveled_m=0` 是正确语义：`traveled_m` 只累计平移，原地转向不产生平移。
- `/odom` 是轮式里程计，架空时轮子空转同样积分偏航——这正是抬轮验证能成立、但也不能替代落地牵引验证的原因。

### 第 5 步（forward 被否决）

```
NAV 共 3 条且全零；CMD 共 78 条，非零 0 条；ODOM 终值仍 qz=-0.5747
```

否决期间 `/cmd_vel` 只有 watchdog 的 1 Hz keepalive 零速，没有一条非零指令，底盘没有被点动。

## 根因：安全链 DDS 参与者失效（已修复）

现象（重启前）：

- `ros2 node list` 只有 `/leap_low_driver`、`/xuegeros_cerebellum`、`/xuegeros_telemetry`；`/twist_mux`、`/xuegeros_cmd_vel_watchdog`、`/xuegeros_teleop_lease` 不见。
- `ros2 topic echo /cmd_vel` 6 s 内零条（watchdog 按 `keepalive_hz=1.0` 应有 ~6 条）。
- 向 `/cmd_vel_teleop` 发一条零速 Twist，`teleop_lease` 没有任何反应，watchdog 日志没有新的 `motion lease accepted`。
- `xuegeros-safety.log` 里 watchdog 每 2 s 一条 `zero velocity active: lease`；最近一次 `motion lease accepted` 停在 ROS 时间 1795755094（11-27）。

排除项：三个进程与其余节点同 `ROS_DOMAIN_ID=0`、同 `ROS_AUTOMATIC_DISCOVERY_RANGE=SUBNET`、同 `rmw_fastrtps_cpp`、同 net/ipc/mnt namespace；`/dev/shm` 用量 1%、50 个 `fastrtps_*` 段。即进程活着、域和 RMW 都对，但参与者实际不参与发现/收发。

处置：`sudo systemctl restart xuegeros-safety`。重启后三节点立刻回到图中，`/cmd_vel` 恢复 1 Hz keepalive（5 s 内 5 条），随后第 4 步一次通过。

> 后续：已按此建议上线 `xuegeros-safety-health.service`（keepalive 新鲜度 + 强制零速 + 留证 + 只重启 safety，带冷却与次数上限），见下文「收尾：安全链 keepalive 自愈」。

## 代码缺陷：无扇区转向的 propose/execute 阈值不一致

- `cerebellum.py::propose`：`primitive in ("turn_in_place","turn_fixed")` 且无扇区时，`clearance = profile.front_min`，`threshold = min_clearance_turn`（0.12）。
- `cerebellum.py::execute`：同一分支落到 `else`，`clearance = profile.front_min`，`threshold = self.min_clearance`（0.25）。

结果：`goal right` 内部先 propose（0.198 ≥ 0.12 通过），再 execute（0.198 < 0.25 否决），`robotd._goal` 把两个回执 `{**answer, **executed}` 合并，于是 Coo 拿到的是「`threshold_m: 0.12` 却报 `obstacle:0.20`」这种自相矛盾的回执。

显式给扇区（`look sector=3`，走 `proposal.sector is not None` 分支）时两阶段都用 0.12，行为正常——这也是本次绕开缺陷继续验收的办法。

建议修复：`execute` 的该分支按 `primitive` 选阈值，与 `propose` 对齐；并为 `right`/`left` 补一条回归用例（净空 0.12–0.25 之间时 propose 与 execute 结论必须一致）。

**已修复（2026-12-06 晚）**：

- `cerebellum.py` 新增唯一入口 `clearance_gate(primitive, sector, profile)`，`propose` 与 `execute` 都只经它取 `(clearance, threshold_m, source)`；`turn_in_place`/`turn_fixed` 无论有无扇区都取 `min_clearance_turn`（0.12），显式扇区行为不变。
- `Proposal` 随提案固化 `threshold_m` 与 `clearance_source`；`execute` 不再重算阈值，而是用提案自带的阈值 + `resolved=True` 复核（`best_open` 因此保留 propose 选中的扇区），即「同一份提案、同一个判据」。
- `robotd._goal` 不再把两段回执 `**` 合并：顶层字段取一致结论，另附 `propose`/`execute` 两份原始回执，各自保留当时的阈值与净空。
- 回归：`agent_control/tests/test_negotiation.py::ThresholdConsistencyTests` 覆盖无扇区 `goal right` 在 0.12 / 0.199 / 0.25 三点两阶段结论一致、`sector=3` 不变、propose 否决不动车、execute 否决保持 fail-closed；`test_robotd.py` 覆盖回执自洽。全量 `agent_control` 220 项通过（1 skip）。
- 注意：修复的是「同一个决定被两个阈值各判一次」，不是放宽安全闸；0.199 m 的 `forward` 仍被 0.25 m 正确否决。

## 收尾：安全链 keepalive 自愈（已上线）

- **判据只看数据面**：盯 `/cmd_vel` 上 watchdog 的 keepalive 是否新鲜（`stale_after=5 s`），不看进程/节点列表。原因就是本次踩到的形态——DDS 数据面卡死时进程仍在、日志仍在刷 `zero velocity active: lease`（每 2 s），日志新鲜度不能当健康信号。
- **处置顺序**：先 `force_zero` 并等 0.2 s → 抓证（`facts.json` 记录 keepalive 年龄、lease 是否仍有效、重启计数；另存 400 行 journal 与 `safety.log` 尾部）→ 只 `systemctl restart xuegeros-safety.service`，从不发运动指令。
- **护栏**：`cooldown=300 s`、连续 `max_restarts=3` 次上限；触顶写 `FAILED` 标记要求人工处理，避免无限重启把 DDS 根因掩盖掉。
- **以 `zhzaill` 运行**（与 safety 单元同 UID）：Fast DDS 共享内存不跨 UID，root 检查进程会永远看到「keepalive 不存在」。配合 `/etc/sudoers.d/xuegeros-safety-health` 只放行 `systemctl restart xuegeros-safety.service` 和 `journalctl --no-pager -n 400 -u xuegeros-safety.service` 两条命令。
- **实测（2026-12-06 19:29–19:30）**：指向不存在 topic 时 6 s 判 stale 并抓证三件套；`--dry-run` 只报告不动车；真实执行后 safety PID 59234→61383、unit active、`/cmd_vel` 恢复（新参与者 8 s 内 5 条）；冷却期内再触发只报告；连续 3 次后写 `FAILED` 且 PID 不变。
- 代码：`ros2_safety/tools/xuegeros_safety_healthcheck.py`、`ros2_safety/systemd/xuegeros-safety-health.{service,sudoers}`、`ros2_safety/install_native_healthcheck.sh`；车端装到 `/mnt/g/leapros-native/tools/`。

## 阻塞已解除：micro-ROS 板恢复（2026-12-06 20:59）

- 20:59 机器人上电后板子重新上网（`192.168.67.106` ping 正常，micro-ROS client 重连），`/odom` ≈35 Hz、`/scan` ≈7 Hz、`/imu` ≈35 Hz 恢复；`/ultrasonic` 仍 0（该车未接该传感器）。
- 此前 19:30 的「节点齐全但无数据」结论仍成立：那是板子掉电，不是 bringup/DDS。板子回来后无需改任何配置。

## 阈值修复的物理复测（2026-12-06 21:05–21:16，轮子架空）

**部署**

- 车端备份：`/home/zhzaill/deploy-backup-20261206/{cerebellum.py,robotd.py,test_negotiation.py}.orig`（原 `cerebellum.py` sha256 `04fbfd28…`）。
- 只装 `cerebellum.py`、`robotd.py` 与两份回归测试；`colcon build --packages-select agent_control`（车端 `car-native` 目录 root 所有，构建需 sudo）。装后 `install/.../cerebellum.py` 与 `D:\` 版同 sha256。
- 启动：车端可执行名是 `robotd`（不是 `ros_cerebellum`）：`ros2 run agent_control robotd --ros-args -p physical_enable:=true -p confirm_physical:=true`，socket `/run/user/1000/xuegeros-robotd.sock`，`console_token` 为空（仅本机 unix socket）。本次直接走 robotd WS，因此车端技能名用 `face`（Coo 侧的 `intent=look` 由 world 映射成 `face`），车端 `skills.json` 没有 `look`。
- 车端测试：`test_negotiation` + `test_robotd` + `test_cerebellum` 共 **81 项全过**；全量 220 项为 6F/10E，全部落在 `test_strategy`/`test_coverage`，原因是车端源码树（2026-11-14 `a456afd`）没有 `sim/` 变体素材，这两个模块也不 import `cerebellum`/`robotd`，与本次改动无关（用旧代码在车里跑同样失败）。

**A/B 对照**：同一位置、同一工况（front 分别为 0.198 / 0.195 m，都落在「0.12 可转、0.25 不可走」的争议区间），只切换部署版本。

| 版本 | propose | execute | 顶层回执 | `/cmd_vel_nav` | `/odom` |
|---|---|---|---|---|---|
| 旧（备份 `.orig`） | accept，阈值 0.12，净空 0.198 | **refuse** `obstacle:0.20`（阈值 0.25） | `accepted=true` 但 `dispatched=false`，无 `execute` 回执 | 0 条 | 不动（yaw 不变） |
| 新（本次修复） | accept，阈值 0.12，净空 0.195 | **accept**，`threshold_m=0.12`、`clearance_source=front`、净空 0.195 | `accepted=true`、`dispatched=true` | −0.35 rad/s，32 条，≈1.55 s | yaw −0.602 rad（跨 ±π 展开后） |

旧版就是报告开头那条缺陷的现场复现：propose 用 0.12 收下 0.198，execute 用 0.25 拒绝，回执自相矛盾且不动车。A/B 两轮都是单实例（杀进程必须匹配 `lib/agent_control/robotd`，只 `pkill ros_cerebellum` 杀不掉子进程）。

**其余命令**

| 命令 | 净空 / 阈值 | 结果 | 观测 |
|---|---|---|---|
| `right`（无扇区，turn_fixed） | front 0.195 / 0.12 | 两阶段放行，`dispatched=true` | `/cmd_vel_nav` −0.35 rad/s ×32 ≈1.55 s；yaw −0.602 rad；状态 IDLE→ACTIVE→DONE |
| `face sector=3`（显式扇区，turn_in_place） | front 0.202、sector3 0.744 / 0.12 | 两阶段放行，`dispatched=true` | `/cmd_vel_nav` −0.35 ×79 ≈3.9 s；yaw −1.282 rad，落在 sector 3 中心 |
| `forward` | front 0.200 / 0.25 | propose 拒绝 `obstacle:0.20`，`dispatched=false`、`accepted=false` | `/cmd_vel` 11 条全零，yaw 不变 |

**观测到的链路细节**

- `cmd_vel_watchdog` 是 publish-on-change + 1 Hz 零速 keepalive（`cmd_vel_watchdog.py` 启动日志 `policy=publish-on-change keepalive=1.00Hz`），所以 `/cmd_vel` 在 1.55 s 转向里只有 2 条非零样本；`/odom` 的偏航变化速率与 `/cmd_vel_nav` 的非零窗口一致，说明底盘按最后一条指令执行到 cerebellum 发零为止。
- `execute` 回执现在自报 `threshold_m`、`clearance_m`、`clearance_source`，与 propose 回执逐项对照，不再需要从顶层字段猜是哪一阶段的阈值（本次补的一处小改动，单测 220 项仍全过）。
- 操作注意：车端没有 robotd 的 systemd unit，只能手工起；杀进程要匹配 `lib/agent_control/robotd`（`ros2 run` 的包装进程和真正的子进程都要杀），否则多份实例共用同一个 socket 路径、后绑定的赢，容易把复测搞脏。

**结论**：阈值修复在真机上成立——同一份提案、同一个阈值，propose 与 execute 不再各判一次；`forward` 仍在 0.25 m 处被正确否决，安全闸没有被放宽。车端当前运行的就是修复版 `robotd`（本次手工启动，无 systemd unit）。

## 复现步骤

1. 车端：`micro_ros_agent :8888`、`xuegeros-bringup`、`xuegeros-safety.service`、`agent_control robotd -p physical_enable:=true -p confirm_physical:=true -p console_token:=...` 全部在线；确认 `ros2 node list` 含 `/twist_mux`、`/xuegeros_cmd_vel_watchdog`、`/xuegeros_teleop_lease`。
2. 本机：`ssh -L 18201:... -L 18202:/run/user/1000/xuegeros-robotd.sock`；Coo 的 `worlds.xuegeros` 指向 `ws://127.0.0.1:18202/ws`，`deployment=physical`。
3. 授权：桌宠页 `ws://127.0.0.1:7797/socket?role=pet` 发 `{t:'text', text:...}`，生成 `desktop-pet.text` 事件，Coo 视为本人授权（控制台 chat 通道属外部输入，Coo 会拒绝）。
4. 旁路采集：`/tmp/capc.py`（`/cmd_vel_nav`、`/cmd_vel`、`/odom`、`/motion/lease`）。
5. 动作：`goal look sector=3` → `stop` → `observe full`；验收标准是 `/cmd_vel` 出现非零角速度且 `/odom` 偏航随动。

## 未覆盖

- 落地牵引/平移验收（本机工况车头 ±25° 净空约 0.20 m，`forward` 在 propose 阶段即被 0.25 m 否决；`back`/`open_space` 未测）。
- 阈值修复的物理复测已在 21:05–21:16 完成（轮子架空）：无扇区 `right` 在净空 0.195 时两阶段同判放行、`/odom` 偏航 −0.602 rad；单实例旧版同净空复现「propose 收、execute 拒」；`forward` 仍在 0.20 < 0.25 被否决。落地平移仍未验收。
- 自愈体检对真实 DDS 卡死的触发尚未自然遇到（已用「指向不存在 topic」模拟 stale 验证全链路；真实卡死时的效果等价于该路径）。
- `xuegeros_tour`、`xuegeros_look`(VLM)、`xuegeros_ros` 等其余工具未逐项验证。
- Absolute Solver 自有 body adapter（`127.0.0.1:18110/v1/world`）仍 `status_available:false`，与本实验无关，未修。
