# 构建与验证

以下命令默认从仓库根目录执行。先运行 `npm ci` 安装锁定的依赖。开发版和本地打包版可以共用既有数据，做测试时请使用临时配置目录。自动化测试会自行创建临时目录。

## Electron

| 命令 | 用途 |
| --- | --- |
| `npm start` | 启动本机开发版 |
| `npm test` | 运行 Node 测试、跨端一致性检查及 Electron 隐藏窗口测试 |
| `npm run package` | 在 macOS 上按当前架构打包，使用系统自带的 ditto 和 codesign |
| `npm run package:win` | 构建 Windows x64 便携 ZIP，需要 Windows 的 tar.exe 或 macOS 的 bsdtar |

打包结果在 `dist/<version>/`。Windows 包需要完整解压，再运行 `DemoRecorderStudio/DemoRecorderStudio.exe`。Windows 构建脚本会下载并校验与锁文件版本相符的 Electron 运行时。已有官方 ZIP 时可以运行 `npm run package:win -- --runtime-zip /path/to/electron-win32-x64.zip`，校验仍然生效。

桌面测试使用真实的 Electron 运行时。测试前会自动准备与锁文件匹配的 Electron 运行时。macOS 外观测试只在 Mac 上执行。没有本地 HAP 时，针对已编译 HAP 的核验会跳过。

## Chrome 扩展

```sh
npm run package:web
node --test test/web-recorder.test.cjs
```

三个包生成到 `dist/web-recorder-0.8.0/`，扩展版本取自独立的 Manifest。打包会检查每个脚本的语法，并逐文件比对 ZIP 内容。按[安装指南](guide.md#chrome)选择一版。源码目录 `web-recorder/unpacked` 对应普通版。

要测试真实扩展弹窗和归档，使用 Chrome for Testing 与临时配置。通过 `CHROME_FOR_TESTING` 指定浏览器可执行文件，`EXTENSION` 指向解压后包含 manifest.json 的目录。测试只使用本机模拟站点，输出位于 `.artifacts/web-recorder/`。在 macOS 上可执行以下命令。

```sh
export CHROME_FOR_TESTING="/path/to/Google Chrome for Testing"
mkdir -p .artifacts/extensions
for f in dist/web-recorder-0.8.0/*.zip; do unzip -oq "$f" -d .artifacts/extensions; done
EXTENSION=.artifacts/extensions/Web-Recorder-Single-0.8.0 node scripts/smoke-web-recorder.mjs
EXTENSION=.artifacts/extensions/Web-Recorder-0.8.0 node scripts/smoke-web-recorder.mjs --forms
EXTENSION=.artifacts/extensions/Web-Recorder-Auto-0.8.0 node scripts/smoke-web-recorder.mjs --auto
```

## 原生 macOS

需要 Apple Silicon Mac、macOS 14 或更新版本与可用的 Swift 工具链。部分互操作测试也会调用 Node.js。

```sh
swift test --package-path native-macos
native-macos/package-native.sh
```

原生版输出 `dist/native/原型行为分析-Native-macOS-arm64.zip`，其中包含桌面 UI、手机网页和录制脚本。直接执行 Swift 裸二进制会缺少这些资源。

两种 Mac 打包脚本（含 Electron 的 `--checkpoint` 测试版本）都只输出 ZIP。脚本校验签名和压缩包后才替换同名 ZIP，退出时会清理本次构建的临时 `.app`。打包不会修改已安装的应用。安装时解压对应 ZIP，将应用移到「应用程序」并替换旧版。两个版本均使用本地临时签名，未做 Apple 公证。

## HarmonyOS

使用 DevEco Studio 和与模板匹配的 SDK。当前配置以 API 26 为目标，最低兼容 API 20。首次构建前从仓库根目录准备本机配置。

```sh
npm run sync:harmony -- --check
cp -n native-harmony/build-profile.example.json5 native-harmony/build-profile.json5
```

在 DevEco Studio 中打开 `native-harmony/`，使用本机配置构建。模板不带签名。要安装到设备上，需在本机配置签名材料。若更改应用标识，也要同步更新 HAP 校验中的预期标识。实际的 `build-profile.json5` 已被忽略，只提交无签名模板。保持 `entry/build-profile.json5` 在版本控制中，它是模块构建配置。

在使用默认安装路径的 macOS 上，也可以运行以下命令构建未签名的调试包。

```sh
(
  set -e
  studio=/Applications/DevEco-Studio.app/Contents
  export JAVA_HOME="$studio/jbr/Contents/Home"
  export DEVECO_SDK_HOME="$studio/sdk"
  export PATH="$JAVA_HOME/bin:$studio/tools/node/bin:$studio/tools/ohpm/bin:$PATH"
  cd native-harmony
  ohpm install
  "$studio/tools/hvigor/bin/hvigorw" --mode module -p product=default \
    -p module=entry@default -p buildMode=debug assembleHap --no-daemon
)
HARMONY_HAP=native-harmony/entry/build/default/outputs/default/entry-default-unsigned.hap npm test
```

修改共享录制器、会话格式或 HTML 解析代码后，运行 `npm run sync:harmony` 更新生成资源，并一同提交。用 `npm run sync:harmony -- --check` 核对源文件和生成内容。重建 HAP 后再运行测试，以检测包内资源是否过期。

## 公开版本的验证范围

- macOS 上验证 Electron、Swift 测试、示例录制和本地打包。浏览器扫码与实体手机的触控、网络环境仍需单独验证。
- Windows x64 可在 macOS 上交叉打包。发布给用户前，需要在 Windows 上实际启动、导入、录制、回放并导出。
- HarmonyOS 可构建未签名 HAP 并检查权限与资源一致性。真机安装、扫码同步和离线录制需要另行验证。
- 公开版使用通用的旧版回放示例映射，未包含内部项目的专用适配表、测试原型或历史会话。旧会话的自动重演取决于对应的原型版本和适配逻辑。
