# 从第一次录制到访谈复盘

[下载 v0.10.0](https://github.com/BossXuInChina/demo-recorder-studio/releases/tag/v0.10.0) · [下载离线示例 trail.html](https://github.com/BossXuInChina/demo-recorder-studio/releases/download/v0.10.0/trail.html) · [自行构建](build.md)

| 手上有什么 | 从哪里开始 |
| --- | --- |
| 一个 HTML、一整个原型文件夹或 ZIP | [Mac 或 Windows 桌面端](#desktop) |
| 需要让参与者用自己的手机操作 | [手机浏览器扫码](#phone) |
| 已经上线的测试网站 | [Chrome 扩展](#chrome) |
| 需要在鸿蒙设备上离线录制 | [HarmonyOS 调试版](#harmony) |
| 已经录好一场访谈 | [回看和分享](#report) |

开始前先征得同意，用测试账号和模拟数据。下文使用虚构的「山行手册」，可以放心试一遍。升级前，先把重要访谈导出为归档并确认能读取，特别是需要更换扩展目录时。

<a id="desktop"></a>
## Mac 和 Windows

从发行页的 **Assets** 选择一个包。「Source code」供开发者使用。

| 设备 | 下载 | 安装 |
| --- | --- | --- |
| Apple Silicon，macOS 14 或更高 | [Mac 原生版](https://github.com/BossXuInChina/demo-recorder-studio/releases/download/v0.10.0/DemoRecorderStudio-0.10.0-macOS-Native-arm64.zip) | 解压，把「原型行为分析-Native」拖到「应用程序」，双击打开 |
| Apple Silicon，macOS 13 或更高 | [Mac Electron 版](https://github.com/BossXuInChina/demo-recorder-studio/releases/download/v0.10.0/DemoRecorderStudio-0.10.0-macOS-Electron-arm64.zip) | 解压，把「原型行为分析」拖到「应用程序」，双击打开 |
| Windows x64 | [Windows 便携测试版](https://github.com/BossXuInChina/demo-recorder-studio/releases/download/v0.10.0/DemoRecorderStudio-0.10.0-Windows-x64.zip) | 选择「全部解压」，打开 DemoRecorderStudio 文件夹，运行 DemoRecorderStudio.exe。保留旁边的文件和子目录 |

Mac 两版选一个即可。原生版采用系统 WebKit，需要和 Chrome 接近的渲染效果时选 Electron。两个 Mac 包都使用临时签名，未经 Apple 公证。Windows 包未做发行者签名。如果系统策略阻止运行，请核对来源和校验值，联系管理员或[从源码构建](build.md)。无需关闭系统安全防护。

### 做一次两场访谈

1. 下载页首的 `trail.html`，在桌面端点「导入 HTML / ZIP」选中它。出现「山行手册」后，填写访谈名称，例如「试走 001」。
2. 点「开始录制」。依次点「收藏 → 查看路线 → 返回」，等几秒，再点「查看路线 → 加入行程 → 继续探索」。
3. 试试宣传片中的交接。点「结束并开始下一位」，核对新名称，点「保存并开始下一位」。上一场会保存到会话库，下一场回到首个原型，重新计时。
4. 第二场直接进入路线并加入行程。点「停止录制」和「查看本次报告」。在「会话库」分别打开两场，看看第一场在哪一步折返。只有一位参与者时，第二步结束后直接停止录制即可。

![桌面端打开山行手册的单步操作截图](replay.png)

<a id="phone"></a>
## 手机浏览器扫码

适用于 iPhone、iPad、Android 和支持该网页的鸿蒙浏览器。手机不用装桌面包，也无需单独部署服务器。

1. 电脑和手机连入同一个可信局域网。先在电脑上导入示例，再打开「手机录制 → 开启服务」。按需允许本地网络访问。
2. 用手机相机扫**电脑上刚生成的一次性二维码**，在系统浏览器中打开。宣传片里的二维码仅作示意。选择原型，填写访谈名称，点「开始录制并交给受访者」。
3. 完成操作后，研究员长按录制圆点，点「结束并回传」。连续访谈可选「结束并开始下一位」。在电脑「手机录制」面板核对回传结果，再到会话库查看。
4. 确认数据已收到，再关闭手机页面和电脑上的服务。不要把二维码或配对链接发到群里。

**扫码连不上时**，确认电脑没有休眠、服务仍开着，两台设备之间允许互访。访客 Wi-Fi 可能隔离设备。重新获取配对码，或用「复制配对链接」在自己的测试手机打开。**断网或暂存失败时**，先保留页面。恢复网络后核对已保存和桌面已确认的步数。如出现「重试本机保存」，优先完成保存，必要时导出已保存的步骤。

<a id="chrome"></a>
## Chrome 网页录制

使用 Chrome 桌面版 120 或更高版本。扩展可独立使用，支持 HTTP 和 HTTPS 业务页。离线 HTML 请走桌面导入。**同一配置只装一版**。

| 下载 | 适用情况 | 录制范围与权限 |
| --- | --- | --- |
| [Single 单页签](https://github.com/BossXuInChina/demo-recorder-studio/releases/download/v0.10.0/Web-Recorder-Single-0.8.0.zip) | 首次体验，流程在一页内完成 | 仅当前页签，切出暂停，无调试权限 |
| [普通版](https://github.com/BossXuInChina/demo-recorder-studio/releases/download/v0.10.0/Web-Recorder-0.8.0.zip) | 预先知道允许录制的域名 | 声明调试权限，按需授权站点，支持混合站点 |
| [Auto 自动跨站](https://github.com/BossXuInChina/demo-recorder-studio/releases/download/v0.10.0/Web-Recorder-Auto-0.8.0.zip) | 测试流程跨站点、跨页签 | 声明所有网站访问权和导航权限，限专用测试配置使用。新页签可能以低帧率采集 |

1. 解压到长期保留的目录。在地址栏输入 `chrome://extensions`，打开「开发者模式」，点「加载已解压的扩展程序」，选中直接包含 `manifest.json` 的目录。固定扩展到工具栏。
2. 在获准测试的网页完成登录，再打开扩展。默认「设计验证」会保留未遮罩画面。「严格保护」只能尽量遮盖部分字段。两种模式都应避开真实客户信息和密码。选好范围，确认录制同意，点「开始录制」，看到 REC 再操作。
3. 点击扩展，选「停止并查看」。在「步骤截图」点选具体操作。需要核对动效时切到「连续视频」，仅录步骤时没有视频。
4. 点「导出访谈 ZIP」，解压。在桌面端打开「会话库 → 导入归档」，选中包含 `session.json` 和 `screenshots/` 的目录。桌面端读取步骤和图片，连续视频在扩展或 WebM 播放器里看。
5. 扩展本机只保留一场。确认归档完整后再删除本机副本，开始下一场。更换扩展目录前也要先导出。

[查看跨站配置、隐私模式、步骤整理与恢复指南](../web-recorder/README.md)

<a id="harmony"></a>
## HarmonyOS 调试版

[下载未签名 HAP](https://github.com/BossXuInChina/demo-recorder-studio/releases/download/v0.10.0/DemoRecorderStudio-0.10.0-HarmonyOS-debug-unsigned.hap) 供开发验证。兼容目标从 HarmonyOS 6.0.0（API 20）开始。日常试用优先选[手机浏览器](#phone)。

1. 真机安装需要开发签名。检出 v0.10.0，按[构建说明](build.md)准备无签名模板。用 DevEco Studio 打开 `native-harmony/`，在项目签名设置中配置自己的测试设备和签名，选择 entry 模块及设备后运行。发行页的未签名包不能直接点开安装。
2. 在「访谈准备」选「导入 HTML / ZIP」，选择本机示例和访谈入口。也可在已开启手机服务的 Mac 旁选择「扫码连 Mac」，扫描桌面配对码。需要断网使用时先确认原型显示「已可离线录制」。
3. 点「全屏开录，交给受访者」。完成后在研究员菜单入口长按一秒或连点三下，选「结束并保存」。
4. 找到已保存场次，配对后点「回传到 Mac」，也可选「保存到文件」或「系统分享 .drsession」，把会话包带回电脑导入。核对步数再清理本机副本。

<a id="report"></a>
## 从一张图回到某一步

打开第一场的「全流程大图」，找到第二次进入路线详情的位置。在「操作截图墙」选中对应步骤，查看操作前间隔、点击位置和下一页。长停顿提示值得回看，原因需要结合访谈判断。注意区分现场图、重演参考图和缺图。

![同一场访谈中两次进入路线详情的路径](flow.png)

- **给评审看**，打开「全景长图」导出 PNG，1920 像素适合一般阅读，3840 像素适合放大。超长内容可能分页。
- **给同事继续分析**，导出访谈归档，确认是否要包含原型。只需要文字时选 Markdown，处理结构化数据时选 JSON。
- **发出前**，逐张检查截图、名称和原型文件。请勿在公开 Issue 里附上真实访谈。

## 核对下载文件

下载同一版的 [SHA256SUMS.txt](https://github.com/BossXuInChina/demo-recorder-studio/releases/download/v0.10.0/SHA256SUMS.txt)。在下载目录运行相应命令，将输出和清单中同名文件的一行比较。

```sh
# macOS
shasum -a 256 DemoRecorderStudio-0.10.0-macOS-Native-arm64.zip
```

```powershell
# Windows PowerShell
Get-FileHash .\DemoRecorderStudio-0.10.0-Windows-x64.zip -Algorithm SHA256
```
