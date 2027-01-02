# 历史查询与事件续接

## 历史接口

bridge：`GET /api/history?scene=group&peer_id=123456&limit=20`。私聊使用 `scene=private` 和 QQ 号。需要 bridge Bearer 鉴权；账号、代次及实例沿用现有查询归属头。

- `limit` 为 1..100，默认 20。
- `anchor` 是原生 msgId 字符串；`anchor_seq` 是原生 msgSeq，不能用 OneBot 短 ID 或事件 cursor。
- 默认读取最新一页，有起点时读取此前消息，默认排除起点。
- 返回 `{messages, anchor, has_more}`；messages 按时间/序号从旧到新排列，anchor 为这一页最旧消息的原生 ID。

OneBot 动作：`get_group_msg_history(group_id, count?, message_id?, message_seq?)`；`get_friend_msg_history` / `get_private_msg_history` 使用 user_id。message_id 是当前账号/会话的 OneBot 短 ID；message_seq 是原生序号十进制字符串，两者互斥。返回 `{messages,has_more}`，每条沿用 get_msg 形状和现有媒体签名地址，不自动下载媒体。

历史结果只登记已有 ID/消息窗口以便后续查询和回复，不进入实时事件、接收计数或机器人指令通道。没有另建历史数据库。分页使用下述方向和游标扩展。

## 事件续接

bridge 内存环仍为 8192，不引入 journal。`GET /api/events?after=N&limit=256` 返回 head cursor、oldest_cursor、delivered_cursor、has_more、events；丢失时增加 lost 和 gap `{from,to,lost}`。limit 最大 1024。

Fox 沿用按 endpoint/账号保存的原子游标。首次安装或新实例只对齐，不重放旧指令；同实例续接按每页已交付事件推进，不跳到服务端 head。环溢出明确记录 EVENT_GAP，从仍可获取的最早一条继续；已不可获取的区间计入驱动诊断 `eventStream.lost/lastGap`，计数为本进程累计。进程内存环不提供 bridge 重启后的历史事件重放。

撤回回调的原生 seq 用于定位原生消息，不作为 OneBot message_id。缓存能找到原生 ID 时统一映射；缺失时报告 0，不猜最近消息。请求/通知保留原始时间；原生缺少时间才使用接收时刻。成员查询合并同群进行中请求，最多四路；事件预热最多等待 250ms，后续查询仍在后台完成，事件保持顺序。

## 双向稳定分页

原生及 OneBot 同时支持 `direction: "before" | "after"`、`limit:1..100`、`cursor`。OneBot 保留 count 作为 limit 的同值别名；两者同时给且不一致时拒绝。初始默认 before，读取最新消息；after 需要 message_id/message_seq 或已有游标。message_seq="0" 表示没有起点。

返回 `{messages, has_more, next_cursor}`，消息仍从旧到新排列。before 下一页向更旧取，after 向更新取；起点默认排除，空页为 messages:[]/has_more:false/next_cursor:null。去掉同页重复原生 ID，以排他边界避免跨页重复，不将短 ID 当作原生序号。

```json
{"action":"get_group_msg_history","params":{"group_id":123456,"limit":20,"direction":"before"},"echo":"history-1"}
```

取返回的 next_cursor 原样继续：

```json
{"action":"get_group_msg_history","params":{"group_id":123456,"limit":20,"cursor":"<上一页 next_cursor>"},"echo":"history-2"}
```

cursor 和 message_id/message_seq 互斥。cursor 是原生历史领域签发的 HMAC 令牌，绑定账号、真实换号代次、会话、方向和上一页边界，15 分钟有效。更换群、账号或方向会拒绝；bridge 重启后旧令牌失效，重新从显式历史起点查询。它不作为实时事件 cursor，也不进入 ID 注册表；不另建历史数据库。

bridge 参数名仍为 scene/peer_id/anchor/anchor_seq，新增 cursor/direction；只有 OneBot 适配边界进行短 ID 转换。错误统一为 BRIDGE_BAD_REQUEST（HISTORY_CURSOR_INVALID 等明确原因），旧消息原生查询失败继续保留原错误。没有自动重放为机器人指令。

## 1.6.1 翻页修正

原生 getMsgsIncludeSelf 的 queryOrder 为 true 时向更旧消息查询，为 false 时向更新消息查询；消息输出的旧到新排序在本项目内另行完成。1.6.0 把查询方向和输出顺序混为一谈，导致起点页只取得反方向数据，随后被正确的排他边界过滤为空。现已修正该参数，保留 limit+lookahead、原生起点、游标作用域和排他去重规则；不改返回结构，不用缓存拼假页。
