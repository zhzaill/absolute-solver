# calls.test.mjs · 调用记录回归

在独立工作树根运行 `node --test packages/cortico-world-remote/test/calls.test.mjs`。Node 22+、已安装的 ws 与同目录 helpers；使用回环临时网关、假宿主和测试客户端，不读取 Coo 配置，不写盘；测试收尾关闭网关。退出 0 且五项通过，覆盖关联、失败、重连重送、关停、超时/取消后的迟到、伪造回复、容量和隐私。不是 Coo 页面、SDK、事件恢复或硬件验收。完整网关联测用 `node --test packages/cortico-world-remote/test/*.test.mjs packages/remote-world-client/test/*.test.mjs`，先构建 SDK。
