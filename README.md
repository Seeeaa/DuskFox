# DuskFox

【oioi注意，不要用新号！零级一级号在任何框架下都是秒死。如果设备曾经死过号就先去DF账号页拉到底改一个随机mac并保存（避免设备识别，同理账号红登录也可以改mac避免设备标记】

（双进程登录）在 Linux Docker （win环境用docker desktop（好像是叫这个，反正win环境起linux，linux的qqnt在各个意义上都不好被抓）里跑官方 QQ 客户端，把消息转成 OneBot v11，给 AstrBot、maimai （好用）这类框架用，带网页控制台。

架构比较保守怕死，登录层可以选原生qq登录，设置页也有静默和抖动（虽然说不知道有没有用）目前是 Linux x86_64 的内测（吗，我bot号连上30天了我不知道）阶段，建议用测试号（至少真人用过或者有较高qq等级），机器留 2 GiB 以上可用内存。

这个项目跟腾讯没有隶属或授权关系，仅供学习研究使用。往 QQ 客户端里注入进程可能违反腾讯的用户协议，后果自负。

## 启动

```bash
git clone https://github.com/Seeeaa/DuskFox.git
cd DuskFox
docker compose -f deploy/linux/compose.yaml up -d --build
docker compose -f deploy/linux/compose.yaml exec -T fox node -p "JSON.parse(require('fs').readFileSync('/state/config/webui.json','utf8')).token"
```

最后一条命令输出的令牌用来登录 `http://127.0.0.1:16084/`，进去以后在账号页扫码。服务器不在本机的话，用 SSH 隧道把 16084 和 13000 转出来。

OneBot 的 HTTP 和 WebSocket 默认开在本机 13000，把地址和配置里那枚令牌填到框架的适配器里就能连。

构建时会从 QQ 官方地址下载固定版本的客户端，所以要能连外网。下载不通的话，可以参考 [Docker 部署说明](deploy/linux/README.md) 自己放一份同版本的 QQ.deb。

## 界面

第一页

<img src="docs/screenshots/overview.png" width="880" alt="控制台总览">

最后一页（中间好长懒得截了

<img src="docs/screenshots/about.png" width="880" alt="关于页">

## 现在能用的部分

文字、图片、语音、文件和合并转发、消息 ID、统计、请求事件、扫码状态。视频暂不提供（sbqq）。每项功能在真实 QQ 上验证到什么程度，以 docs/feature-gap.md 为准

## 邮件提醒

控制台设置页可以填自己的 SMTP 主机、账号和授权码，上线、掉线、运行错误三种提醒能分别打开。邮件由 Fox 进程直接发，QQ 掉线时也能发出去

## 文档

[安装与本地演示](docs/install.md) · [Docker 部署](deploy/linux/README.md) · [运行时接口](docs/native-runtime.md) · [能力现状](docs/feature-gap.md) · [许可](LICENSE)
