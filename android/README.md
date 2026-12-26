# sing-box 配置生成器 — Android 客户端

完整客户端，不是生成器套壳：confgen 界面（填节点，DNS / IPv6 / 分流按最佳实践配好）
加上内置的 sing-box 内核，生成配置后一键启动，不用再导出到别的客户端。

- 包名：`io.github.akaagiao1.confgen`
- 架构：arm64-v8a only（v1），minSdk 24，compileSdk / targetSdk 36
- 内核：sing-box **1.15.0-beta.6**（libbox.aar，由 CI 从
  [SagerNet/sing-box](https://github.com/SagerNet/sing-box) 的 `v1.15.0-beta.6`
  tag 用官方流水线 `make lib_android TARGET=android/arm64` 编译）
- 许可证：GPL-3.0（仓库根目录 `LICENSE`；sing-box 内核为 GPL-3.0-or-later，
  分发 APK 时源码即本仓库）

## 结构

- `app/src/main/java/io/github/akaagiao1/confgen/MainActivity.kt` —
  单 Activity + WebView，网页资源从 `assets/www` 以
  `https://appassets.androidplatform.net/` 提供（安全上下文，localStorage 可用）；
  `window.ConfgenAndroid` JS 桥：`start / stop / getStatus / saveConfig / coreVersion`。
- `ConfgenVpnService.kt` — `VpnService` + libbox `PlatformInterface`
  （openTun 照官方 SFA；shell / bridge / auto-redirect 等 root 功能明确拒绝）。
- `BoxCore.kt` — 内核生命周期、状态机、前台通知、配置持久化
  （`filesDir/config.json`，`allowBackup=false`，节点凭据不进备份）。
- `DefaultNetworkMonitor.kt` / `LocalResolver.kt` — 底层网络跟踪与本地 DNS，
  简化自 SFA，无 coroutines 依赖。
- 网页侧桥接在仓库根 `src/android-bridge.ts`，`src/App.tsx` 在桥存在时
  显示安卓控制条；普通网页版行为不变。

## 构建

沙箱/本地没有 Java、Go、Android SDK 时走 CI：推到 `android-client` 分支
或手动触发 `.github/workflows/android.yml`（workflow_dispatch）。CI 会：

1. 编 libbox.aar（Go 1.27.5、NDK r28、JDK 17、Kotlin 2.4.10，照官方
   `build_android_library` job）；
2. `npm ci && npm test && npm run build`，并用 beta.6 官方二进制跑
   `npm run check:singbox` 做配置兼容门禁；
3. 把 `dist/` 拷进 `android/app/src/main/assets/www`，libbox.aar 放
   `android/app/libs/`，Gradle 9.7.0 打 debug APK（可直接安装）；
4. APK 上传 artifact，并发布到 prerelease `android-test`：
   `singbox-confgen-android-arm64-debug.apk`。

本仓库没有 Gradle wrapper jar，CI 用 `gradle/actions/setup-gradle` 的
Gradle 9.7.0 直接跑 `gradle -p android :app:assembleDebug`。

### 本地构建

需要 JDK 17、Android SDK（platforms;android-36、build-tools;36.0.0）、
Gradle 9.7.0，以及先备好两个生成物（均被 .gitignore 忽略）：

```sh
# 1. 网页资源
npm ci && npm run build
mkdir -p android/app/src/main/assets/www
cp -r dist/. android/app/src/main/assets/www/

# 2. 内核：从 sing-box v1.15.0-beta.6 编 libbox.aar（需 Go 1.27.5、NDK r28、Kotlin 2.4.10）
#    在 sing-box 仓库里执行，产物 dist/arm64/libbox.aar 拷到 android/app/libs/
make lib_android TARGET=android/arm64 VERSION=1.15.0-beta.6 OUT=$PWD/dist/arm64

# 3. 打包
gradle -p android :app:assembleDebug
```

升级内核时改 `.github/workflows/android.yml` 的 `CORE_VERSION` 和
sing-box checkout 的 `ref`，并确认 `check:singbox` 门禁与
`PlatformInterface` 接口变化（对照新版 `experimental/libbox/platform.go`
和 SFA 用法）都过，再发新包。
