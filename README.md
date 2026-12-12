# Demo Recorder Studio ｜ 原型行为分析

导入离线 HTML 原型，记录参与者如何操作，再从一张流程图回到具体的点击、停顿和页面变化。适用于原型评审、可用性测试和访谈复盘。

[快速开始](#快速开始) · [各端与构建方式](docs/build.md) · [离线示例](examples/trail.html) · [第三方声明](THIRD_PARTY_NOTICES.md)

![在逐步回放中查看山行手册的收藏操作、点击位置和会话摘要](docs/replay.png)

## 快速开始

桌面开发环境使用 Node.js 24 或 26 和 npm。首次启动需要下载 Electron 运行时。

```sh
git clone https://github.com/BossXuInChina/demo-recorder-studio.git
cd demo-recorder-studio
npm ci
npm start
```

1. 在「导入 HTML / ZIP」中选择 [examples/trail.html](examples/trail.html)。这是一个完全离线的三页示例，不需要账号或接口。
2. 点击「开始录制」，依次操作「收藏 → 查看路线 → 返回 → 查看路线 → 加入行程 → 继续探索」。
3. 停止录制，选择「查看本次报告」。在「操作截图墙」点击某一步，或从「全流程大图」回到对应的访问记录。

下图和页首截图来自同一次 Electron 示例录制。相同页面在不同时刻反复出现时，流程图保留每次访问，方便看出用户在哪一步折返。

![山行手册中从发现页进入路线详情、返回、再次进入并加入行程的六次页面访问](docs/flow.png)

## 能做什么

- **组织测试**。拖入单个 HTML、完整目录或 ZIP。用作战室管理一组原型，在会话库查看、筛选和批量处理访谈。
- **还原操作**。按时间查看点击、滚动、按键和页面变化。记录与逐步截图配合使用，回放可跳转、暂停和变速。
- **识别缺图**。现场截图、后台重演得到的参考图和缺图分别标注。原型版本不匹配或缺少必要状态时，保留操作和原因。重演参考图不能证明参与者当时看到了什么。
- **导出报告**。支持 JSON、Markdown、带缩略图的流程 SVG 和全景 PNG。长图宽度可选 1920 或 3840 像素，高度随内容变化，超过单页画布限制时按整行分页。

## 一个仓库，分别构建

| 端 | 适合的场景 | 代码入口 |
| --- | --- | --- |
| Electron · macOS / Windows | 在电脑上录制、管理会话、重演和导出 | [src](src) · [ui](ui) |
| 原生 macOS | 通过 Swift、AppKit 和 WebKit 运行桌面工作台 | [native-macos](native-macos) |
| 手机浏览器 | 在可信局域网内扫描桌面端生成的一次性二维码，使用手机操作原型 | [mobile-web](mobile-web) |
| HarmonyOS | 在设备上导入、录制、扫码配对或导出 `.drsession` 会话包 | [native-harmony](native-harmony) |

各端共用 [shared](shared) 中的录制与识别逻辑。手机网页由桌面端提供，无需另行部署。Windows x64 与 HarmonyOS 的构建验证范围见[构建说明](docs/build.md)。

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
