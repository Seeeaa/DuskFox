# 历史查询与事件续接

## 历史接口

bridge：`GET /api/history?scene=group&peer_id=123456&limit=20`。私聊使用 `scene=private` 和 QQ 号。需要 bridge Bearer 鉴权；账号、代次及实例沿用现有查询归属头。

- `limit` 为 1..100，默认 20。
- `anchor` 是原生 msgId 字符串；`anchor_seq` 是原生 msgSeq，不能用 OneBot 短 ID 或事件 cursor。
- 默认读取最新一页，有起点时读取此前消息，默认排除起点。
- 返回 `{messages, anchor, has_more}`；messages 按时间/序号从旧到新排列，anchor 为这一页最旧消息的原生 ID。

OneBot 动作：`get_group_msg_history(group_id, count?, message_id?, message_seq?)`；`get_friend_msg_history` / `get_private_msg_history` 使用 user_id。message_id 是当前账号/会话的 OneBot 短 ID；message_seq 是原生序号十进制字符串，两者互斥。返回 `{messages,has_more}`，每条沿用 get_msg 形状和现有媒体签名地址，不自动下载媒体。

历史结果只登记已有 ID/消息窗口以便后续查询和回复，不进入实时事件、接收计数或机器人指令通道。没有另建历史数据库。分页扩展归下一阶段。

## 事件续接

bridge 内存环仍为 8192，不引入 journal。`GET /api/events?after=N&limit=256` 返回 head cursor、oldest_cursor、delivered_cursor、has_more、events；丢失时增加 lost 和 gap `{from,to,lost}`。limit 最大 1024。

Fox 沿用按 endpoint/账号保存的原子游标。首次安装或新实例只对齐，不重放旧指令；同实例续接按每页已交付事件推进，不跳到服务端 head。环溢出明确记录 EVENT_GAP，从仍可获取的最早一条继续；已不可获取的区间计入驱动诊断 `eventStream.lost/lastGap`，计数为本进程累计。进程内存环不提供 bridge 重启后的历史事件重放。

撤回回调的原生 seq 用于定位原生消息，不作为 OneBot message_id。缓存能找到原生 ID 时统一映射；缺失时报告 0，不猜最近消息。请求/通知保留原始时间；原生缺少时间才使用接收时刻。成员查询合并同群进行中请求，最多四路；事件预热最多等待 250ms，后续查询仍在后台完成，事件保持顺序。
