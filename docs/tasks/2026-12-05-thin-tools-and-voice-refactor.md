# 已废止：薄工具执行层与可打断语音

- 日期：2026-12-05
- 状态：**已废止，不再作为执行手册**。

本计划中的 `DeviceTaskRunner`、同步短动作、`task_status` / `task_cancel` 轮询、
`robot_move_head` 关节参数和语音重建路线均属于错误方向，已由
[`2026-12-06-three-timelines-executable-cleanup.md`](2026-12-06-three-timelines-executable-cleanup.md)
取代。请勿按本文件中的阶段命令继续实现。

当前唯一执行入口和架构不变量以新文档为准：机器人原生 50 Hz 控制不属于 Solver，
适配器只输出有界语义事件，LLM 只发意图级 `robot_play_motion` / `robot_stop`，
动作结果只通过 `absolute-solver.robot-event` 回流。
