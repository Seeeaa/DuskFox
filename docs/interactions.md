# 互动动作与通知

## 动作

所有写入沿用出站预算、账号归属、同 peer 串行、静默时段及节奏配置，不自动重试写入。

| OneBot 动作 | 参数 | 结果 |
| --- | --- | --- |
| send_poke | user_id，群聊另加 group_id | 成功 data:null |
| friend_poke | user_id | 私聊戳一戳 |
| group_poke | group_id、user_id | 群内戳一戳 |
| set_msg_emoji_like | message_id、emoji_id、set?、emoji_type? | set 默认 true，false 移除 |

message_id 是当前账号的 OneBot 短 ID，须能反查原生消息及 peer。emoji_id 是十进制字符串；emoji_type 可显式为 "1" 或 "2"，默认沿用普通表情/扩展表情的长度分类，不把回应当作 face 消息段。

```json
{"action":"send_poke","params":{"group_id":123456,"user_id":123456},"echo":"poke-1"}
```

```json
{"action":"set_msg_emoji_like","params":{"message_id":12345,"emoji_id":"76","set":false},"echo":"reaction-1"}
```

bridge 内部入口为 POST `/api/send/poke` 和 `/api/send/reaction`，使用原 Bearer 和出站归属/截止时间头。poke body 为 `{scene,peer_id,user_id}`；reaction body 为 `{scene,peer_id,message_id,emoji_id,emoji_type?,set}`，这里 message_id 是原生字符串，不是 OneBot ID。

戳一戳使用当前 QQ 消息服务 sendSsoCmdReqByContend 提交最小 0xED3/1 请求，回执从 rspbuffer 解出。没有增加认证、协议登录、native hook 或 NC packet backend。该请求的群/账号字段使用 uint32；越界参数明确拒绝。表情回应使用 setMsgEmojiLikes(peer, 原生msgSeq, emojiId, emojiType, set)。两者都由官方 QQ 会话发送。

已经提交但没有明确回执，返回 `SEND_RESULT_UNKNOWN`；明确非零原生结果为 `BRIDGE_SEND_FAILED`，已过期未调用 QQ 为 `SEND_NOT_SUBMITTED`。保留 OneBot status/retcode/message/echo 及 code/submission 扩展，不以空回执冒充成功。

## 能力

`capabilities` 分开报告 history、pokePrivate、pokeGroup、pokeReceive、reactionSend、reactionReceive。发送位依赖当前宿主方法；接收位表示原生监听/转换链已提供，不表示账号已授权。界面状态和发送子契约门禁继续独立。

## 通知来源与字段

| 来源 | OneBot 通知 | 身份/时间 |
| --- | --- | --- |
| onMsgRecall(chatType, peerUid, msgSeq) | friend_recall / group_recall | seq 只定位原生消息；缺少操作者不猜 |
| groupElement.type=1/3/8 | group_increase / group_decrease / group_ban | member/admin、curTime/duration 按原字段 |
| onMemberInfoChange 的已知前后状态 | group_admin / group_card | 首次观察只存基线；不臆造操作者 |
| onBuddyListChange 完整分类快照 | friend_add | 首次快照不报告已有好友 |
| jsonGrayTipElement.busiId=1061 | notify / poke | user_id 是发起者，target_id 是目标 |
| onMsgInfoListUpdate 的回应计数差 | group_msg_emoji_like / friend_msg_emoji_like | is_add 和 likes 为变化量；聚合回调无操作者时 user_id=0 |
| XML 模板 10382 | group_msg_emoji_like / friend_msg_emoji_like | 取原生模板 qq.jp、url.msgseq、face.id |
| buddyReqs / GroupNotify | friend/group request | 沿用 flag 和真实请求时间，有界去重 |

事件时间优先使用原生提供的秒时间；纯变化回调没有事件时刻时采用接收时刻。无法解析数字身份时保留 user_uid、operator_uid、target_uid，不把 UID 解析为 0 号真实用户。群禁言的 user_id=0 可以表示全员，此时结合事件类型判断。

回应事件的 message_id 仍为 OneBot 短 ID；message_seq/native_seq 是原生序号。原生消息缓存缺失时 message_id=0，保留原生序号，不拿最近消息补位。部分原生回调只给聚合变化，不具备单个操作者；不会凭自己刚发的动作合成成功通知。移除事件由真实计数减少生成。

未知灰条不伪造为已支持通知，也不作为空文本指令交给机器人。通知去重、成员前后快照、回应快照都有上限，真实换号会清理；同号短断线不清现有 ID 窗口。管理员和名片变化会使相应群成员缓存失效，旧查询结果不再覆盖新缓存。

这一版只补互动，不增加禁言/踢人/公告等群管理写入。新增接口未进行真实 QQ 运行验证。

## 成员通知基线

onMemberInfoChange 保留 DataSource。LOCAL（0）只用于资料映射，不作为管理员/名片变更事实，也不覆盖远端通知基线。每个成员首次远端状态只登记；后续同一绑定中的远端状态确有变化才报告。普通成员查询缓存不用于构造通知的 previous。

真实创建新的原生消息绑定时清空通知前后快照，包括同账号重绑；每两秒复用既有绑定的正常轮询不会清空。该规则不清消息窗口、引用、事件游标或账号会话。未知或已逐出的成员重新出现时先建立基线，不把首次发现的管理员当成一次设置动作。
