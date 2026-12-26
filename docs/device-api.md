# Linux 设备标识管理

设备文件操作归 QQ 侧 `DeviceDomain` 所有，经 bridge、Fox driver 和控制台接口调用。Fox 不另存 MAC，也不读取 QQ 容器的文件。接口不属于 OneBot。

此功能只修改 QQ 的 `machine-info`，不修改网卡、容器 MAC、machine-id、账号或凭据。保存、删除、恢复与重启是独立请求。未修改 WebUI；后续入口为「设置 → 安全」。

## 路径和能力

QQ 数据根目录取绝对路径 `QQ_DATA_DIR`，缺省为当前运行用户的 `~/.config/QQ`。设备文件固定在该目录下的 `global/nt_data/msf/machine-info`。它不是 `QQ_BRIDGE_DATA_DIR`，也不是 `global` 目录本身。

文件格式仅支持 4 字节 BE 长度头 `17` + 17 字节 ASCII ROT13(MAC)，合计 21 字节。MAC 输入 trim 后转小写，格式必须为 `xx-xx-xx-xx-xx-xx`，冒号形式返回输入错误。其他文件格式会报告损坏；可先备份原字节再保存修复。

bridge contract 3 状态增加可选对象：

```json
{"capabilities":{"device":{"read":true,"write":false,"restart":false}}}
```

- `read`：Linux 原生实现存在，不依赖文件是否存在或合法。
- `write`：需 `QQ_BRIDGE_DEVICE_WRITE=1`。控制保存、删除、手动备份和恢复。
- `restart`：需 `QQ_BRIDGE_SUPERVISED=1`。部署方承诺 QQ 主进程退出后会被拉起，与写入开关独立。

标准 Docker Compose 与 `.env.example` 默认开启这两项，显式设为 `0` 可关闭；直接启动核心运行时而未配置环境变量时，两项仍关闭。示例使用 `exec qq` 和 `restart: unless-stopped`；其他启动方式需自行提供同等监督。sim/mock、非 Linux、旧 bridge 的设备能力缺省为 false，设备调用返回 501，既有功能继续使用。

设备能力不会写入旧 `features`。Fox 仅在设备访问边界处理缺省值，不重算整份运行时能力。

## 接口

路径相对于各自服务。bridge 使用既有 Bearer 鉴权；Fox 使用现有控制台会话/管理员鉴权，不提供匿名设备入口。

表中的结果是 bridge 载荷；Fox 成功响应在同一对象上添加 `ok:true`，失败使用既有 `ok:false,error` 包装并保留 `code` 和必要详情。

| 方法和路径 | 请求 | 成功载荷 |
|---|---|---|
| GET `/api/device` | 无 | 磁盘状态，见下例 |
| POST `/api/device/preview` | `{"mac":"02-11-22-33-44-55"}` | `mac,machineId,guid,guidBasis` |
| POST `/api/device/random` | `{}` | 同 preview；不保存 |
| PUT `/api/device/mac` | `{"mac":"02-11-22-33-44-55"}` | `changed,mac,guid,guidBasis,backup,restartRequired` |
| DELETE `/api/device/mac` | 无 | `removed,backup,restartRequired` |
| GET `/api/device/backups` | 无 | `{"items":[{"name":"...","createdAt":"...","size":21,"valid":true}]}` |
| POST `/api/device/backups` | `{}` | `name,createdAt,size,valid` |
| POST `/api/device/restore` | `{"name":"machine-info.bak.1795996800000-aabbccdd"}` | `restored:true,mac,guid,guidBasis,backup,restartRequired:true` |
| POST `/api/device/restart` | `{}` | 202 `{"accepted":true}` |

`createdAt` 为 UTC ISO 时间，备份名中的数字为 Unix 毫秒。备份仅以 basename 操作，不返回下载链接，不接受客户端路径。

### 磁盘状态

以下为 Fox 正常载荷示例，GUID 省略值不用于比对：

```json
{
  "ok": true,
  "platform": "linux",
  "machineInfoPath": "/home/node/.config/QQ/global/nt_data/msf/machine-info",
  "exists": true,
  "mac": "02-11-22-33-44-55",
  "machineInfoError": null,
  "machineId": "本机读取的文本",
  "machineIdSource": "/etc/machine-id",
  "guid": "32位小写hex参考计算值",
  "guidBasis": "machine-id",
  "capabilities": { "read": true, "write": false, "restart": false }
}
```

无文件：200，`exists:false`，`mac/guid/guidBasis/machineInfoError` 为 null，不创建目录或文件。

损坏文件：200，`exists:true`，`mac/guid/guidBasis` 为 null，`machineInfoError` 为 `{"code":"MACHINE_INFO_INVALID","message":"..."}`。保留写入修复入口。实际读取失败不会伪装为文件不存在。

显示的是磁盘 MAC。参考 GUID 为 `MD5(trim(machineId) + normalizedMac)`，不是 QQ 当前活动会话 GUID。machine-id 缺失或为空时 `machineId:null`，使用空串计算并返回 `guidBasis:"empty-machine-id"`；其他读取错误原样报告。

### 保存、备份、恢复

相同合法 MAC 保存为 `changed:false,backup:null,restartRequired:false`，不增加备份。原文件损坏时仍按原字节备份，再写入有效格式；损坏备份显示在列表中但不能恢复。

存在原文件时，备份成功才允许修改。临时文件排他创建、0600、写入后 fsync，再原子 rename；读回错误会回退并核对。原文件不存在则回退时移除本次创建的文件。回退失败单独报错，并保留备份名。

只在已有 QQ 数据根目录中创建缺少的子目录，新子目录 0700；不更改已有目录权限。目标和备份拒绝符号链接。

保存、删除、备份、恢复和重启共用进程内互斥。修改过程中第二个修改请求直接返回 `409 DEVICE_BUSY`，不排队。成功操作后保留最近 10 份可识别备份；清理失败只记 warning，不把已完成的修改伪装为失败。恢复源在替换和读回完成前不会被清理。

### 重启

```json
{"ok":true,"accepted":true}
```

202 只表示请求已接受。bridge 响应 `finish` 后才执行 QQ 主进程退出，不调用 logout、不写注销标记、不清理会话、不主动重新登录。接受后拒绝新的修改或重启请求，直到进程退出。

后续前端通过既有状态轮询观察 bridge instance 变化和连接恢复；恢复连接不以账号已授权为前提。重新 GET 设备状态确认磁盘 MAC 保留。保存不自动重启，不维护跨重启的待办状态；未恢复连接时提示等待或手动刷新，不自动重复重启。

### 错误

Fox 和 bridge 保留相同 HTTP 状态、code 和原因；Fox 外层另有 `ok:false`。

```json
{"ok":false,"error":"设备写入未启用 QQ_BRIDGE_DEVICE_WRITE=1","code":"DEVICE_WRITE_DISABLED"}
```

```json
{"ok":false,"error":"设备文件读回失败，已回退","code":"DEVICE_READBACK_MISMATCH","operation":"save","rolledBack":true,"backup":"machine-info.bak.1795996800000-aabbccdd","reason":"machine-info 读回内容不一致"}
```

| HTTP | code | 含义 |
|---|---|---|
| 400 | MAC_INVALID / BACKUP_NAME_INVALID | 输入格式错误 |
| 403 | DEVICE_WRITE_DISABLED | 写入未启用 |
| 404 | MACHINE_INFO_NOT_FOUND / BACKUP_NOT_FOUND | 手动备份无原文件，或指定备份不存在 |
| 409 | DEVICE_BUSY / BACKUP_INVALID | 修改/重启进行中，或备份内容损坏 |
| 501 | DEVICE_UNSUPPORTED / RESTART_UNSUPPORTED | 当前运行时不支持设备管理，或未承诺监督重启 |
| 500 | DEVICE_IO_ERROR | 实际 I/O 失败，包含 operation，错误保留原因 |
| 500 | DEVICE_READBACK_MISMATCH | 读回失败但已回退，rolledBack:true |
| 500 | DEVICE_ROLLBACK_FAILED | 回退失败，rolledBack:false；保留 backup、reason、rollbackError |

堆栈进入日志，不进入接口载荷。保存或恢复成功只表示磁盘操作完成、`restartRequired:true`，不表示登录问题已消除。

## 实现入口

- `runtime/bridge/kernel/device.cjs`：设备领域、文件、备份、参考计算和修改锁。
- `runtime/bridge/native-kernel.cjs`：显式门面。
- `runtime/bridge/routes/device.mjs`：bridge 路由。
- `runtime/bridge/capabilities.mjs`、`server.mjs`：能力报告、路由注册和响应完成回调。
- `runtime/bridge/native-kernel.d.cts`、`server.d.mts`：对应声明同步。
- `src/driver/types.ts`、`src/driver/bridge/device.ts`：类型契约和既有 transport 适配。
- `src/driver/bridge.ts`、`src/driver/bridge/transport.ts`：组合设备接口，保留 HTTP 状态、错误码与原因，支持 DELETE。
- `src/app.ts`、`src/webui/context.ts`、`src/webui/routes/device.ts`：控制台组合和路由。
- `src/webui/http.ts`、`src/webui/routes/index.ts`：既有错误包装的可选 code 和路由注册。
- `deploy/linux/compose.yaml`：路径及部署开关。
- `docs/device-api.md`、`docs/native-runtime.md`、`docs/feature-gap.md`：接口与功能状态说明。

没有新增依赖、进程管理框架或 OneBot 动作。输出目录为 1.2.3；按交接要求保留基底内部版本号，未推送、部署或重启实际 QQ。

## 验证

源码 `tsc --noEmit` 通过。临时目录与本机回环串接的 8 组验证通过：格式/预览/随机只读、保存与修复、备份恢复/删除幂等、保留数量、备份和原子替换失败、读回/回退失败、修改互斥、旧能力/模拟运行时/接口错误与响应完成后重启回调。

完整 `tsc -p tsconfig.json --noEmit` 留有基底错误：`tests/record.test.ts:7` 导入了不存在的 `RecordSegment`。没有修改该无关测试。

Windows 拒绝创建文件符号链接，因此链接场景未实测；Linux 文件权限及真实 QQ 保存后是否覆盖文件也未实测。用户后续在有监督的 QQ 环境执行一次「保存 → 独立重启 → instance 变化 → GET 确认 MAC → 登录观察」即可核对实际生效行为。
