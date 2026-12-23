# Demo Recorder Studio ｜ 原型行为分析

用桌面端录制离线原型，用手机扫码把测试交给参与者，也可以直接在 Chrome 录制已部署的网页。访谈结束后，沿着操作路径回到每次点击、停顿和折返。

**[下载 v0.10.0](https://github.com/BossXuInChina/demo-recorder-studio/releases/tag/v0.10.0)** · [多端安装与使用教程](docs/guide.md) · [下载离线示例](https://github.com/BossXuInChina/demo-recorder-studio/releases/download/v0.10.0/trail.html) · [从源码构建](docs/build.md) · [第三方声明](THIRD_PARTY_NOTICES.md)

[![《下一位》原型行为分析产品短片，点击下载 MP4](docs/next.jpg)](https://github.com/BossXuInChina/demo-recorder-studio/releases/download/v0.10.0/Next-v3-1080p60.mp4)

[下载《下一位》V3 · 30 秒 · 1080p60 · 有声 MP4](https://github.com/BossXuInChina/demo-recorder-studio/releases/download/v0.10.0/Next-v3-1080p60.mp4)　片中展示了扫码测试、连续访谈和回看第一场的过程。编号、时间和二维码均为演示内容。

> **《下一位》音乐与音效**　《Pocket Logic》《Offset Cut》《Paper Light》由 [Google Flow Music](https://www.flowmusic.app/)（Lyria）生成。影片选用《Pocket Logic》配乐，并从三首曲目中采样制作音效。音乐剪辑、音效设计与混音由 BossXu 完成。

## 选择你的设备

| 平台 | 下载与使用 |
| --- | --- |
| Mac · Apple Silicon | [原生版 · macOS 14+](https://github.com/BossXuInChina/demo-recorder-studio/releases/download/v0.10.0/DemoRecorderStudio-0.10.0-macOS-Native-arm64.zip) 或 [Electron 版 · macOS 13+](https://github.com/BossXuInChina/demo-recorder-studio/releases/download/v0.10.0/DemoRecorderStudio-0.10.0-macOS-Electron-arm64.zip)，均为临时签名、未公证 |
| Windows x64 | [便携测试版](https://github.com/BossXuInChina/demo-recorder-studio/releases/download/v0.10.0/DemoRecorderStudio-0.10.0-Windows-x64.zip)，完整解压后运行 |
| 手机浏览器 | [跟随桌面端扫码配对](docs/guide.md#phone)，无需安装 |
| Chrome 120+ | [单页签版](https://github.com/BossXuInChina/demo-recorder-studio/releases/download/v0.10.0/Web-Recorder-Single-0.8.0.zip) · [普通版与自动跨站版的选择和权限](docs/guide.md#chrome) |
| HarmonyOS | [开发者调试包与签名说明](docs/guide.md#harmony)，未签名 HAP 需要本机开发签名 |

## 快速开始

装好桌面版后，从第 1 步开始。开发者也可以先[在本机运行源码](#source)。

1. 在「导入 HTML / ZIP」中选择 [examples/trail.html](examples/trail.html)。这是一个完全离线的三页示例，不需要账号或接口。
2. 点击「开始录制」，依次操作「收藏 → 查看路线 → 返回 → 查看路线 → 加入行程 → 继续探索」。
3. 停止录制，选择「查看本次报告」。在「操作截图墙」点击某一步，或从「全流程大图」回到对应的访问记录。

下图来自 Electron 示例录制。相同页面在不同时刻反复出现时，流程图保留每次访问，方便看出用户在哪一步折返。

![山行手册中从发现页进入路线详情、返回、再次进入并加入行程的六次页面访问](docs/flow.png)

## 能做什么

- **组织测试**。拖入单个 HTML、完整目录或 ZIP。用作战室管理一组原型，在会话库查看、筛选和批量处理访谈。
- **还原操作**。按时间查看点击、滚动、按键和页面变化。记录与逐步截图配合使用，回放可跳转、暂停和变速。
- **识别缺图**。现场截图、后台重演得到的参考图和缺图分别标注。原型版本不匹配或缺少必要状态时，保留操作和原因。重演参考图不能证明参与者当时看到了什么。
- **导出报告**。支持 JSON、Markdown、带缩略图的流程 SVG 和全景 PNG。长图宽度可选 1920 或 3840 像素，高度随内容变化，超过单页画布限制时按整行分页。

## 如果访谈意外中断

- **桌面端重启后**，在会话库查找「中断恢复」。Electron 和原生 macOS 会从本地草稿找回已完整写入、编号连续的步骤，并保留已有现场截图。未写入的操作和结束时间无法推断。旧版本只有截图、没有操作日志的草稿无法用此方法恢复。
- **手机网页暂存失败时**，先保留当前页面，按「重试本机保存」后再「继续录制」。已采集、已保存、桌面端已确认的数量会分开显示。未保存的操作还在内存中，关闭页面可能丢失。可以单独导出已保存步骤的副本。
- **手机网页断网时**，可以继续当前原型。如果已经发出切换请求但没有收到确认，录制会暂停。重连后点「重试切换」，核对成功后再进入新原型。
- **连点缺图时**，桌面端使用本机保留的点击间隔重演。旧记录只有总时长时会估算间隔。无法核实操作结果时保留缺图及原因，以免把错误页面当作参考图。

<a id="source"></a>
## 在本机运行源码

桌面开发环境使用 Node.js 24 或 26 和 npm。首次启动需要下载 Electron 运行时。

```sh
git clone https://github.com/BossXuInChina/demo-recorder-studio.git
cd demo-recorder-studio
npm ci
npm start
```

## 一个仓库，分别构建

| 端 | 适合的场景 | 代码入口 |
| --- | --- | --- |
| Electron · macOS / Windows | 在电脑上录制、管理会话、重演和导出 | [src](src) · [ui](ui) |
| 原生 macOS | 通过 Swift、AppKit 和 WebKit 运行桌面工作台 | [native-macos](native-macos) |
| 手机浏览器 | 在可信局域网内扫描桌面端生成的一次性二维码，使用手机操作原型 | [mobile-web](mobile-web) |
| Chrome 扩展 | 在浏览器中独立采集网页步骤、截图和可选的无声视频，将归档导回桌面 | [web-recorder](web-recorder) |
| HarmonyOS | 在设备上导入、录制、扫码配对或导出 `.drsession` 会话包 | [native-harmony](native-harmony) |

桌面、手机网页和 HarmonyOS 共用 [shared](shared) 中的录制与识别逻辑。手机网页由桌面端提供，无需另行部署。Windows x64 与 HarmonyOS 的构建验证范围见[构建说明](docs/build.md)。

## 怎样让报告更容易读

普通 HTML 可以直接导入。能修改原型时，在当前页面和关键控件上加两处静态标注，报告就能用产品里的名称描述这一步。

```html
<main data-recorder-view="路线详情">
  <button id="save" data-recorder-label="加入行程">加入行程</button>
</main>
```

同一时刻只展示当前页面的标注容器。控件标识尽量保持稳定。不要把参与者姓名、联系方式或输入值拼到标注里。

## 数据与许可

录制前请获得参与者同意，优先使用模拟数据。截图可能包含原型上显示的内容，访谈归档还可能包含原型文件。分享报告、提交问题或上传附件前，请逐项核对。手机配对只在可信网络内使用，结束后关闭手机录制服务。

本仓库公开源码，项目本身暂未指定开源许可证。第三方组件沿用各自的许可，详见[第三方声明](THIRD_PARTY_NOTICES.md)。
