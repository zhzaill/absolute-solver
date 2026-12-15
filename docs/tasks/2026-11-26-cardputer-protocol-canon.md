# Cardputer 协议正典对齐（下一批）

> **已被取代（2026-12-06）**：本文是历史任务记录，其中 `confirm` 帧、
> `consumeApproval`、审批 digest/nonce 和 `cp_confirm` 已删除。当前机器人契约见
> [`docs/ARCHITECTURE.md`](../../ARCHITECTURE.md) 与
> [`docs/DEVICE-ADAPTERS.md`](../../DEVICE-ADAPTERS.md)；不得按本文恢复审批链。

日期：2026-11-26
状态：**in_progress（2026-11-27 host-side 已对齐；Ayxi 固件协议层与真实设备验收待完成）**
架构来源：`docs/ARCHITECTURE.md`
首个验收场景：Cardputer 完整交互回合

## 固定决策

- 一个核心 + 多种设备 profile；Cortico 唯一决策中心。
- Cardputer ADV、浏览器 Live2D、MicroDuck 用主机侧模型；PC/服务器用本机模型。
- SSH 只管管理面；应用数据走 HTTPS/WSS。
- 通知、TTS、工具执行最低 **L2** 证据；新增 `notice_ack`、`playback_ack`、`action_result`。
- `delta`/`phase`/`confirm`/`notice` 默认只发发起设备；只有明确非敏感的状态通知可广播。
- 在线不等于送达；前台设备 L2 回执才算送达；敏感操作仍需人为确认。
- 审批绑定规范化动作摘要、参数、目标、有效期、一次性 nonce；高风险动作每次确认，禁止永久。
- 首轮验收 10/10 回合；预热后 30 轮，`audio_end`→`transcript_final` p95 ≤ 2 s，`transcript_final`→首个片段 p95 ≤ 2 s；断线 10 s 内恢复；批准后重放拒绝；TTS 有完成回执并至少现场听一次。

## 范围

允许修改：

- `packages/cortico-world-cardputer/src/`：audience、L2 回执、审批摘要/nonce、高风险策略；
- `packages/cortico-world-cardputer/CORE.md`：实现细节同步；
- `D:\11\Projects\Ayxi\m5`：只改与主机协议及回执配套的协议层，不动无关固件/UI/硬件代码；
- `tests`/conformance：以 mock 桥为线级参照，真实设备为验收权威。

不在范围：

- 浏览器 Live2D、PC/服务器本地模型、MicroDuck 运动控制的重新设计；
- Tauri Host（已移除）；
- 无关固件清理、模型选型、TTS/ASR 服务改造；
- 生产部署。

## 验收

1. 真实 Cardputer 连续 10/10 回合，无重复执行/播放。
2. 30 轮 p95 指标达标。
3. 断线 10 s 内恢复。
4. 批准后重放必须被拒绝。
5. `notice_ack`、`playback_ack`、工具 `action_result` 均带关联 ID；副作用有回读。
6. 至少一次现场确认屏幕显示和扬声器出声。

## 证据

- 主机侧事件日志、设备侧 ack、correlationId/requestId/digest/nonce；
- 性能测量原始数据；
- 现场录音/录像或操作者签字；
- mock 桥结果只能作为线级回归，不作为真实设备证据。

## 2026-11-27 进展

Host-side 已实现：

- `hub.js`：`origin` 受众；`notice_ack`/`playback_ack`/`action_result` 等待与事实；`consumeApproval` 一次性 nonce/重放拒绝；高风险动作禁止 3/4。
- `session.js`：新回执帧解析、`notice` id、`confirm` action/digest/nonce/options、`audio_start/audio_end` 带 playback id。
- `action.js`：规范化动作摘要、SHA-256 digest、nonce、高风险判定。
- `world.js`：`cp_notify` 等待 L2、`cp_confirm` 接收 action、`cp_speak` 等待 playback_ack。
- 配置：`noticeAckTimeoutMs`、`playbackAckTimeoutMs`、`actionResultTimeoutMs`。

未完成：

- Ayxi 固件协议层（当前工作区权限不允许写入 `D:\11\Projects\Ayxi\m5`；需要把该目录加入工作区或切到允许 Bash/Write 的模式）。
- 执行端实际调用 `consumeApproval` 的接线。
- mock 桥与真实设备 conformance。
- 10/10、30 轮 p95、10 s 重连、现场听声验收。

## 回滚

- Cardputer 包保持冻结草稿；未达验收前不宣称生产可用。
- 固件改动可按协议版本回退；旧方言只作为联调参考，不再作为主机侧默认。
