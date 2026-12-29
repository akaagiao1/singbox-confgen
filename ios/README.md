# sing-box 配置生成器 — iOS 客户端（喵星）

完整客户端，不是生成器套壳：confgen 界面（填节点，DNS / IPv6 / 分流按最佳实践配好）
加上内置的 sing-box 内核，生成配置后一键启动。和安卓版同一套界面、同一个内核版本。

- Bundle ID：`io.github.akaagiao1.confgen`，扩展 `io.github.akaagiao1.confgen.PacketTunnel`
- App Group：`group.io.github.akaagiao1.confgen`
- 系统：iOS 16+，iPhone（v1）
- 内核：sing-box **1.15.0-beta.6**（Libbox.xcframework，由 CI 从
  [SagerNet/sing-box](https://github.com/SagerNet/sing-box) 的 `v1.15.0-beta.6`
  tag 用官方流水线 `make lib_apple` 编译，iOS 切片含 `with_low_memory`）
- 许可证：GPL-3.0（仓库根目录 `LICENSE`；sing-box 内核与参考的
  sing-box-for-apple 平台层均为 GPL-3.0）

## 结构

- `App/` — SwiftUI 壳 + WKWebView。网页资源（仓库根 `dist/`）打包进
  `App/www`，以 `confgen://app/` 自定义 scheme 提供；注入同步垫片
  `window.ConfgenAndroid`（和安卓桥同形，另加 `platform()` 返回 `"apple"`），
  动作经 `WKScriptMessageHandler` 转发，状态/日志由原生推送回页面，
  网页代码与安卓版完全一致。
- `App/TunnelManager.swift` — App 侧的 BoxCore 对应物：VPN 配置
  （`NETunnelProviderManager`）启停/重载、状态机、以及经 App Group 里
  libbox 命令 socket（`command.sock`）订阅的实时速度/流量/连接数/分组/日志；
  节点切换与测速走 standalone command client。隧道连上后经隧道刷新规则集。
- `PacketTunnel/` — Packet Tunnel 扩展，内核跑在这里：
  `PacketTunnelProvider.swift`（libbox command server 生命周期、配置持久化、
  重载消息）+ `PlatformInterface.swift`（TUN 设置、默认接口监控、通知；
  shell/bridge/auto-redirect 等桌面功能明确拒绝，照安卓口径）。
- `Shared/Shared.swift` — 两进程共享的 App Group 路径、配置/错误文件、
  规则集本地化（把内置 remote 规则集指向打包的 `.srs` 副本，逻辑同安卓
  `BoxCore.localizeRuleSets`）。
- `project.yml` — XcodeGen 工程定义，生成的 `Confgen.xcodeproj` 不入库。
- `scripts/prepare-assets.sh` — 生成不入库的二进制资产：图标（解码安卓的
  `ic_catgirl.png.b64`）、规则集（`extract-rulesets.py` 从安卓
  `BundledRuleSets.kt` 提取 `.srs`，单一数据源）、网页资源（拷 `dist/`）。

## 构建（CI，未签名）

推到 `ios-client` 分支或手动触发 `.github/workflows/ios.yml`。CI 会：

1. 在 macOS runner 上编 Libbox.xcframework（Go 1.27.5，照官方
   `build_apple_library` job，只编 iOS 切片）；
2. `npm ci && npm test && npm run build`，准备资产，XcodeGen 生成工程；
3. `xcodebuild` 无签名构建真机版（有模拟器切片时一并构建模拟器版），
   打包 `singbox-confgen-ios-unsigned.ipa` 上传 artifact。

未签名 IPA 不能直接装机：iOS 隧道权限（Network Extension）必须用
**付费 Apple Developer 账号**签名，免费个人团队签不出这个权限。

## 签名装机（付费账号开通后，在 Mac 上）

1. Mac 上打开 Xcode → Settings → Accounts，登录已开通付费开发者计划的
   Apple ID，确认团队出现。
2. 准备构建输入（或直接下载 CI 的 libbox-ios artifact 解出
   `Libbox.xcframework` 放到 `ios/Frameworks/`）：
   ```sh
   npm ci && npm run build
   sh ios/scripts/prepare-assets.sh
   brew install xcodegen   # 没装过才需要
   cd ios && xcodegen generate && open Confgen.xcodeproj
   ```
   本地编内核（可选，费磁盘）：在 sing-box 仓库
   `make lib_apple TARGET=ios VERSION=1.15.0-beta.6 OUT=$PWD/dist`，
   把产物里的 xcframework 拷到 `ios/Frameworks/Libbox.xcframework`。
3. Xcode 里选 Confgen target → Signing & Capabilities → Team 选付费团队；
   PacketTunnel target 同样选。自动签名会自动注册 App ID、开通
   Network Extensions 与 App Groups 能力并生成描述文件。
4. iPhone 数据线连 Mac，顶部选你的 iPhone，⌘R 运行。首次启动点猫娘开关时
   系统会弹 VPN 配置授权，允许即可。
5. 之后更新：拉新代码后重复第 2 步的资产准备 + ⌘R；签名一年有效，
   不用像免费签名那样 7 天重装。

## 与安卓版的差异

- 内核不在 App 进程里，跑在 Packet Tunnel 扩展进程；主 App 靠 App Group
  文件 + libbox 命令 socket 与扩展通信。改配置/切模式走 provider message
  原地重载，隧道不断。
- 扩展有约 50MB 内存上限：内核用官方 Apple 构建（`with_low_memory`）+
  OOM killer 开启。规则集只打包安卓同款三份（geoip-cn、
  geosite-geolocation-cn、gfwlist），不要往配置里加大型规则集。
- 没有快捷磁贴/前台通知（iOS 系统 VPN 图标即状态指示）；导出的
  config.json 存到「文件」App 的喵星目录。
- v1 未申请 Wi-Fi 信息权限：SSID 相关规则看到的是空状态（同安卓无定位
  权限时）。未开 includeAllNetworks / 按需连接。
- 生成配置的目标平台由桥上报 `"apple"`，网页侧据此生成，安卓仍为
  `"android"`，网页版不变。

## 升级内核

改 `.github/workflows/ios.yml` 的 `CORE_VERSION` 和 sing-box checkout 的
`ref`，并对照新版 `experimental/libbox/platform.go` 确认
`PlatformInterface` / `CommandServerHandler` / `CommandClientHandler`
接口变化（Swift 签名以生成的 Libbox.swiftinterface 为准，CI 日志里有路径），
再发新包。
