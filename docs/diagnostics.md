# 只读部署诊断

## 接口

- `GET /api/diagnostics`：JSON 快照。
- `GET /api/diagnostics/export`：相同快照作为 JSON 附件导出。

沿用控制台的管理令牌或登录会话和来源白名单。使用 `Authorization: Bearer <控制台令牌>`；不传 OneBot 令牌，不把令牌放进 URL。两个入口不更改账号、配置、发送队列或容器。

```bash
curl --fail -H "Authorization: Bearer $FOX_ADMIN_TOKEN" \
  http://127.0.0.1:16084/api/diagnostics/export -o diagnostics.json
```

返回字段示意（版本和状态均以实际响应为准）：

```json
{
  "ok": true,
  "schema": 1,
  "generatedAt": 1796342400000,
  "versions": {"fox":"1.4.0","node":"v24.x","bridge":"qq-native-bridge/2.0","bridgeBuild":"1.4.0","qqClient":"3.2.32-52194"},
  "runtime": {"observedAt":1796342399000,"reachable":true,"contract":3,"instance":"runtime-instance","phase":"waiting_login","eventStream":{"cursor":12,"pollFailures":0}},
  "services": {
    "fox":{"running":true},
    "qq":{"running":true,"pid":42},
    "bridge":{"reachable":true,"observedAt":1796342399000},
    "account":{"authorized":false,"state":"unknown"},
    "messages":{"ready":false,"online":false},
    "onebot":{"connections":[{"index":0,"kind":"http-server","enabled":true,"status":"listening","clients":0}]},
    "containers":{"fox":"unobserved","qq":"unobserved","inspect":"deploy/linux/manage.sh status"}
  },
  "sendCompatibility":{"state":"compatible","requiredVersion":1,"runtimeVersion":1},
  "capabilities":{"send":{"text":true},"recv":{"text":true},"download":{"file":true}},
  "recentErrors":[{"time":1796342395000,"level":"warn","component":"driver","code":"EVENT_GAP"}]
}
```

诊断复用驱动每 2 秒刷新的状态，`observedAt` 是最后成功观测时间，不是本次导出时间。不可达时保留上一次版本、实例和游标供排查，QQ 当前存活状态为 `null`，不会凭旧 PID 推断仍在运行。未报告的构建或客户端版本为 `null`，不按 Fox 版本猜 bridge 版本。`qqClient` 表示镜像固定的客户端版本，`bridgeBuild` 是该镜像中 bridge 的源码发布版本；主契约 `contract` 和发送子契约版本独立。

容器状态不能从 HTTP 可达推断。接口不挂载 Docker socket；宿主机 `sh deploy/linux/manage.sh status` 才读取 Docker 的容器运行、健康、镜像与构建标签。QQ 进程和 bridge 使用同一原生宿主；报告 PID 且最近探测可达时才标为运行。非 bridge 驱动的运行时字段为 `null`。

`listening` 只代表 OneBot 监听成功，`clients:0` 不代表机器人已连接；HTTP 请求本身不建立常驻连接。账号未授权、消息服务未就绪和协议不兼容分别呈现，不触发重登或重启。

## 导出边界

使用明确字段白名单。能力只导出已知布尔键、收发/下载方向和发送子契约；OneBot 只导出序号、类型、开关、状态、连接数。最近最多 30 条警告/错误只保留时间、级别、组件分类和已知业务码；未识别为 `UNCLASSIFIED`。不导出自由文本，原始错误原因仍在现有服务端日志查看。

不导出配置对象、账号/昵称/头像、连接地址与名称、文件路径、SMTP、令牌、票据、聊天正文、日志原文或进程参数。宿主机 `status` 也不运行 `docker inspect` 全量导出、不打印环境变量。
