# DuskFox 架构

QQ 进程保留官方客户端的启动、登录和会话生命周期。DF 观察官方账号初始化，账号确认且消息服务可用后接入收发。桥接恢复复用现有会话；后台不自动取码。控制台的手动登录入口继续有效。

## QQ 侧

- runtime/bridge/entry.cjs 引导官方客户端、捕获会话、装配 HTTP 服务。
- native-kernel.cjs 保留构造函数和领域装配，作为现有调用方的统一门面。
- kernel/session.cjs 管账号授权、会话有效性、消息监听绑定和在线状态。
- kernel/login.cjs 管登录回调、手动登录和登录时间。
- kernel/messages.cjs 管消息接收、去重、查询、发送编排与撤回。
- kernel/elements.cjs 是原生元素与 OneBot 消息段的转换入口，实时消息、查询和转发节点共用。
- kernel/media.cjs 管媒体下载和转发展开，media-upload.cjs 管 RichMedia 上传，media-files.cjs 管素材落地和转码。
- kernel/groups.cjs、contacts.cjs、requests.cjs 各自维护群、联系人和请求能力。
- kernel/meta.cjs 管消息元数据持久化和账号记录，diagnostics.cjs 管原生结构摘要。
- server.mjs 负责 HTTP 装配、鉴权、一次 JSON 解码和路由表分发。routes/session.mjs、routes/account.mjs、routes/simulator.mjs 各自注册 method/path 与处理函数，没有第二份路径清单；模拟路由只在模拟内核注册。
- event-stream.mjs 维护事件顺序、游标和有界缓冲，login-pump.mjs 隔离二维码调度，capabilities.mjs 生成三向能力和完整契约 v3 报告。Fox 直接消费 capabilities，运行时保留旧 features 字段供旧客户端读取。

各领域分别实例化，通过显式 ctx 接收 state、options 和 kernel 门面。跨领域调用走门面方法，共享可变字段只写 ctx.state。native-kernel.cjs 不再向原型复制领域方法；kernel/state.cjs 统一分配数据，门面只提供委托方法和 HTTP 所需的只读属性。领域模块不创建独立 QQ 会话。

## Fox 侧

- src/driver/bridge.ts 负责装配、启动和轮询计时。
- src/driver/runtime-state.ts 保存账号状态、能力、登录展示状态、实例和事件游标，供登录、事件与动作组件共用。
- src/driver/bridge/transport.ts 只负责 HTTP 请求和原生错误传递。
- src/driver/login/coordinator.ts 负责显式登录指令与二维码展示，不因状态查询启动认证。
- src/driver/bridge/events.ts 负责事件消费和消息元信息。
- src/driver/bridge/operations.ts 负责动作转发与列表结果包装。
- src/onebot 保留动作注册、ID 映射、事件补全和 HTTP/WS/SSE 传输。

消息段统一使用 { type, data }。桥接驱动原样保留消息段数组，协议层只在引用 ID 映射或 CQ 字符串输出时处理内容。未知段和扩展字段保留在数组输出中。驱动不再依赖 OneBot 的段转换模块。

## 后续功能扩展

新增媒体类型先在 elements 和媒体领域落地，通过 send / recv / download 分别声明能力。Fox 无需增加一份入站字段映射。

新增群管理、文件和其它动作，原生调用放对应领域，HTTP 入口放路由，OneBot 参数和返回约定放动作模块。既有动作注册与能力声明继续复用。

QQ 版本变化先修改入口或相关 kernel 领域，保持 HTTP 契约和段格式稳定。需要 OIDB 的能力按命令增量增加 packet 模块，不预先引入整套协议层。

向 NC 功能范围扩展时按领域增加实现，不按每个 API 复制一套宿主、状态和转换代码。结构调整与具体功能实现分别推进；本次不新增 NC 功能清单。

## 本次迁移范围

生产代码、部署文件清单和已有消息段样本已同步迁移。本次只编写代码，未运行构建、测试、QQ 实测或部署。

## 能力契约与代码格式

契约 v3 的能力唯一来源是运行时 capabilities.mjs，RuntimeState 不再推导 send / recv / download 或兼容能力位。src/driver/bridge/legacy-capabilities.ts 只解释 v1/v2 数据，部署全部切到 v3 后删除。types.ts 的能力构造工具只供模拟驱动和旧契约适配使用。

共享状态集中不等于各领域数据完全独占。当前用显式 ctx/state 表达关联，增加原生状态字段时统一落到 kernel/state.cjs，跨领域行为通过 kernel 门面调用。

.editorconfig 统一 UTF-8、LF 和两空格。npm run format 使用现有 TypeScript 格式化器直接写入，npm run format:check 供后续独立检查使用。

## 跨进程发送契约

HTTP 主契约仍为数值 `contract:3`。发送截止时间、账号归属前置条件和结构化发送结果由独立的 `capabilities.send_contract` 声明，不能根据主契约数字或软件版本猜测。

```json
{
  "contract": 3,
  "capabilities": {
    "send_contract": {
      "version": 1,
      "deadline": true,
      "account_provenance": true,
      "error_semantics": true
    }
  }
}
```

声明源为 QQ 侧 `kernel/timing.cjs:SEND_CONTRACT`，由 NativeKernel 只读门面交给 `capabilities.mjs`，随 bridge `/api/status` 发布。它是对象，不进入旧版布尔 `features`，也不混进 text/image 等消息段列表。

Fox 原样消费运行时能力，在 `driver/bridge/contract.ts:describeSendCompatibility` 解释发送契约。只有版本为 1 且三个支持位都为 true 才允许发送；未声明或不匹配时，在 HTTP 提交前返回 `BRIDGE_UNSUPPORTED`，不自动改走旧发送接口。

Fox 控制台 `/api/status.sendCompatibility` 提供 `state/requiredVersion/runtimeVersion/reason`。状态包括 `compatible`、`unsupported`、`incompatible` 和尚不可达时的 `unknown`。不兼容不等于 QQ 退出，不能因此修改登录状态、清理会话或重启客户端。既有查询、接收和登录入口继续使用。

发送上下文在服务端创建。Fox 入队时固定账号、代次、实例与截止时间；bridge 核对前置条件后，以自己确认的 QQ 身份创建原生上下文。`X-DuskFox-Account` 不是指定发送账号的参数，`X-DuskFox-Deadline` 也不能延长原生上限。

队列、本地素材、原生上传、转发暂存、提交和回执共享请求期限。QQ 调用前使用带检查的函数入口，未开始的过期请求不得再提交；已经提交但未确认的结果保持未知。OneBot 通过 `code/retryable/submission` 扩展表达业务语义，原有 status/retcode/message/echo 保持兼容。

Fox 预算源为 `src/core/model.ts:SEND_BUDGET`，原生预算源为 `kernel/timing.cjs:SEND_BUDGET`。两端独立部署，保留镜像定义；`tests/phase1-send-contract.test.ts` 比较配对数值、余量和子请求不重置期限，避免只改一端。测试源码不等于已经运行验证。

引用留存仍归现有所有者：Fox 的 MessageStore/MessageIdRegistry 管协议窗口，原生 `state.retention` 管内容、元数据、replySources、forwardOwners 和媒体定位窗口。消息仍有原生内容或元数据时保留必要 peer；两者均过期才释放依赖索引。暂存清理仅按本部署、当前账号的来源台账操作。

## 部署、诊断与升级边界

QQ 容器拥有官方客户端、原生 bridge 与 profile；Fox 容器拥有协议适配、控制台和自身配置。保持 `qq-home`、`bridge-data`、`fox-state`、`login-view` 四个现有卷；Fox 只读 bridge 与登录视图共享卷。部署操作只在宿主机执行，不将 Docker socket、容器管理或镜像升级入口交给应用 HTTP。

部署发布信息由 `deploy/linux/release.env` 指定镜像，`tools/set-release.mjs` 同步 package、lock 根版本、Fox VERSION、镜像标签、构建默认值与版本说明。QQ 标签同时包含固定客户端版本和 bridge 软件构建版本。客户端包来源与摘要是独立的固定依赖，普通 bridge 升级不顺手改变它。

软件构建、客户端版本、HTTP 主契约与发送子契约分开报告；可选 build 字段缺失就显示未知，不按另一端版本猜测能力。`runtime/bridge/routes/session.mjs` 只发布宿主构建信息，Fox 的 RuntimeState 保存最近观测，BridgeDriver 提供不含配置与账号标识的只读诊断快照。WebUI 后端仅投影这些事实、现有连接与能力，不另建状态轮询器或登录判断。

`GET /api/diagnostics` 和 `/api/diagnostics/export` 继承控制台鉴权与来源白名单。输出采用已知字段白名单，不复制整个配置、状态 detail、日志消息或连接对象。最近错误只导出时间/组件/级别/业务码，原始内容仍在本地日志。容器运行状态由宿主 `manage.sh status` 查看；HTTP 接口对不可观测的容器状态明确写 unobserved。进程存活、bridge 可达、账号授权、消息就绪与 OneBot 客户端连接不得合成一个健康布尔量。

宿主脚本按 Compose 项目作用域保存镜像 pin 和升级前的回退标签；镜像回滚不恢复或改写用户数据。只更新 Fox 或 bridge 时复用同一组卷、令牌与契约协商；旧 bridge 缺发送契约不能静默退回旧发送路径。健康检查只观测 HTTP 宿主存活，不把未扫码/未联网当作注销、删卷或重启的指令。未来涉及持久格式变更的版本需要单独声明兼容范围，不能靠镜像回退推断数据兼容。

## 历史与传输

HistoryDomain 拥有原生历史查询，bridge 只解析参数/归属并转换事件形状，driver 只转换内部消息；OneBot 负责短 ID 与协议字段。历史查询不得调用实时 push/统计。成员查询归 GroupsDomain 缓存及进行中请求所有，事件链只做有限等待。

HTTP 上报队列归每个 NetworkAdapter，包含账号、连接代次和固定字节。停止/重配必须取消旧代；重试不得跨账号。MediaAccess 的缓存只拥有 Fox 自己的临时媒体副本，不取得 QQ 文件生命周期所有权；活动响应持有引用再清理。

## 互动与分页归属

InteractionsDomain 只编排原生 poke/reaction，沿用 NativeKernel 门面和 OutboundTiming，不再造互动调度器。最小 poke wire 编码只服务这一条原生 SSO 命令，不承担登录、hook、包截获或其他协议域。路由共享同一 outboundContext，客户端账号头仍是前置条件，不是切号指令。

NoticesDomain 拥有回调事实、有限快照与转换；原生灰条进入既有 event-stream，OneBot 适配负责消息 ID 与字段。动作返回不作为通知来源。收到聚合状态时只报告可确定的变化，缺操作者保留未知。

分页令牌归 HistoryDomain，账号/peer/方向/边界在一个签名载荷中。Fox 原样传递令牌；OneBot 短 ID 只在协议入口解析，native seq、实时事件 cursor、历史 cursor 不互换。媒体仍走已有 locator/签名 URL，不在分页或节点展开时预下载。
