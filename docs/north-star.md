# Absolute Solver North Star

状态：2026-11-27 World 产品边界。架构、契约、实现边界和完成证据以 [`ARCHITECTURE.md`](ARCHITECTURE.md) 为唯一正典。

Absolute Solver 对 Coo 的产品形态是 **World**：`cortico-world-absolute-solver` 是安装/启用单位，持有 hub、传输与 Coo 接线。`absolute-solver-core` 是内部复用的便携引擎，把会话、回执、有界事件队列、受众、媒体和服务发现逐步统一成契约与可复现机制。机器人控制遵循三条时间线：原生 50 Hz 实时控制不属于 Solver，适配器只发意图并把语义跃迁放入有界队列，LLM 只处理语义。

```text
Cortico / Persona          大脑：决策、记忆、人格
        │
cortico-world-absolute-solver    World：hub、传输、工具、网页、配置、事实
  ├─ profiles/cardputer、profiles/web
  └─ absolute-solver-core       内部引擎：契约、机制、可复现工具

MicroDuck / xuegeros World      各自保留 robotd / KISS 安全层，可共享 core
```

Cardputer 的完整交互回合是**基座的第一次真机集成测试**：掌机说话/打字 → 主机侧 ASR → Cortico 决策并流式回答 → 掌机显示 → 意图工具受理 → 语义事件与 TTS → 设备 L2 回执。以后接入的消费者复用这套语义。

## 产品边界

- **控制就是工具 + LLM。** Cortico 复用 MCP / World tools；LLM 决定调用和组合，Solver 只接线和转发原生事件，不另建规划器、工作流引擎或 Agent 程序执行框架。
- **大脑决定意图，基座执行契约。** Cortico/Persona 管决策、记忆、人格、工具选择和受众意图；基座校验会话、许可和证据，按确定规则路由；消费者负责能力适配与 I/O。
- **六块公共语义归基座。** 会话/协议、幂等/回执、有界语义事件队列、路由/受众、媒体、目录/发现不能由某个 World 各自重新定义。实现分阶段上提，不把目标归属写成已经迁移完成。
- **World 依赖 core。** core 不 import Cortico、不 import 任何 World、不触碰具体硬件；Cardputer 方言、caps 和设备 UI 属于 Absolute Solver World 的 profile。旧 Cardputer 包仅为兼容壳。
- **模型位置按 profile 决定。** Cardputer、浏览器 Live2D、MicroDuck 用主机侧模型；PC/服务器跑本机模型并由该主机上的 Cortico 决策。
- **SSH 是管理面。** 登录、部署、隧道、服务控制、主机身份校验；实时对话、音频、设备数据走 HTTPS/WSS。
- **完成证据分级。** 在线只表示连接可达；通知、TTS 至少需要 L2（设备端确认），机器人动作只以原生语义事件为准；不能拿 `sent`、`accepted` 或 SSH 退出码冒充“已显示/已播放/已执行/已到位”。
- **默认只回发起设备。** 敏感回复、TTS、工具结果不广播；只有明确标记为非敏感的公开状态通知才允许广播。
- **网页是可插拔传输/消费者。** 保留 Coo 原页面、服务目录和访问许可能力，不另造渲染器；网页不定义项目身份。Rust Hub 是 legacy 实现。

## 便携验收

1. **零环境依赖。** Node 22+；独立包可单独安装、单独测试，不依赖 Cortico、任何 World 或具体硬件。
2. **能自证。** 有 conformance harness 和 doctor；假设备明确自报 `simulated`，模拟回执与真机 L2 证据分开。
3. **能独立演示。** 一条命令拉起基座与假设备，走完 `hello → message → delta → receipt`，不要求服务器、Coo、TTS 或 ASR 在线。

第一刀将 Cardputer 中的协议和会话相关模块上提到 `packages/absolute-solver-core`。其余公共机制继续按上述边界迁移；消费者能保持薄，才说明基座边界成立。

对外验收单位是 World：归档安装到仓库外，加载 definition/create/start，并经真实回环传输走完同一五步闭环。core 独立自检保留为内部引擎门槛；组合归档通过不代表 registry 发布、真实 Coo UI 安装或真机验收。

## 目标体验

```text
操作者在设备上发起对话
→ Cortico 决策
→ 应用通道（WSS/HTTPS）把回答和阶段送到发起设备
→ 设备显示/播放并回 L2 回执
→ 需要机器人动作时，LLM 只发意图级工具调用
→ 原生系统受理并返回 taskId；开始/完成/失败只经语义事件回流
→ 机器播报与 Persona 正文分通道，谁也不冒充谁
```

## 不变量

1. **Cortico owns decisions.** 设备 profile 和 World 只提供能力、事实和执行；不替 Persona 决定。
2. **三层明确，共用基座。** 大脑、基座、消费者各有边界；profile 只描述能力与部署，不拥有公共协议语义。
3. **模型位置按 profile.** 终端设备用主机侧模型；PC/服务器可用本机模型；不要求所有设备本地跑 LLM。
4. **SSH 管管理，HTTPS/WSS 管应用.** 不再把 SSH 当实时应用数据通道。
5. **在线不等于授权，也不等于投影成功.** 连接可达是 L1；完成至少 L2。
6. **回执必须可关联.** 通知、播放和机器人事件都带关联 ID；`accepted` 只证明原生受理，完成以语义事件为准。
7. **机器人安全在原生端.** 急停、限位、租约和人工接管先于 LLM 执行；Solver 不建立第二任务表、不轮询任务、不生成关节目标。

## 反目标

- 要求 Cardputer/浏览器本地跑 ASR/TTS/LLM。
- 把 SSH 当唯一传输或唯一权限模型。
- 把 `sent` 计数、SSH 退出码、mock 桥说成“设备已显示/已播放/已执行”。
- 把一轮回复广播给所有在线设备，把“在线”当“有人在场”。
- 让 LLM 等待动作完成、轮询任务状态或通过工具返回值假装执行结果。
- 为某个设备单独造第二套决策、协议或验收标准。

## 决策测试

一个改动只有在能用下面这句话说清时才算对齐：

> 大脑决定意图，Absolute Solver 提供独立可验证的契约与机制，消费者接入并给出可关联的完成证据；新增消费者只增加适配，不复制公共语义。

具体模块归属、profile、证据级别、受众规则、机器人与首轮集成指标见 [`ARCHITECTURE.md`](ARCHITECTURE.md)。
