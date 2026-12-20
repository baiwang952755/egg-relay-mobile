# 🥚 Egg Relay Mobile · 手机管理助手

**想给朋友发 Key？掏出安卓手机就能办。** 只要你已经搭好了 Egg Relay，手机也能连上管理后台，就能在 App 里创建 Key、设置额度，再把地址和 Key 一起复制给朋友。

[📥 直接下载安卓版 v1.1.7](https://github.com/baiwang952755/egg-relay-mobile/releases/download/v1.1.7/EggRelay-Mobile-v1.1.7-release.apk) · [查看最新版本和校验文件](https://github.com/baiwang952755/egg-relay-mobile/releases/latest)

## ✨ v1.1.7 有什么新变化？

- **朋友用了多少次？** 在密钥页直接看每把 Key 本周期的用量。点「查/改额度」还能看到各模型的使用进度。服务端没提供数据时会显示「暂无统计」，只返回一部分时会标出统计了几把 Key。
- **账号池还剩多少额度？** 打开「运行情况」，蓝条看剩余调用次数，绿条看剩余 Token。需要服务端支持号池统计，未设置 Token 上限的模型不显示绿条。
- **出错的请求用了多少 Token？** 勾选「仅失败」，输入、输出和总 Token 会跟着筛选更新。统计覆盖所有符合条件的日志，下面的明细最多展示最近 60 条。

## 🙋 我需要装吗？

- **你负责给朋友发 Key**，可以装。原作者的方案 A（自己用 Docker、电脑或云服务器部署）和方案 B（Windows 桌面整合版）都有对应的连接说明。
- **你只是收到朋友发来的 Key**，不用装。把朋友给你的地址和 Key 填进酒馆等聊天软件就行。
- **你还没搭建 Egg Relay**，请先看下方的原作者教程。这个 App 只负责管理，电脑或服务器上的 Egg Relay 仍要保持运行。

## 📱 手机上能做什么？

- 创建、暂停、恢复或删除 Key，一键复制发给朋友的连接信息。
- 给每个人设置可用模型、使用次数和到期时间。
- 查看最近的调用记录和报错，帮朋友排查为什么连不上。
- 保存多台服务器，切换后分别管理。

## 🍚 第一次怎么用？

1. **下载安装。** 点上面的安卓下载链接，安装文件名以 `.apk` 结尾。若从发布页下载，展开 **Assets**，选 APK 即可。
2. **添加服务器。** 打开 App，点「+ 添加新服务器」，填入手机能访问的管理后台网址和管理员密码。找不到就展开「后台网址和密码去哪找？」。
3. **检查连接。** 连接成功后，确认服务器名称和密钥列表。管理多台服务器时，先看清当前选中的是哪一台。
4. **发出第一枚 Key。** 点「+ 发新 Key」，填朋友的备注名，选好有效期和模型，创建后复制连接信息，私发给本人。也可以先给自己发一枚短期 Key，试完再撤销。

<details>
<summary>连不上？先看地址和密码有没有填对</summary>

**地址怎么填？** 先在手机浏览器里试着打开管理后台。

- 有固定管理域名，用自己的 HTTPS 管理地址。若用临时隧道，复制电脑端显示的完整管理链接，保留 `/portal-…` 这一段。
- 在家里或使用 Tailscale 时，用手机能访问的电脑私网地址。电脑上的 `127.0.0.1` 在手机上指向手机自己。
- 朋友聊天用的 `/v1` 和查额度用的 `/my` 都不能用来登录管理后台。

**密码去哪找？** Windows 桌面版先看设置向导。DIY 版查看部署配置里的 `GATEWAY_ADMIN_PASSWORD` 或网关数据目录中的 `.admin_password`。具体位置取决于安装方式。

如果使用固定域名，请检查域名后缀、管理前缀、隧道路由顺序和源站端口。优先使用 HTTPS 或加密私网，别把管理端口 3001 直接开放给整个互联网。

</details>

> **分享前看一眼剪贴板。** 只把朋友自己的 Key 和使用地址私发给本人。管理员密码、后台链接、Portal 令牌和 Cookie 请留给自己，发截图或提 Issue 时记得遮住。

## 原作者与上游项目

感谢以下项目的作者及贡献者提供 Egg Relay 网关、管理接口和部署文档。

| 方案 | 上游作者账号 | 项目与文档 |
| --- | --- | --- |
| A · 双端 DIY 版 | [sumo-yunran](https://github.com/sumo-yunran) | [egg-relay](https://github.com/sumo-yunran/egg-relay) · [部署与管理手册](https://github.com/sumo-yunran/egg-relay/blob/main/docs/DEPLOY_AND_ADMIN_GUIDE.md) |
| B · Windows 桌面整合版 | [su-moyun](https://github.com/su-moyun) | [egg-relay-desktop](https://github.com/su-moyun/egg-relay-desktop) · [官方下载](https://github.com/su-moyun/egg-relay-desktop/releases) |

本仓库独立维护手机端，通过管理接口连接上述服务。本客户端为非官方版本。已对照两版管理接口，尚未逐个发行包进行真机联调。超管全额等扩展功能取决于服务端支持。

## 从源码构建

使用 Node.js 22、JDK 21 和 Android SDK 35，配置 JAVA_HOME 与 ANDROID_HOME。在仓库根目录运行以下命令。

~~~sh
npm ci
npm test
npm run build
npx cap sync android
cd android
./gradlew assembleDebug
~~~

Windows PowerShell 的最后一步使用 .\gradlew.bat assembleDebug。调试包位于 android/app/build/outputs/apk/debug/，签名与正式包不同。

自行构建正式版时，请使用自己的签名文件。通过环境变量 EGG_RELEASE_STORE_FILE、EGG_RELEASE_STORE_PASS、EGG_RELEASE_KEY_ALIAS 和 EGG_RELEASE_KEY_PASS 配置签名，再运行 assembleRelease。不要提交密钥库或密码。

## 项目范围

源码包含前端、Android 工程、凭据存储插件和回归测试。上游服务端由各自仓库维护。Capacitor 组件许可见 [CAPACITOR-LICENSES.txt](CAPACITOR-LICENSES.txt)。本仓库尚未为自有代码指定开源许可证。
