# 品牌主视觉 · 绝对求解器标记

红色绝对求解器标记（Absolute Solver mark）是本项目的**主视觉元素**。四个形态、一套几何、一个生成器。

## 唯一源头

```powershell
python tools/brand/build-solver-mark.py            # 全量重生成
python tools/brand/build-solver-mark.py --only hold    # 只重画某一个状态
```

生成器是唯一源头：几何、调色、辉光全部写在 `tools/brand/build-solver-mark.py`，SVG 与 PNG 都由它产出。**不要手改 SVG**——下一次生成会覆盖。

需要 `Python 3.11+`、`Pillow`、`numpy`（仓库本身不依赖 Python，这是构建期工具）。

## 四个形态 = 四个运行状态

形状只是外壳；每个形态报告的是 Solver 的一个**运行状态**，所以名字按功能定，不按外观定。

| 状态 | 文件键 | 结构 | 什么时候是这个状态 |
|---|---|---|---|
| 静息 | `rest` | 三叉 · 六边形节点 | 在场但没在跑：`phase = idle`，没有工具在飞 |
| 求解 | `solve` | 徽章 · 轨道网 | 模型在推理、还没有对外动作：`phase = thinking` 且 `running[]` 为空 |
| 派发 | `dispatch` | 三叉 · 圆节点 + 外向箭头 | 意图已交给设备、设备在动：`running[]` 非空 |
| 驻止 | `hold` | 徽章 · 四块夹板 | 停止 / 取消 / 工具报错 / 设备掉线：动作被扣住 |

命名规则：**对外动作 → 三角（三叉）；内部变化 → 圆（徽章）**。所以看形状就知道是"系统在跟外界打交道"还是"系统在自己里面变化"，不用读字。

两个三叉共用骨架（`R_CENTRE = 86`、`R_SAT = 62`、`ORBIT = 185`、背景线框 `WIRE_R = 148`），两个徽章共用外环（`MED_R = 228`），所以四态可以互相淡入淡出而不跳框。

> 之前按外形起的名字（施加大量力 / 基础模式 / 修复 / 旋转）作废：它们描述不了状态机的任何一个事件。

## 调色

| 名称 | 值 | 用途 |
|---|---|---|
| `HOT` | `#FFF8F5` | 每条笔画的过曝白热核心 |
| `RED_BRIGHT` | `#FF6852` | 贴边红晕 |
| `RED_MID` | `#E8201A` | 中距离辉光 |
| `RED_DEEP` | `#80040A` | 远距离红雾 |
| `RED_HAZE` | `#3A0006` | 最外层氛围 |
| 底板 | `#1A0204 → #000000` | 图标底板径向渐变 |

渲染规则只有一条：**笔画要么被过曝成白，要么是红；不出中间灰**。所以每一层都先叠加发光、再过色调映射（`1 - e^-x`），最后把白热核心以 screen 合成到最上层。

## 资产清单

| 文件 | 用途 |
|---|---|
| `assets/brand/absolute-solver.svg` | 主标记，透明底，512 |
| `assets/brand/absolute-solver-icon.svg` | 应用图标，黑底板圆角 112 |
| `assets/brand/absolute-solver-icon-maskable.svg` | maskable 图标，满幅底板 + 图形缩到 72% 安全区 |
| `assets/brand/absolute-solver-live.svg` | 四态循环动画（内联 CSS，16 s 一轮：每态淡入 0.96 s、保持、淡出，态间留 0.16 s 全黑；四态全部自转，徽章内部逐层错位旋转） |
| `assets/brand/states/solver-*.svg` | 四个形态各自独立 |
| `assets/brand/png/*.png` | 32/64/128/256/512 图标 + 180 iOS 图标 + 1024 透明主标记（`.gitignore` 已为 `assets/brand/png/` 开例外） |
| `assets/brand/preview.html` | 全部资产的预览页（含调色板） |

项目内接线：`tools/face/icon.svg`、`tools/face/icon-maskable.svg`、`tools/face/apple-touch-icon.png` 是上述三个产物的拷贝（`index.html` / `figure.html` 的 `apple-touch-icon` 指向 PNG，因为 iOS 不接受 SVG 主屏图标），`tools/face/manifest.webmanifest` 以 `any` / `maskable` 分别引用两个 SVG。改图标时**重新生成后再拷贝这三份**。

## 几何标定

圆环形态的环带半径来自开源复刻工程 `tan-o/AbsoluteSolver` 提供的 1000×1000 蒙版（`IconEdit` / `IconRotate`），按 `MED_R = 228` 归一化。三叉的节点比例来自参考帧连通域测量：中心节点亮核宽 ≈ 88 px、卫星 ≈ 48 px（含过曝，比真实几何大），按外径折算后代码取 `86 : 62`，卫星轨道半径取 `185`。

设计空间固定为 512×512，四态共用，因此动画不需要重新取景。

## 验证

```powershell
python tools/brand/build-solver-mark.py
# 浏览器打开预览页，确认四态与动画
start assets/brand/preview.html
```

浏览器端的 SVG 用 `mix-blend-mode: screen` 叠发光层，与 PNG 的加色管线近似但不完全相同；两者不要求逐像素一致，只要求同一套几何与色阶。

## 动画模型

四态**都会自转**，两个徽章额外做**分层错位旋转**：徽章被切成若干同心层，每层独立转动，速度与方向都不同，所以层与层之间会持续错位。

| 层 | 出现于 | 内容 | 周期 / 方向 |
|---|---|---|---|
| `.turn` | 静息 / 派发 | 三叉整体（绕中心节点 256,302） | 34 s 顺时针 |
| `.la` | 求解 / 驻止 | 徽章外齿圈与内衬细线 | 40 s 顺时针 |
| `.lb` | 求解 / 驻止 | 白色宽环与两侧环棱 | 66 s 逆时针 |
| `.lc` | 求解 / 驻止 | 内缘细线 + 细齿圈 | 30 s 顺时针 |
| `.ld` | 驻止 | 四块夹板 | 19 s 逆时针 |
| `.orb1`–`.orb4` | 求解 | 四条轨道椭圆，各自转速与方向 | 26 / 38 / 50 / 64 s 交替 |
| `.le` | 求解 / 驻止 | 中心六边形 | 150 s 顺时针 |

三叉绕自身中心节点转时扫过的半径约 247，超出画框下沿，所以动画外层加了一个 `scale(.86)` 的舞台组统一内缩；静止图标不受影响。

层类名由生成器里的 `Emitter(cls=...)` 给出，栅格后端忽略它——同一份几何既出静态图，也出分层动画。
## 怎么用

### 运行时状态机

一个前端小状态机（纯 CSS 类切换，约 20 行），输入是已有的运行期信号：

| 优先级 | 条件 | 形态 |
|---|---|---|
| 1 | 收到 `robot_stop` 回执 / 工具报错 / 设备掉线 | 驻止 `hold`，2.5 s 后回落 |
| 2 | `running[]` 非空 | 派发 `dispatch` |
| 3 | `phase.state === 'thinking'` | 求解 `solve` |
| 4 | 其余（`idle`） | 静息 `rest` |

信号源：World 的 `onRunPhase({state, round, running})`（`packages/cortico-world-absolute-solver/src/runtime.js:309`）、`absolute-solver.robot-event`（started / completed / stopped）、presence 掉线事件。

### 放在哪

| 位置 | 形态 | 尺寸 | 说明 |
|---|---|---|---|
| `/face` 对话页顶栏 `.brand` | 四态切换 | 28 px | 现在那里是一个 6 px 圆点（`tools/face/face.css:50`）；换成标记后，状态变化即"大脑活动"的可视化 |
| `/figure` 人物页左上 | 四态切换 | 44 px | 人物页一个按键都没有，这枚标记是唯一能说话的地方 |
| Coo panel / 网页投影 / favicon | 固定 `rest` | 32 px 起 | 静态资产，不跑动画 |
| 演示 / 宣传 | `absolute-solver-live.svg` | 任意 | 四态完整循环，只是展示用 |

### 运行时的加载策略

| 方案 | 代价 | 适用 |
|---|---|---|
| 只加载 `absolute-solver-live.svg` | 440 KB raw / **36 KB gzip**，一条请求，四态都在里面 | 投影页、桌宠面板这类常驻页面 |
| 加载当前态的单个 SVG，切换时再取 | 单态 24–195 KB raw / **3–16 KB gzip** | 想在切换时做交叉淡入、或某态根本用不到 |
| 只用 PNG | 2–119 KB | 静态图标位，不需要动 |

实测 gzip 压缩比 7–13 倍（路径数据重复度高），所以 **440 KB 的动画文件实际只有 36 KB 过网**；不必为体积做精简版。

切换动效建议：旧态 160 ms 淡出、新态 240 ms 淡入并从 `scale(.94)` 回弹到 1；`hold` 额外叠一次 0.8 s 的白环冲击，因为那是安全状态，值得比别的状态更醒目。

### 已接线（2026-12-11）

上面那张表已落地，不再是建议：

- **状态机**：`tools/face/face-util.js` 的 `createStateMark()`。两层 `.layer` 交叉淡入（CSS 无法对 `background-image` 做过渡，所以必须两层），`hold` 自行 2.5 s 回落 `rest`。两个页面共用同一份实现。
- **信号路径**：`tools/face-bridge.mjs` 每轮 poll 读 Coo 的 `/api/status` → `loop.phase`，映射 `running[]` 非空 → `dispatch`、`phase.state === 'idle'` → `rest`、其余 → `solve`，以 `state` 帧经 `/face/events` 下发。`onError`（TTS 失败、SSE 断线）直接推 `hold`。
- **为什么不是 `onRunPhase` 直推**：那是 World 内部回调，不进 Coo 的 `/api/events`；而 `/api/status` 已携带同一份 phase，桥本来就在轮询，所以读它，不另开通道。
- **落点**：`/face` 顶栏 28 px（替换原 6 px 圆点）、`/figure` 左上 44 px。
- **资产**：`tools/face/states/{rest,solve,dispatch,hold}.svg`，从 `assets/brand/states/` 拷贝；改图标后需重新拷贝。