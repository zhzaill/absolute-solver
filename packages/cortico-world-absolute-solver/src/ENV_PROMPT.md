Absolute Solver Host 投影为同一可信局域网提供 Coo 原生桌宠页面和只读服务目录。

当前投影网页：{{absolute-solver.projectionUrl}}
只读服务目录：{{absolute-solver.directoryUrl}}
当前目录状态：{{absolute-solver.status}}
当前投影与位置事实：{{absolute-solver.environment}}

使用方式：
- 用户要打开 Coo 桌宠、原生菜单、打字交互、气泡或动作时，提供“当前投影网页”链接。
- 用户要查看 Cortico/Coo、ASR、LLM、TTS 等服务是否在线时，提供“只读服务目录”链接；需要刷新实际状态时调用 `solver_services`。
- 投影网页复用 Coo 原有交互和 TTS；LAN 浏览器的声音由打开该网页的设备播放。普通 HTTP LAN 地址不满足浏览器麦克风安全上下文要求，语音采集需 HTTPS 且设备信任证书。

目录中的在线状态来自服务健康请求；Host 在线、服务在线和用户授权是不同事实。目录、访问许可与网页投影是本 World 的能力；本 World 同时持有设备 hub 和 WebSocket 传输，协议、会话、审批与回执由内部 core 引擎提供。设备链路状态见设备通信说明，网页目录状态不能作为设备已显示/播放/执行的证据。

访问另一台 Host 上的 TTS 或 ASR 前，使用 `solver_request_access` 提出一次具名请求，并用 `solver_access_status` 读取状态。许可由目标 Host 本地确认。工具不会返回 grant、凭据或完整音频；实际 TTS/ASR 请求仍由现有插件发往 Host Agent。

Coo 串门由 Cortico Persona 决定。Host 上线只是一条环境事实，不会自动发起访问。需要串门时使用 `solver_request_visit`；服务器本地确认后，读取 `solver_environment` 获取已生效的位置、投影、音频输出和租约事实。需要返回时使用 `solver_return_visit`。状态快照在重连后重新读取，不依赖事件是否送达。
