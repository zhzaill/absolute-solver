# LLM 控制机器的 World 框架（已被取代）

> **已废止，不再作为运行契约。** 本文的通用 broker、observe / evaluate、
> observation/v1、审批闭环和同步回读模型已被
> [`2026-12-06-three-timelines-executable-cleanup.md`](2026-12-06-three-timelines-executable-cleanup.md)
> 取代。现行实现只保留意图级工具与有界语义事件，请勿按本文接入。

- 日期：2026-12-02。
- 状态：本地可运行候选实现；复用现有 Absolute Solver / Microduck 候选代码，补齐 observation/v1、固定技能合同、目标条件评估和工具闭环。未发布/部署、未调用模型或连接机器人；真机动作仍关闭。
- 目标：让 Cortico/LLM 以可验证的意图调用身体技能，由设备安全层执行，并把真实反馈带回下一轮决策。
- 决策边界：本文给出候选分层，不替用户确定首个技能、硬件前置条件、真机开放时间或最终状态字段。

## 1. 总体框架

```mermaid
flowchart LR
    U[用户目标] --> B[Cortico / Persona / LLM<br/>理解目标、选择技能、解释结果、决定是否重规划]
    B -->|查询能力与当前事实| W[Absolute Solver World<br/>工具入口、Host 路由、适配器生命周期、事实与事件]
    B -->|结构化技能请求| W
    W --> C[absolute-solver-core<br/>参数规范化、request 幂等、correlation、审批消费、回执关联]
    C --> A[Microduck host adapter<br/>将通用调用翻译到现有 md_* 后端]
    A --> K[KISS 执行与安全仲裁<br/>设备身份、反馈新鲜度、控制租约、手柄优先、停止路径]
    K --> R[robotd / Microduck<br/>现有策略循环与舵机控制]
    R -->|源序号、姿态/关节反馈、策略与控制状态| K
    K -->|同一原 task 的可核验回执| A
    A --> C
    C --> W
    W -->|确认的终态事件/按需查询| B
    B -->|未完成、失败或未知时重新观察/规划| W
    B -.->|用户回复| T[现有 Coo / TTS World]
```

**控制分工：** LLM 决定目标和已声明技能的选择；Absolute Solver 提供路由、调用契约、审批与回执关联；Microduck 适配器做协议翻译；KISS/板端保留实时仲裁、租约、平衡策略和安全停止。LLM 不输出 50 Hz 关节目标，也不凭自己的工具调用文本宣布物理成功。

## 2. 一次闭环

```mermaid
sequenceDiagram
    participant U as 用户
    participant L as Cortico / LLM
    participant W as Absolute Solver World
    participant C as core broker
    participant K as Microduck adapter / KISS
    participant R as robotd / 身体

    U->>L: 提出目标
    L->>W: solver_device_query
    W->>K: 读取设备描述、可用技能和状态新鲜度
    K-->>W: 能力/当前可用性/证据来源
    W-->>L: 返回事实；不把 supported 等同于可执行
    L->>W: solver_device_invoke(技能、参数、依据的观察、mode)
    W->>C: 固定 device/request/correlation 与规范化参数
    C->>K: 原请求只调用一次
    K->>K: 本地检查会话、反馈龄、策略、控制权和技能前置条件
    alt 仅 read/shadow 或 physical 尚未获准
        K-->>C: 拒绝/影子受理/任务号；标注 physical 与 simulated
    else 未来通过单独验收并取得一次性许可
        C->>C: 消费绑定该动作的审批 nonce
        C->>K: 转发同一请求与审批事实
        K->>R: 通过受租约约束的正式控制入口下发技能目标
        R-->>K: 实际状态与源序号
        K-->>C: 同一 task 的执行/停止/终态证据
    end
    C-->>W: 原 request/task/correlation 的回执
    W-->>L: 工具结果或确认终态事件
    L->>W: 必要时 status / cancel / 重新 observe
    L-->>U: 只陈述回执和观测支持的结果
```

`accepted` 只代表已受理；`settled` 只代表该执行任务结束。是否满足用户目标要由明确的终止条件和反馈证据另行判断。取消受理不等于已停，缺少新鲜停止证据时必须保持 `stop_unconfirmed` 或 `unknown`，不得重试成第二个动作。

## 3. 新旧组件复用表

| 责任 | 直接复用 | 新建/补齐内容 | 明确不复制 |
|---|---|---|---|
| World 产品与生命周期 | `cortico-world-absolute-solver` 的 definition/create/start/stop、`DeviceAdapterRegistry`、`adapterModules` | 仅在现有调用边界上补齐身体技能及状态表达 | 第二个 Hub、第二套设备发现、第二个 World 级事件泵 |
| 请求与安全通用机制 | `absolute-solver-core/devices` 的 `DeviceRequestBroker`、请求去重、三 ID 关联、physical 一次性审批消费、unknown 语义 | 对通用 request/result 增加兼容性契约时另行版本化 | 在 Microduck 包里重写审批、幂等、correlation 或动作 broker |
| Cortico 工具入口 | `solver_device_query/invoke/status/cancel/confirm`；现有 `solver_devices` 能力查询 | 把 LLM 可用工具描述成“查询事实→调用已声明技能→检查原任务回执” | 新建一套 `robot_*` 工具来绕过已有 broker |
| Microduck 兼容 | `cortico-world-microduck/adapter` 公共出口；既有 `md_observe`、`md_repertoire`、`md_task_start/status/cancel` 和单设备 owner guard | 把已存在的固定演示能力逐步映射为有边界的技能，不把它扩写成通用运动能力 | 复制现有遥测解析、TTS、视觉事件泵或另开 SSH 舵机控制链 |
| 实时身体执行 | KISS / robotd 的设备身份、策略控制、手柄仲裁、租约和实测反馈 | 为每个技能明确前置、超时、停止与回读要求 | 在 Solver/LLM 里实现实时平衡或直接生成关节命令 |
| 语音与表现 | Coo 原生 TTS/音频链与各自回执 | 通过任务/turn 关联组织动作结果与语音 | 把 TTS 成功当成身体动作成功，或重建第二个桌宠 renderer |
| 训练资产 | Microduck 现有 PPO / MuJoCo / 模型合同、配置快照和导出 provenance | 让技能引用可追溯策略版本，并将执行结果关联到训练样本 | 把 World 当训练器，或把无 provenance 的 ONNX 当成可部署技能 |

既有候选实现已在工作树中，但不是已部署事实：Solver World 0.4.2 / core 0.1.1、Microduck adapter 0.1.1；Microduck adapter 当前 `read/shadow` 范围，直接拒绝 `physical`。本框架不改变这些状态。

## 4. 技能与观察的契约草图

Adapter descriptor 负责设备和 capability 的粗粒度可用性；固定技能通过可选 `skillContract` 声明参数、前置、时限、停止和完成证据，不把 Microduck 特有字段塞进 core 或 wire-v1。

```json
{
  "deviceId": "microduck-01",
  "capability": "motion.head.look",
  "supported": true,
  "available": false,
  "modes": ["shadow"],
  "reason": "physical_acceptance_not_run",
  "skillContract": {
    "parameters": "由已验证的技能配置定义；禁止任意关节目标",
    "preconditions": "策略/姿态/控制权/新鲜反馈由执行端核验",
    "maxDurationMs": "技能配置上限",
    "stop": "租约撤销后由执行端走已验证停止路径",
    "completionEvidence": "同设备会话下的新鲜反馈与技能判据"
  }
}
```

上例说明字段角色。当前 Microduck adapter 为现有 `look_left_and_center` 暴露固定参数的 shadow skill contract；它不是可用于真机的技能，也不代表已验证真实策略/硬件前置。

闭环结果需区分两件事：

1. **执行事实**：`requestId / correlationId / taskId`、设备会话、模式、原始状态、confirmed/terminal、physical/simulated、源反馈序号/时间、停止是否确认。
2. **目标判定**：`achieved / not_achieved / unknown`、对应的目标条件、引用的执行/观察证据。执行器提供事实，不把用户目标的语义判断伪装成驱动回执。

已实现 `observation/v1`：只读请求结果绑定 observation ID、原 request/correlation、adapter session、采集时间、源序号、新鲜度、模拟标记、来源及结构化 `facts`。重复读请求返回原 observation，不刷新采样时间。目标 evaluator 只接受显式 `facts.*` 路径和受限标量比较；缺少新鲜度/会话、旧会话或过期 observation 返回 unknown。执行 `ok/terminal` 与 `goalOutcome` 分开，目标结论引用 observation 和条件证据。旧返回字段、`md_*` 及 wire-v1 均保持兼容。

### 已落地的闭环切片

`DeviceRequestBroker` 对所有请求结果维持 `goalOutcome` v1；不采信适配器回执中的目标结论。新增只读观察和受限条件 evaluator，后者不改写执行成功字段。World 提供 `solver_device_observe` 与 `solver_device_evaluate`，Microduck 描述中带 adapter session 和固定 shadow skill contract。工具提示明确 query→observe→invoke→status/cancel→observe/evaluate 的分步闭环，并保留 unknown/重规划语义。

验收：Solver 全仓 `npm test` 90/90、Microduck World `npm test` 46/46；`npm run test:pack -- --microduck=../microduck-rl-official/tools/coo-world-microduck` 通过，包含 core 归档 50 项测试、仓库外组合归档安装及 Microduck query→shadow→cancel→observe→evaluate 关联。以上均为本机/离线模拟与软件契约证据；没有连接机器人，不代表 Coo 现场加载、真实遥测验收或真机动作。工作树其他既有修改均保留。

## 5. 本次范围与未决门槛

### 可立即沿用的阶段

1. 在离线测试里通过 Absolute Solver 注册 Microduck adapter，只做 `query/read/shadow`；验证同 request 重试不重做，原 task/correlation 保持一致，事件只有从原任务观察到 confirmed terminal 才产生。
2. 让 LLM 按“先查询、再请求单个已声明技能、后检查同一原任务”的工具节奏运行；执行策略仍完全由 KISS/robotd 持有。
3. 使用新鲜度、设备会话、源序号和 `simulated/physical` 事实区分“身体遥测真实”与“动作只是影子”，避免将真实观测误标为真实动作。
4. 在 Shadow 中测试反馈延迟/断流、请求重复、旧任务、适配器重启、取消但未确认停、手动控制权抢占和目标未满足；未知结果不自动重试。

### 另行决定/验收，当前不开放

- 首个正式技能究竟是头部转向、站稳、起身还是其他；不能从已有 demo 泛化。
- 可用的反馈字段、时钟对齐和 stale 阈值；必须依据设备合同与测量，而不是由 LLM 猜测。
- 控制租约接口、人工接管后旧任务如何失效、取消后的硬件停止证明。
- `physical` 工具何时开放。至少需要当前设备身份/固件、有效认证、新鲜遥测、执行端一次性许可、已验证租约及独立真机验收；当前候选仍拒绝物理执行。
- 终态是由按需 status、Coo 自然事件、还是未来持久化任务订阅驱动。现有 World 没有自动轮询或持久补投，不在这里偷偷新增。
- 跨重启幂等、事件补投、多设备并发和持久日志迁移；目前机制主要是进程内的。

## 6. 分步实现和验收

| 阶段 | 交付 | 验收，不声称超出证据的能力 |
|---|---|---|
| A. 契约对齐 | 技能描述、观察时间轴、执行回执与目标判定的版本化 schema；保留旧字段 | 单元测试覆盖缺字段、旧会话、stale、未知和模拟/物理标记冲突 |
| B. 影子闭环 | 用现有 Solver broker 与 Microduck adapter 跑 query→shadow invoke→status/cancel→confirmed terminal | 离线/影子测试；验证 request 幂等、三 ID、owner 唯一和故障路径；报告明确标 simulated |
| C. 受控观察 | 关联任务前后的真实只读遥测，不发送动作写入 | 设备身份、新鲜度、源时间/序号、缺帧和字段有效性经只读验收 |
| D. 单技能物理试验 | 只对单个独立签收的技能启用一次性物理请求 | 单独授权、支撑/幅度/时限/抢占/断流/停止回读；不以影子或训练回放代替 |
| E. 训练反馈闭环 | 关联失败窗口、人工纠正、模型/策略合同与重训产物 | 训练数据区分 sim/shadow/physical，并可追溯策略、配置和硬件；分开报告验证集与真机结果 |

先做 A/B；C/D/E 不因文档通过自动启动。实现期间沿用当前候选仓库和公开包边界，发布、现场加载、模型启用、SSH/真机写入另行确认。

## 7. 代码落点

- 通用设备请求及审批：`packages/absolute-solver-core/src/devices.js`
- World 适配器注册、生命周期与结果投递：`packages/cortico-world-absolute-solver/src/adapters.js`、`src/adapter-tools.js`、`src/world.js`
- 公共接入契约：`docs/DEVICE-ADAPTERS.md`
- Microduck 适配实现：Microduck 仓库 `tools/coo-world-microduck/src/adapter.js`，公开入口 `cortico-world-microduck/adapter`
- Microduck 身体状态/事件及独立兼容入口：Microduck 仓库 `tools/coo-world-microduck/src/world.js`
- 训练与导出：独立 Microduck Training Studio / `microduck-rl-official`，不并入 Solver runtime。
