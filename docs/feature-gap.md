# DuskFox 功能状态

当前版本 1.6.0。离线测试与专用测试号实测范围不同，安装者应使用自己的测试号验收。

本表沿用之前的实测记录；部署和诊断是新增的，还没跑过验证。

本阶段新增历史分页、通知细分、戳一戳和表情回应代码；未运行验证。

| 能力 | 当前状态 |
|---|---|
| 私聊/群聊历史查询与双向游标分页 | 已接入原生领域、bridge、driver 和 OneBot；未实测 |
| 戳一戳发送/接收、回应添加/移除及通知 | 已接线；可用位依赖宿主，实际回执未实测 |
| 按组件升级、回滚、四卷备份与宿主状态 | 已提供 manage.sh；未运行容器验证 |
| 已鉴权只读诊断与脱敏导出 | 已实现后端接口；未新增前端按钮，未运行验证 |
| Linux 设备标识读取、预览、随机、保存、删除、备份/恢复和监督重启 | 后端已实现；临时目录与接口串接通过，实际 QQ 生效待用户验证；不含 WebUI，见 device-api.md |
| OneBot v11 HTTP、正向/反向 WebSocket、事件上报 | 框架已实现，离线测试通过 |
| WebUI 登录、状态、网络与日志 | 已实现，专用测试实例使用中 |
| 专用测试号扫码、私聊文本收发、群文本发送 | 已实机验证 |
| 好友/群资料与 UID/UIN 映射 | 已有接口，部分边界仍待实测 |
| 私聊/群图片发送 | 专用测试实例已验证基本路径 |
| AstrBot 消息回路 | 专用测试实例已验证基本路径 |
| 消息 ID 与统计跨 Fox 重启 | 已落盘；超出保留窗口的消息可能不可查询 |
| SMTP 邮件通知 | 本版新增，待用户邮箱实测 |
| 语音入站（record 段 + get_record） | 已实现，离线闭环通过；真实 QQ 未实测 |
| 语音发送 | 已实现，默认开启（QQ_BRIDGE_RECORD_SEND=0 可关闭），需要 ffmpeg |
| 文件发送 | 已实现，默认开启（QQ_BRIDGE_FILE_SEND=0 可关闭） |
| 视频与合并转发 | 尚未完成端到端实现 |

## 语音（record）说明

- 入站：原生 `pttElement` 归一化成 OneBot `record` 段，字段为 `file`（文件名）、`path`（**QQ 容器内的 RichMedia 落盘路径**）、
  `file_size`，能拿到 http 链接时才有 `url`。QQ 客户端收到语音后不一定已把音频落盘，`get_record` 会先触发一次下载再读文件。
- 出站：`record` 段的 `file` 支持本地路径、`file://`、`http(s)` 和 `base64://`；非 silk 音频会用 `ffmpeg` 转成 QQ 需要的
  `ntsilk_s16le`（24kHz 单声道），所以运行环境需要 ffmpeg，或用 `QQ_BRIDGE_FFMPEG` 指定路径。
- 能力：`send_segments` / `recv_segments` 按方向声明；默认只声明语音入站，`can_send_record` 如实返回 `no`。
- 未实测项列在 `/api/status.pending_native`：`downloadRichMedia` 参数与回调字段、silk 转码后的 `pttElement` 是否被客户端接受。

运行时依赖官方 QQ 客户端。QQ 版本更新后，原生接口可能变化。
