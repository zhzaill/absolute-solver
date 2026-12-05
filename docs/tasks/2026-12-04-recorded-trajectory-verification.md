# 录制反馈的时序验证候选

日期：2026-12-04。状态：本地代码与历史录制分析；未发布、未部署。

用户要求 Solver 用实际代码证明相对 KISS 的价值。本次先核对鸭仓 KISS 的
`head_skill.py` 和 `performance.py`：它已有反馈驱动任务、持久化请求去重、
重启后的停止未确认保护及音画调度，不能把这些描述成 Solver 的领先能力。

本次实现一个有限候选：把录制反馈中的“按顺序到达、持续保持、限时回中”
表达为可替换的条件合同，由同一验证器检查，给出阶段帧区间与具体失败帧。
这是独立的离线分析能力；没有比较或替代 KISS 的实时控制器，也没有证明整个
Solver 超过 KISS。是否值得保留，以后续调试中能否减少重复分析代码来判断。

## 代码与使用

- `packages/absolute-solver-core/src/trajectory.js`：公开 `verifyTrajectory` / 
  `normalizeTrajectoryContract`，只用 Node 内置模块，不加载设备或 World。
- `packages/absolute-solver-core/bin/verify-trace.mjs`：输入 trace/contract JSON，
  退出码 0/1/2 分别表示 verified、failed、unknown/输入错误。
- `tools/replay-head-response.mjs`：MD-01 v4 历史字段映射与七种故障注入。
  源时间取 source_t，递增标记取 source_ns；速度从实测角度与源时间差分派生。
  硬件字段不进入 core。输出采用独占创建，避免覆盖既有分析文件。

```powershell
npm run replay:head -- --recording D:\11\Logs\2026-11-20-md01-acceptance-v4.ndjson --output D:\esp\tmp\opencode\solver-trajectory-review-NEW
node packages/absolute-solver-core/bin/verify-trace.mjs D:\esp\tmp\opencode\solver-trajectory-review-NEW\trace.json D:\esp\tmp\opencode\solver-trajectory-review-NEW\contract.json
```

调整导出的合同 JSON 后可对同一录制复验。报告保留规范化 trace/contract 哈希，
每阶段的零起始帧索引、保持时长和样本数；不执行 JS 表达式或任意 facts 路径。
源会话/模拟标记/序号/时钟/间隔先覆盖全部输入，之后检查全过程约束与阶段。
证据缺失返回 unknown；存在连续证据的条件失败或超时返回 not_achieved。
完成后尾部仍检查全局约束。采样之间的未观测行为无法从有限记录排除。

## 历史录制与反例

输入：1502 帧，SHA-256
`098746e9728a5c0af512ef9ea79391eb399aa24fd9b06f766f88478e9504a7aa`。
原始历史录制留在 Logs，不提交数据或完整反馈到公开仓库。

| 输入 | 轨迹结论 | 定位 |
|---|---|---|
| 原始录制 | achieved | 命令 798–799；转头保持 805–811；释放 1212–1213；回中停稳 1252–1267 |
| 改成始终没转头 | not_achieved | 第 949 帧，转头阶段超时 |
| 每隔一帧破坏保持 | not_achieved | 第 949 帧，连续保持条件超时 |
| 删除十帧反馈 | unknown | 第 807 帧，反馈间隔超标 |
| 重复源标记 | unknown | 第 807 帧，源标记未递增 |
| 中途更换会话 | unknown | 第 807 帧，会话变化 |
| 身体位移改成 20 mm | not_achieved | 第 807 帧，全程约束失败 |
| 将回中推迟到期限之后 | not_achieved | 第 1363 帧，回中阶段超时 |

七个反例都是从录制修改出的合成输入，并重新计算了角度差分速度；它们的最终
一帧仍满足回中判据。末帧比较仅是展示时序信息价值的受限基线，不是 KISS 基准。
合同中的幅度/时限是历史分析条件，不能据此扩展真机技能或替代独立物理验收。

历史记录没有 boot ID，session 仅来自输入文件哈希；只验证文件内源时间与标记
的连续性，不证明真实设备会话身份、模型版本或采样者真实性。未知来源不得被
哈希提升为可信身份。录制分析和故障注入均未连接机器人或发送动作。

## 本地验证

- `npm test`：102/102，通过；包含新增 12 项轨迹和独立 CLI 验证。
- `npm run test:pack`：通过；core 归档在仓库外安装，包内 62 项测试、公开导出、
  CLI、demo/doctor 及 World 原有回环集成通过。未发布到 registry。
- 历史录制与七个反例共 8/8 符合预期状态和原因。最终报告目录：
  `D:\esp\tmp\opencode\solver-trajectory-review-20261204-final`。
