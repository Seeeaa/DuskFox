# 原生运行时对接与“摆脱 noVNC”的扫码方案

本文分两部分：
1. 框架侧（本仓库）已经做了什么；
2. 运行时侧（QQ 进程内的桥接）还需要做什么，以及如何在不重启、不退登测试号的前提下验证。

## 1. 框架侧：两种登录语义已经落地

`/api/qr` 现在是一个状态机，字段含义：

| 字段 | 含义 |
|---|---|
| `state` | `none`（已在线）/ `waiting`（有可扫码图）/ `scanned`（已扫码，等手机确认）/ `confirmed`（已确认）/ `expired`（过期或失败）/ `unavailable`（暂时没有码） |
| `image` | PNG/SVG data URL，控制台直接显示 |
| `expiresAt` | 毫秒时间戳；运行时不给时按“首次出现 + 120s”推算 |
| `seq` | 每次出新码自增，便于前端判断变化 |
| `refreshable` | **false 表示不能主动刷新**（被动模式） |
| `loginMode` | `active` / `passive` / `unknown` |
| `hint` | 给操作员看的原因说明，控制台原样显示 |

控制台行为：
- `refreshable=false` → “刷新二维码”按钮置灰，并在二维码下方显示原因（例如“被动模式：请在 QQ 客户端窗口里刷新二维码”）；
- `state=scanned` → 图片隐藏并提示“已扫码，请在手机上确认”；
- 主动模式下点刷新会等待运行时异步返回图片（最多 6 秒），拿到后自动替换。

对应测试：`tests/bridge.test.ts` 里的
“桥接二维码：被动模式提示不可主动刷新，切主动后等待异步图片”和“兼容异步二维码契约”。

## 2. 为什么被动模式以前离不开 noVNC

从运行时源码（旧 `bridge_webui.cjs`）可以看到三个事实：

1. **二维码只能由 QQ 窗口触发**。被动模式下，桥接只挂 `NodeIKernelLoginListener`，
   等 QQ 渲染进程调用登录服务的“取码”接口时，`onQRCodeGetPicture(pngBase64QrcodeData)` 才会回调；
   桥接把这个 base64 存进 `state.qr`。如果窗口没有停在扫码页，就没有码。
2. **监听器注册受 wrapper 观测门控**。`attachLogin()` 只在 `state.nativeProbe.wrapperObserved` 为真后执行，
   而该标志来自 `process.dlopen` 的猴子补丁。如果桥接装载得比 QQ 加载 `wrapper.node` 更晚，
   标志永远不会置位 → 状态停在 `starting`，页面上什么都不会出现（交接记录里的现象）。
3. **主动取码历史上崩过**。`loginService.getQRCodePicture()` 是在 `waiting_login` 3 秒后无条件调用一次，
   当时出现 SIGABRT 且没有日志，无法归因。该调用本身是客户端接口，风险点更可能在
   “调用时机/重复调用”，而不是接口存在。

三者叠加的结果：无头 Linux 上想扫码，只能把 QQ 窗口开出来人看 —— 这就是 noVNC 的由来。

## 3. 方案：让“窗口存在”与“人看见窗口”解耦

**核心判断**：被动模式需要的是“渲染进程存在并请求了二维码”，而不是“有人盯着屏幕”。
因此用 Xvfb 提供一个虚拟显示即可，二维码由桥接镜像到 WebUI，操作员在浏览器里扫码。
noVNC 只用于人操作窗口，这一环可以去掉。

### 3.1 推荐路径 A：被动 + Xvfb（改动最小、最稳）

```bash
# Linux 无头机器，QQ 以虚拟显示运行；无需 VNC
Xvfb :99 -screen 0 1440x900x24 &
DISPLAY=:99 /opt/QQ/qq --no-sandbox &
# 桥接随 QQ 主进程加载（沿用现有注入方式），HTTP 端口 16082
```

验证顺序（全部只读，不动登录态）：
1. `curl -H "Authorization: Bearer <token>" http://127.0.0.1:16082/api/status` 应看到
   `phase=waiting_official_qq_login`（未登录）或 `online`（已登录）。
2. 在 QQ 窗口（Xvfb 里，或用一次 VNC/x11vnc 临时看一眼）点开“扫码登录”。
3. 再查 `/api/status`：`qr_ready=true`；`GET /api/qr` 返回 PNG。
4. 框架侧：`GET /api/qr` 返回 `state=waiting, refreshable=false, loginMode=passive`，控制台显示二维码。

### 3.2 推荐路径 B：受控主动取码（真正的“零点击”）

运行时在满足以下全部条件时，**串行、限次**调用一次 `getQRCodePicture()`：

- 阶段是 `waiting_login` / `waiting_official_qq_login`，且当前没有二维码；
- 距上次调用 ≥ 90 秒，且全局只有一个在途调用（single-flight 锁）；
- 不在 `checking_session` / `online` / `qr_failed` 冷却期内；
- 调用包在 try/catch 里，异常只记录状态，不冒泡。

如果失败，退回路径 A（被动镜像），不要重试风暴。

### 3.3 与现有“被动依赖窗口”的关键差别

| 项 | 旧行为 | 目标行为 |
|---|---|---|
| 谁触发取码 | 只有 QQ 窗口 | 窗口，或被串行限次的主动调用 |
| 人是否需要看窗口 | 是（noVNC） | 否（Xvfb 虚拟显示 + WebUI 显示二维码） |
| 监听器注册 | 依赖 dlopen 观测门控 | 启动即注册，dlopen 只是快路径 |
| 刷新语义 | 被动模式返回 409，前端仍显示刷新按钮 | 409 + `refreshable=false`，前端置灰并说明原因 |
| 过期/失败 | 只有 `qr_failed` | `state=expired` + `hint`，可重试 |

## 4. 运行时契约 v2（框架已实现，等运行时补齐）

### 4.1 必须实现（否则能力保持“不支持”）

| 接口 | 方法 | 说明 |
|---|---|---|
| `/api/status` | GET | 至少含 `message_ready`、`self_id`、`phase`、`login_mode`、`qr_ready`；v2 增加 `features` |
| `/api/events?after=` | GET | `{cursor, events:[{cursor,data}]}`；`data` 为 OneBot 形状的 message/message_sent/notice/request |
| `/api/qr` | GET | 200 → `{picture|image, seq, expires_at, phase, login_mode}`；404 → 暂无 |
| `/api/qr/refresh` | POST | 202 接受（随后由 `/api/qr` 给出图片）/ 409 被动不可刷 / 503 不可用 |
| `/api/send` | POST | `{scene, peer_id, segments, reply_to?}` → `{message_id}`；不支持时 404（框架回退 v1） |
| `/api/send-private` | POST | v1 兼容：`{user_id, message}`（纯文本） |

### 4.2 可选（实现了框架就自动点亮对应动作）

| 接口 | 点亮动作 |
|---|---|
| `/api/friends` | get_friend_list |
| `/api/groups` | get_group_list |
| `/api/stranger?user_id=` | get_stranger_info |
| `/api/group-member?group_id=&user_id=` | get_group_member_info |
| `/api/group-members?group_id=` | get_group_member_list |
| `/api/recall` (POST `{message_id}`) | delete_msg |
| `/api/request` (POST `{flag,approve,type,sub_type?}`) | set_friend_add_request / set_group_add_request |
| `/api/media?message_id=&kind=record` | get_record（返回 `{base64,name,size}`，文件未落到本地时 404） |

`features` 是能力开关，框架只会打开运行时**明确声明为 true** 的项，其余保持“不支持”并返回 1200/1404。

`send_segments` / `recv_segments` 按**方向**声明能收发的消息段（`text`/`image`/`record`/`at`/`reply`…）。语音必须两个方向都含 `record`
且 `features.mediaRecord` 为 true，框架才会认为可发送；只声明入站时 `can_send_record` 仍为 `no`。

语音段的 `path` 是 **QQ 容器里的 RichMedia 落盘路径**，不是 Fox 宿主机路径；`url` 只有在运行时真的换到 http 链接时才出现。

`request` 事件：好友申请（`onBuddyReqChange` 的 `buddyReqs`）与群通知（`onGroupNotifiesUpdated` 的 `user1.uid` / `user2.uid`）
在原生 payload 里**只有字母数字 uid，没有 QQ 号**。运行时负责换成 QQ 号（`UixConvert` → `Profile` → `Group` 三步回退）；
三步都换不到时事件照发，`user_id=0` 并附带扩展键 `uid`，`flag` 原样保留用于处理申请——
绝不能把 uid 丢给 `Number()` 变成"0 号用户"。
群请求的 `sub_type` 按 `GroupNotifyMsgType` 判定：`type=1`（群成员邀请我入群，操作者是 `user2`）为 `invite`，
`type=5/7`（需管理员审批的入群申请，申请人是 `user1`）为 `add`，`status` 必须是 `KUNHANDLE(1)` 才上报。

### 4.3 需要改的运行时文件（旧 `bridge_webui.cjs`）

1. `attachLogin()`：去掉 `state.nativeProbe.wrapperObserved` 门控；先试 `require('./wrapper.node')`，
   失败再等 dlopen 观测；加 2s 重试与一次性日志。
2. 监听器注册后立即把 `phase` 置为 `waiting_login`（而不是 `starting`），让框架能区分“活着但没码”。
3. 主动取码按 3.2 约束实现，并暴露 `login_mode`、`qr_ready`、`seq`、`expires_at`。
4. `/api/qr` 404 语义：没有码时返回 404 + `{error}`，不要返回 200 空对象。
5. v2 接口按第 4 节实现，`features` 只报真实支持的项。

## 5. 验证与边界

- 验证只用只读接口，**不重启、不退登**已登录的测试 QQ；不向任何真实联系人发消息，除非用户明确要求。
- 电脑上的 QQ 是大号，不用于任何测试。
- 第 3 节的实测还没做：服务器 SSH 会立即断开、16082 端口无响应、本机也没有桥接环境（见
  `docs/feature-gap.md`）。所以“摆脱 noVNC”目前只有方案、代码和测试，真实 QQ 还没验收。

## 6. Linux 设备标识接口

新增设备管理门面与 `/api/device` 路由，完整字段和错误见 [device-api.md](device-api.md)。只读能力属于 Linux 原生内核；`QQ_BRIDGE_DEVICE_WRITE=1` 启用磁盘修改，`QQ_BRIDGE_SUPERVISED=1` 独立启用响应完成后的 QQ 主进程重启。核心运行时未配置时两项默认关闭；标准 Docker Compose 与环境示例默认设为 `1`，用户显式 `0` 仍有效。

保存不会自动重启或退出账号；GUID 为本机 machine-id 与磁盘 MAC 的参考计算值。尚未进行真实 QQ 生效验证。

## 7. 发送契约 v1

本节描述当前发送接口；前文 v2 接入步骤保留为历史参考，不用于推断 v3 的发送保证。`contract` 继续为整数 3，新增能力对象：

```json
{
  "capabilities": {
    "send_contract": {
      "version": 1,
      "deadline": true,
      "account_provenance": true,
      "error_semantics": true
    }
  },
  "instance": "rt-...",
  "account_generation": 0
}
```

`version` 标识发送子契约；三个支持位分别表示共享截止时间、服务端核对账号/代次/实例、结构化结果语义。仅实现旧 `/api/send` 或仅报告 `contract:3` 不代表支持这些行为。实现缺少任一部分就不能声明完整 v1。

发送仍使用既有 POST `/api/send` 和 `/api/send-private`，不增加另一套发送端点。Fox 随请求传递：

| 头 | 语义 |
|---|---|
| `X-DuskFox-Deadline` | 正整数 Unix 毫秒截止时间，只可缩短本地预算 |
| `X-DuskFox-Account` | 预期账号；必须与服务端已确认账号相同 |
| `X-DuskFox-Account-Generation` | 状态接口取得的账号代次，换号后旧值失效 |
| `X-DuskFox-Instance` | 状态接口取得的 bridge 实例，不能将旧请求交给新实例 |

请求头不是认证来源，Bearer 鉴权不变。运行时不按这些字段修改登录账号。素材和转发子请求沿用同一上下文，账号 A→B→A 也不能恢复旧代次的排队请求。

共享总期限为 120 秒；单队列等待最多 20 秒，开始执行后的原生工作最多 100 秒，均不能超过剩余总期限。HTTP 最多保留 5 秒返回余量，OneBot 外层最多等待 130 秒。52 秒准备、48 秒提交和 8 秒确认都是剩余期限内的子上限，不能在每个转发节点重新计时。绝对期限要求 Fox 与 bridge 的系统时钟同步；双容器同宿主部署沿用同一时钟。

| 结果 | bridge | OneBot 扩展 |
|---|---|---|
| 未提交 | `SEND_NOT_SUBMITTED` 或队列过期 code | `submission:not_submitted` |
| QQ 明确拒绝 | `BRIDGE_SEND_FAILED` | `submission:rejected` |
| QQ 调用后未确认 | HTTP 202、`unknown:true`、`SEND_RESULT_UNKNOWN` | `code:SEND_RESULT_UNKNOWN`、`submission:unknown`、`retryable:false` |
| 已确认但返回前换号 | `BRIDGE_ACCOUNT_SWITCHED`、`submission:confirmed` | 保留相同 code/submission，不将 ID 登记到新账号 |

未知结果不能伪装成普通未发送失败；同为 1500 的 OneBot retcode 通过业务 code 区分。没有自动重发 QQ 动作。

新 Fox 只在明确声明 v1 后启用发送。旧 bridge 缺少声明时，发送在 Fox 本地返回 `1200 / BRIDGE_UNSUPPORTED / submission:not_submitted`，不静默降级；查询、接收、登录继续走既有接口。Fox 控制台 `/api/status.sendCompatibility` 和日志给出升级原因，升级对象是 QQ 镜像内的 bridge，不是仅替换 Fox。

旧 Fox 可以忽略新增对象继续使用旧字段，但不能据此宣称具备新 Fox 的全部端到端保证。缓存上限和清理作用域见 architecture.md 的引用留存说明。

预算映射和支持位覆盖在 `tests/phase1-send-contract.test.ts`，缓存窗口覆盖在 `tests/phase1-ownership.test.ts`。这些改动只有代码和测试源码，测试、构建和 QQ 联调还没跑。


## 构建与只读诊断元信息

bridge `/api/status` 增加可选 `build_version`、`qq_client_version`、`pid`。前两个为镜像中内置的 bridge 发布版本及固定 QQ 客户端标签，缺失时为 null；`version` 保持现有运行时实现标识，不替代契约版本，`pid` 为 bridge 所在原生宿主进程。HTTP 主契约和发送子契约不变，旧 Fox 可以忽略新增字段。

Fox 将该信息作为最近状态观测缓存，供自身已鉴权的 `/api/diagnostics` 和 `/api/diagnostics/export` 投影使用；不会因此请求登录、预取媒体或控制容器。完整字段与脱敏规则见 [诊断接口](diagnostics.md)。修改本目录原生代码需要更新 QQ 镜像，仅替换 Fox dist 不会更新 bridge。
