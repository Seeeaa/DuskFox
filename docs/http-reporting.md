# HTTP 事件上报与媒体续传

HTTP 上报保留现有 Bearer。连接 token 非空时，同一 token 对实际 UTF-8 JSON 字节做 HMAC-SHA1，头为 `X-Signature: sha1=<hex>`；token 为空时不添加签名。X-Self-ID 来自事件本身。WebSocket 不添加此 HTTP 签名。

每个 HTTP 连接独立、顺序上报，队列最多 500 条；溢出丢最旧并计数/告警。每条事件在入队时固定账号和 JSON 字节，重试沿用同一字节。停止/重新配置会作废连接代次、取消在途请求、清掉待上报队列；重试前重新核对账号。已到达下游的请求无法撤销，取消不等于对端未收到。

连接状态增加 delivery `{queued,sent,failed,dropped,inFlight}`。重试耗尽计 failed，溢出、归属失效及停止时弃置计 dropped；可在 `/api/status.onebot.connections` 查看。至少一次投递可能重复，下游消息去重使用 self_id + 消息类型/会话 + message_id；notice/request 用原事件身份与时间/flag，不能只用一秒级 time。

`/media/` 保持原签名 URL，支持 GET/HEAD、Range 206/416、强 ETag、If-None-Match 和 If-Range。If-Range 不匹配返回完整 200。ETag 基于真实字节，不使用文件扩展名或 QQ CDN URL；文件名不强制改后缀。媒体账号失效/原消息已不在可取窗口返回 410，查询中换号返回 409。

首次仍由 bridge 返回整文件 base64，Fox 仍需一次全量解码后落盘；未改 bridge JSON/base64 协议、未新增媒体端点。后续 Range 复用 Fox 自己的落盘缓存并读取所需区间，不再重复 QQ 下载或解码整文件。缓存默认 256 MiB、15 分钟，可用 `DUSKFOX_MEDIA_CACHE_BYTES`、`DUSKFOX_MEDIA_CACHE_TTL_MS` 设置正整数；活动响应持有引用，不删除正在发送的文件，释放后按 TTL/LRU 收口。并发仍为下载 2/等待 16、响应 4/等待 32；活动文件可能暂时超过缓存软限额。

缓存仅存于本实例 cache/media 下的 df-media 专用文件，不清 QQ 源文件、配置或用户文件。启动清理本工具生成的旧缓存，原生媒体仍按访问懒加载。HTTP 本地读流不代表 bridge 已是流式协议。
