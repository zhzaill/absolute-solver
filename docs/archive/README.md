# docs/archive — 被取代的设计文档

归档日期：2026-11-26
原因：`docs/ARCHITECTURE.md` 成为唯一架构正典；以下文档中的目标、传输分层、模型位置或验收口径与正典冲突，保留原文只作历史参考，不再作为实现或验收依据。

## 已归档

| 文档 | 原用途 | 取代者 |
|---|---|---|
| `SOLVER_CONSTITUTION.md` | 旧宪法（每台设备本地 ASR/TTS/LLM、SSH 唯一传输） | `docs/ARCHITECTURE.md` |
| `ABSOLUTE_SOLVER_REQUIREMENTS_AND_IMPLEMENTATION.md` | 旧需求与实现说明 | `docs/ARCHITECTURE.md` + `docs/tasks/` |
| `PROJECT_LANDSCAPE.md` | 旧项目全景与数据流 | `docs/ARCHITECTURE.md` |
| `REQUIREMENTS_INDEX.md` | 旧需求索引 | `docs/ARCHITECTURE.md` |
| `SOLVER_CONTENT_MAP.md` | 旧内容地图 | `docs/ARCHITECTURE.md` |
| `plans/` | 历史计划 | `docs/tasks/` 保留决策与验收记录 |

## 不归档

- `docs/tasks/`：决策与验收记录，保留。
- `docs/north-star.md`：已更新为产品目标，并指向 `docs/ARCHITECTURE.md`。
- `docs/protocol.md`：Rust Hub 线协议 v1，仍然有效。
- `docs/EXPERIENCE_LEDGER.md`：经验记录。
- `docs/ABSOLUTE_SOLVER_CURRENT_STATE.md`：状态快照，保留为记录。

归档文件只读；不要在其中继续追加新设计。
