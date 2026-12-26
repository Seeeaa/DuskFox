# Linux Docker 部署与升级（1.5.0）

## 前提与固定版本

x86_64 Linux、Docker Engine（支持 BuildKit）与 Compose v2。两容器上限合计约 1.6 GiB，宿主至少留 2 GiB 可用内存、4 GiB 磁盘；构建镜像还需额外空间。Docker Desktop 可在 WSL 终端使用相同步骤。每套部署对应一个 QQ 账号。

Fox 与 QQ/bridge 均从本版源码本地构建，镜像对照见 `release.env`。QQ 固定为 **3.2.32-52194**，官方包 URL 与 SHA-256 保留在 [Dockerfile.qq](Dockerfile.qq)。可将同版官方包放为 `deploy/linux/QQ.deb`，构建仍校验原 SHA-256。QQ 包不进源码包，不顺手升级客户端、替换登录引导。

Fox 标签为 `duskfox-app:<发布版本>`，QQ 标签为 `duskfox-qq:3.2.32-52194-bridge-<发布版本>`。QQ 客户端、bridge 软件构建、HTTP 主契约和发送子契约是四件事。两端软件版本可以不同，只要所需契约和能力匹配。

## 首次安装

解压完整源码后进入根目录。以下命令在同一终端执行，`DUSKFOX_DEPLOY_STATE` 放在源码目录外，后续换源码目录时继续使用。脚本不执行删除卷、退出账号或重写 secret。

```bash
export DUSKFOX_COMPOSE_PROJECT=linux
export DUSKFOX_DEPLOY_STATE="$HOME/.local/state/duskfox"
sh deploy/linux/manage.sh up
sh deploy/linux/manage.sh status
```

**已有部署必须沿用原 Compose 项目名。** 旧默认 `deploy/linux/compose.yaml` 的项目名是 `linux`，本版默认不变。自定义过 `-p` 或 `COMPOSE_PROJECT_NAME` 的用原名，可从 `docker compose ls` 或旧容器的 `com.docker.compose.project` 标签查看。改项目名会产生另一套空卷，不代表原账号丢了。

端口默认只绑定宿主回环地址：控制台 `http://127.0.0.1:16084`，OneBot HTTP/WS `127.0.0.1:13000`，bridge `qq:16082` 只在容器网络开放。`DUSKFOX_WEBUI_PORT`、`DUSKFOX_ONEBOT_PORT` 可在启动前设置。远程用 SSH 隧道：

```bash
ssh -N -L 16084:127.0.0.1:16084 -L 13000:127.0.0.1:13000 user@server
```

机器人与 Fox 同网络时，媒体地址默认 `http://fox:6099`。在其他网络的机器人需设置 `DUSKFOX_MEDIA_BASE_URL` 为它实际能访问的 Fox 地址；媒体使用 Fox 签名 URL。不要把 QQ CDN 或 QQ 容器路径当作对外媒体接口。

也可直接使用 Compose：`docker compose --env-file deploy/linux/release.env -p linux -f deploy/linux/compose.yaml ...`。执行过回滚后，用 manage.sh 操作，才能继续使用保存的镜像 pin；裸 Compose 不读取这些 pin。

## 卷、令牌与登录

| 逻辑卷 | 用途 | 升级/镜像回滚 |
| --- | --- | --- |
| qq-home | 官方 QQ profile、登录会话、媒体 | 保留 |
| bridge-data | bridge 令牌、账号归属台账等 | 保留 |
| fox-state | `/state/config` 配置/令牌、数据、游标、日志、缓存 | 保留 |
| login-view | 官方窗口登录视图的共享状态 | 保留 |

卷实际名称由项目名生成；脚本从现有容器挂载读取，不猜名称。Fox 仍只读挂载 bridge-data 和 login-view，未增加 Docker socket 或特权。

首次启动后在自己的终端读取控制台和 OneBot 令牌：

```bash
docker compose -p linux -f deploy/linux/compose.yaml exec -T fox node -p "JSON.parse(require('fs').readFileSync('/state/config/webui.json','utf8')).token"
docker compose -p linux -f deploy/linux/compose.yaml exec -T fox node -p "require('fs').readFileSync('/state/config/onebot.token','utf8')"
```

自定义项目名时替换 `-p linux`。第一枚用于控制台，第二枚用于机器人。bridge 独立令牌位于共享卷 `admin.token`，Fox 启动自动读取，不需覆盖配置。官方 QQ 恢复已有会话；没有会话时在现有账号页登录，未扫码不会使健康检查失败。控制台退出只注销网页管理会话。

## 升级与一次回滚

先备份，再使用新版本完整源码。保留相同项目名与 `DUSKFOX_DEPLOY_STATE`。不要删除旧源码和镜像。

```bash
# 一次性准备备份工具；构建/升级不依赖这个工具镜像。
docker pull busybox:1.37.0
sh deploy/linux/manage.sh stop
sh deploy/linux/manage.sh backup /absolute/backups
sh deploy/linux/manage.sh start

# 在新版本源码根目录，沿用前述两个环境变量。
sh deploy/linux/manage.sh upgrade fox  # 只更新 Fox，QQ 容器保持原样
sh deploy/linux/manage.sh upgrade qq   # 只更新 QQ 镜像中的 bridge，客户端版本固定
# 或一次更新配套双镜像：sh deploy/linux/manage.sh upgrade all
sh deploy/linux/manage.sh status

# 回滚最近一次对应组件升级：不重建、不拉取，复用账号/配置卷。
sh deploy/linux/manage.sh rollback fox
# bridge 也更新过时：sh deploy/linux/manage.sh rollback qq
# 配套升级过两端时也可：sh deploy/linux/manage.sh rollback all
```

每个组件只有一个“升级前”回退位置。升级先将现有容器的准确镜像 ID 打回退标签，之后才构建；构建失败不会替换容器。启动失败命令返回非零，可能有部分容器已替换，先查 `status`，再显式回滚；不自动重发消息。回滚镜像须留在本机，不要用镜像清理命令删除。脚本 `up` 用于安装，存在 pin 的组件直接复用该镜像、不重建回退标签；`start` 只启动现有容器。

状态目录按 Compose 项目名分区，例如 `$DUSKFOX_DEPLOY_STATE/linux`，不同项目不共享镜像 pin。`*.image` 是当前镜像 pin，`*.previous` 是回退标签，只记录镜像，不含令牌。回滚后的 pin 持续生效；下一次 `upgrade` 明确切回当前源码 `release.env` 中的镜像。每次升级覆盖对应组件的上一次回退位置。

备份必须在 QQ/Fox 停止后执行，存储四卷归档；归档包含会话与配置，保持目录权限并另存。备份失败则命令报错，不标记为成功。恢复卷属于独立的人工操作，不在镜像回滚中覆盖账号、配置或其他实例。

### 数据格式与分开升级

本阶段没有新增配置迁移、事件 journal 或账号数据格式。与 1.3.0 使用同样的配置、账号归属游标、引用窗口和暂存来源台账；镜像回滚到该基底保留原卷。诊断和构建字段都是只读、可选扩展，旧 bridge 不报告时显示未知。

Fox 发送需要 bridge 声明 `capabilities.send_contract` v1 和三个支持位；不能只看 `contract:3` 或镜像标签。只升 Fox 遇到不兼容旧 bridge，会明确禁用发送并保留查询/登录，不静默降级。修改 `runtime/bridge/`、内核或登录辅助脚本必须构建并升级 **qq**，只更新 Fox dist 不会生效。本阶段不修改 QQ profile 格式；将来改持久格式的版本需在升级说明中另写兼容范围，不能套用本段结论。

## 故障入口

1. `sh deploy/linux/manage.sh status`：容器是否存在/运行、存活探活、实际镜像与构建标签。
2. 登录控制台后 `GET /api/diagnostics` 或 `/api/diagnostics/export`：bridge 是否可达、账号是否授权、消息服务是否就绪、OneBot 是否有连接。字段、导出边界见 [诊断接口](../../docs/diagnostics.md)。
3. 原始原因看服务端日志：`docker compose -p linux -f deploy/linux/compose.yaml logs --tail 100 fox qq`。原始日志不打包进脱敏诊断。

QQ 健康检查带现有 bridge 令牌请求 `/health`，只判断 HTTP 宿主存活；Fox 仍检查控制台 HTTP。Docker 的 unhealthy 本身不会触发 restart 策略；本版不附带自动重启守护器。`waiting_login`、`authorized=false` 或消息网络尚未就绪都不会清卷、注销账号或循环重启 QQ。

所有操作为人工命令入口，没有自动更新、遥测或远程 Docker 控制。本版交付没有运行构建、容器或真实 QQ 验证。

## 登录前设备管理

标准 Docker Compose 默认启用 QQ_BRIDGE_DEVICE_WRITE=1、QQ_BRIDGE_SUPERVISED=1，安装后可直接在 UI 保存设备 MAC 并执行受控重启，不要求 QQ 已登录。保存后由用户在页面选择重启，随后再登录；启动和升级不会自动生成、替换或保存 MAC。

标准 Compose 通过 restart: unless-stopped 监督 QQ，因此默认声明受控重启。自行启动运行时时按实际进程监督方式配置，核心运行时的权限默认值仍关闭。用户显式配置为 0 时保持关闭，升级不会覆盖该选择。

.env.example 与 Compose 默认值均为 1。已有环境文件若显式写了 0，仍保持关闭；需要启用时自行改为 1。修改开关后须重新创建 qq 容器，只升级 Fox 或只重启原容器不会应用新的容器环境变量。

manage.sh 默认读取 deploy/linux/.env（存在时），也可通过 DUSKFOX_DEPLOY_ENV 指向源码目录外的持久环境文件：

```bash
mkdir -p "$HOME/.config/duskfox"
# 仅在没有已有配置时复制示例；不要覆盖自己的配置。
[ -f "$HOME/.config/duskfox/deploy.env" ] || cp deploy/linux/.env.example "$HOME/.config/duskfox/deploy.env"
export DUSKFOX_DEPLOY_ENV="$HOME/.config/duskfox/deploy.env"
```

示例文件已默认开启设备管理，需要关闭时用文本编辑器将对应值改为 0；随后执行 sh deploy/linux/manage.sh upgrade qq，首次安装用 manage.sh up。后续换源码目录时继续传入同一个 DUSKFOX_DEPLOY_ENV。脚本不会改写该文件；Shell 中显式设置的环境变量仍优先。DUSKFOX_DEPLOY_ENV 指向不存在的文件会明确报错。
