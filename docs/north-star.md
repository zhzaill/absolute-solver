# Absolute Solver North Star

状态：2026-11-27 World 产品边界。架构、契约、实现边界和完成证据以 [`ARCHITECTURE.md`](ARCHITECTURE.md) 为唯一正典。

Absolute Solver 对 Coo 的产品形态是 **World**：`cortico-world-absolute-solver` 是安装/启用单位，持有 hub、传输与 Coo 接线。`absolute-solver-core` 是内部复用的便携引擎，把会话、回执、审批、受众、媒体和服务发现逐步统一成契约与可复现机制。

```text
Cortico / Persona          大脑：决策、记忆、人格
        │
cortico-world-absolute-solver    World：hub、传输、工具、网页、配置、事实
  ├─ profiles/cardputer、profiles/web
  └─ absolute-solver-core       内部引擎：契约、机制、可复现工具

MicroDuck / xuegeros World      各自保留 robotd / KISS 安全层，可共享 core
```

Cardputer 的完整交互回合是**基座的第一次真机集成测试**：掌机说话/打字 → 主机侧 ASR → Cortico 决策并流式回答 → 掌机显示 → 掌机按键审批 → 执行回读 → TTS 出声 → 设备 L2 回执。以后接入的消费者复用这套语义。

## 产品边界

- **大脑决定意图，基座执行契约。** Cortico/Persona 管决策、记忆、人格、工具选择和受众意图；基座校验会话、许可和证据，按确定规则路由；消费者负责能力适配与 I/O。
- **六块公共语义归基座。** 会话/协议、幂等/回执、审批、路由/受众、媒体、目录/发现不能由某个 World 各自重新定义。实现分阶段上提，不把目标归属写成已经迁移完成。
- **World 依赖 core。** core 不 import Cortico、不 import 任何 World、不触碰具体硬件；Cardputer 方言、caps 和设备 UI 属于 Absolute Solver World 的 profile。旧 Cardputer 包仅为兼容壳。
- **模型位置按 profile 决定。** Cardputer、浏览器 Live2D、MicroDuck 用主机侧模型；PC/服务器跑本机模型并由该主机上的 Cortico 决策。
- **SSH 是管理面。** 登录、部署、隧道、服务控制、主机身份校验；实时对话、音频、审批数据走 HTTPS/WSS。
- **完成证据分级。** 在线只表示连接可达；通知、TTS、工具执行至少需要 L2（设备/执行端确认），不能拿 `sent` 或 SSH 退出码冒充“已显示/已播放/已执行”。
- **默认只回发起设备。** 敏感回复、审批、TTS、工具结果不广播；只有明确标记为非敏感的公开状态通知才允许广播。
- **网页是可插拔传输/消费者。** 保留 Coo 原页面、服务目录和访问许可能力，不另造渲染器；网页不定义项目身份。Rust Hub 是 legacy 实现。

## 便携验收

1. **零环境依赖。** Node 22+；独立包可单独安装、单独测试，不依赖 Cortico、任何 World 或具体硬件。
2. **能自证。** 有 conformance harness 和 doctor；假设备明确自报 `simulated`，模拟回执与真机 L2 证据分开。
3. **能独立演示。** 一条命令拉起基座与假设备，走完 `hello → message → delta → confirm → receipt`，不要求服务器、Coo、TTS 或 ASR 在线。

第一刀将 Cardputer 中的协议、会话和审批相关模块上提到 `packages/absolute-solver-core`。其余公共机制继续按上述边界迁移；消费者能保持薄，才说明基座边界成立。

对外验收单位是 World：归档安装到仓库外，加载 definition/create/start，并经真实回环传输走完同一五步闭环。core 独立自检保留为内部引擎门槛；组合归档通过不代表 registry 发布、真实 Coo UI 安装或真机验收。

## 目标体验

```text
操作者在设备上发起对话
→ Cortico 决策
→ 应用通道（WSS/HTTPS）把回答、阶段和审批送到发起设备
→ 设备显示/播放并回 L2 回执
→ 高风险动作每次确认，许可绑定具体动作摘要
→ 执行端回传带关联 ID 的结果，有副作用时回读状态
```

## 不变量

1. **Cortico owns decisions.** 设备 profile 和 World 只提供能力、事实和执行；不替 Persona 决定。
2. **三层明确，共用基座。** 大脑、基座、消费者各有边界；profile 只描述能力与部署，不拥有公共协议语义。
3. **模型位置按 profile.** 终端设备用主机侧模型；PC/服务器可用本机模型；不要求所有设备本地跑 LLM。
4. **SSH 管管理，HTTPS/WSS 管应用.** 不再把 SSH 当实时应用数据通道。
5. **在线不等于授权，也不等于投影成功.** 连接可达是 L1；完成至少 L2。
6. **回执必须可关联.** 通知、播放、工具执行都有 correlation ID；有副作用的操作必须回读。
7. **审批绑定动作.** 许可绑定规范化动作摘要、目标、有效期和一次性 nonce；高风险动作每次确认，禁止永久放行。

## 反目标

- 要求 Cardputer/浏览器本地跑 ASR/TTS/LLM。
- 把 SSH 当唯一传输或唯一权限模型。
- 把 `sent` 计数、SSH 退出码、mock 桥说成“设备已显示/已播放/已执行”。
- 把一轮回复广播给所有在线设备，把“在线”当“有人在场”。
- 用调用方自定义的字符串 key 永久放行高风险动作。
- 为某个设备单独造第二套决策、协议或验收标准。

## 决策测试

一个改动只有在能用下面这句话说清时才算对齐：

> 大脑决定意图，Absolute Solver 提供独立可验证的契约与机制，消费者接入并给出可关联的完成证据；新增消费者只增加适配，不复制公共语义。

具体模块归属、profile、证据级别、受众规则、审批摘要和首轮集成指标见 [`ARCHITECTURE.md`](ARCHITECTURE.md)。
