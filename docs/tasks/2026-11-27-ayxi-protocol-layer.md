# Ayxi 固件协议层对齐

日期：2026-11-27
状态：**blocked（目标目录不在当前工作区权限内）**
架构来源：`docs/ARCHITECTURE.md`
主机侧实现：`packages/cortico-world-cardputer/src/`

## 目标

在 `D:\11\Projects\Ayxi\m5` 增加一个**只做协议编解码**的层，不改 UI、硬件、音频驱动和现有 HTTP 逻辑之外的无关代码。传输层（WebSocket 客户端）由后续接线，协议层只负责：

- 设备 → 主机：`hello`、`message`、`confirm`、`audio_start`、`audio_end`、`audio_cancel`、`notice_ack`、`playback_ack`、`action_result`、`ping`。
- 主机 → 设备：`welcome`、`ack`、`error`、`pong`、`delta`、`phase`、`round_end`、`abort`、`notice`、`confirm`、`audio_start`、`audio_end`、`transcript_final`。
- 帧上限 4096 B；设备帧全部带 `type`；主机流式帧带 `t`。
- 不截断/替换 UTF-8。

## 建议文件

```text
src/protocol/cardputer_protocol.h
src/protocol/cardputer_protocol.cpp
src/protocol/README.md
```

## C++ API

```cpp
namespace cardputer_protocol {
constexpr int kProtocolVersion = 1;
constexpr size_t kMaxFrameBytes = 4096;

struct Hello {
  String token;
  String deviceId;
  String deviceKind = "cardputer-adv";
  String fw = "0.1.0";
  int maxFrameBytes = 4096;
};

bool parseFrame(const String& raw, Incoming& out, String& error);

String buildHello(const Hello& hello, const std::vector<String>& caps);
String buildMessage(const String& id, const String& text, const String& mode = "interrupt");
String buildConfirm(const String& id, const String& requestId, int choice);
String buildNoticeAck(const String& id, long long displayedAt);
String buildPlaybackAck(const String& id, long long startedAt, long long finishedAt, long long bytes);
String buildActionResult(const String& correlationId, bool ok, const String& readbackJson = "{}", const String& detail = "");
String buildPing(const String& id = "");
String buildAudioStart(const String& id, int sampleRate = 16000);
String buildAudioEnd(const String& id);
String buildAudioCancel(const String& id);
}
```

`Incoming` 至少保留：`type/stream/streamKind`、`id`、`ok/error/code/message`、`text/mode`、`requestId/actionJson/digest/nonce/expiresAt/optionsJson`、`state/round/runningJson/enteredAt`、`id/bytes/startedAt/finishedAt`、`correlationId/readbackJson`。

## 必做回执

- 收到 `notice` 且已渲染 → 发 `notice_ack {type,id,displayedAt}`。
- 收到 `audio_start`/`audio_end` 且实际播放完成 → 发 `playback_ack {type,id,startedAt,finishedAt,bytes}`。
- 设备侧动作完成 → 发 `action_result {type,correlationId,ok,readback,detail}`。
- 没有回执就不能算 L2；主机侧 `cp_notify`/`cp_speak` 会等回执。

## 审批

- `confirm` 帧来自主机，带 `action`、`digest`、`nonce`、`expiresAt`、`options`。
- 设备屏显示 `action.summary`、`action.target`、`digest` 短码和实际参数。
- 高风险（`risk != read`）只显示 1/2；不要提供 3/4。
- 回 `{"type":"confirm","id":"...","requestId":"...","choice":1|2|3|4}`。

## 传输接线

建议用 `links2004/WebSockets` 或等价库；`platformio.ini` 只加一个 WS 依赖。接线时：

1. WiFi 连上后开 WSS/WS 到主机 `7789`；
2. 首帧 `hello`，10 s 内；
3. `welcome` 后才发业务帧；
4. 每 30 s 处理 WS ping；设备侧 75 s 静默看门狗保留；
5. 断线 10 s 内重连，重连后重新 hello；
6. UI 回调只消费解析后的 `Incoming`，不直接拼 JSON。

## 阻塞

当前工作区只允许写 `D:\11\Projects\Absolute Solver`。`D:\11\Projects\Ayxi\m5` 不在允许目录内，写入被拒绝。把该目录加入工作区或切到允许写入的模式后，按本卡创建三个文件。
