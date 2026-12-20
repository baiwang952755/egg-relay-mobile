# Egg Relay Mobile

面向 Egg Relay 管理员的第三方 Android 客户端。可在手机上切换服务器、管理朋友的 API 密钥、调整模型配额和白名单、查看调用日志。使用前需自行部署 Egg Relay。只使用 API 的朋友无需安装本应用。

## 原作者与上游项目

感谢以下项目的作者及贡献者提供 Egg Relay 网关、管理接口和部署文档。

| 方案 | 上游作者账号 | 项目与文档 |
| --- | --- | --- |
| A · 双端 DIY 版 | [sumo-yunran](https://github.com/sumo-yunran) | [egg-relay](https://github.com/sumo-yunran/egg-relay) · [部署与管理手册](https://github.com/sumo-yunran/egg-relay/blob/main/docs/DEPLOY_AND_ADMIN_GUIDE.md) |
| B · Windows 桌面整合版 | [su-moyun](https://github.com/su-moyun) | [egg-relay-desktop](https://github.com/su-moyun/egg-relay-desktop) · [官方下载](https://github.com/su-moyun/egg-relay-desktop/releases) |

本仓库独立维护手机端，通过管理接口连接上述服务。本客户端为非官方版本。已对照两版管理接口，尚未逐个发行包进行真机联调。超管全额等扩展功能取决于服务端支持。

## 第一次使用

1. 在本仓库 Releases 的 Assets 下载 EggRelay-Mobile-v1.1.4-release.apk。可对照 SHA256SUMS.txt 验证文件。已安装同签名旧版的用户可尝试覆盖升级。
2. 先在手机浏览器确认能打开自己的管理入口。使用部署时配置的 HTTPS 管理域名、受信任的私网地址，或网关提供的完整临时管理链接。朋友的 /v1 接口、/my 页面以及电脑的 127.0.0.1 均不能直接当作手机管理网址。
3. 添加主机，输入管理地址与管理员密码。桌面版先查设置向导，DIY 版查看部署配置 GATEWAY_ADMIN_PASSWORD 或网关数据目录中的 .admin_password。实际目录和监听地址由部署决定。
4. 确认当前主机无误，再创建一枚短期测试密钥，验证调用后撤销。分享前检查剪贴板内容，只把朋友自己的密钥和访问入口私下交给本人。

若使用固定域名，请确认域名后缀、管理前缀、路由优先级与源站端口符合实际配置。优先使用加密私网或 HTTPS。请勿将 3001 管理端口向整个互联网开放。不要在 Issues 中粘贴管理地址、密码、Portal 令牌、Cookie 或完整密钥。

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

