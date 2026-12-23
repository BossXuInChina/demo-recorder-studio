# 第三方组件与许可

以下声明适用于列出的第三方组件。各组件保留自己的版权和许可条款。

## 桌面界面

[字体许可文件](ui/fonts/LICENSES.txt)包含四个 WOFF2 文件的版权声明和 [SIL Open Font License 1.1](https://openfontlicense.org/open-font-license-official-text/) 英文全文。版本和版权信息以随附字体内嵌的元数据为准。

| 字体 | 版本 | 版权方 |
| --- | --- | --- |
| [Inter](https://github.com/rsms/inter) | 4.001 | The Inter Project Authors |
| [JetBrains Mono](https://github.com/JetBrains/JetBrainsMono) | 2.211 | The JetBrains Mono Project Authors |
| [Source Serif 4](https://github.com/adobe-fonts/source-serif) 正体和斜体 | 4.004 | Adobe Systems Incorporated，保留字体名 “Source” |

## 二维码

Electron 使用 [Project Nayuki 的 QR Code generator library](https://www.nayuki.io/page/qr-code-generator-library)。[随附源码](src/vendor/qrcodegen.cjs)开头保留了 Project Nayuki 的版权声明和 MIT 许可全文。

## HTML 解析与实体解码

HarmonyOS 的 [HTML 检查脚本](native-harmony/entry/src/main/resources/rawfile/studio/html-admission.js)由 [同步脚本](scripts/sync-harmony-shared.cjs)生成。它包含 htmlparser2 10.1.0（Chris Winberry，MIT）与 entities 7.0.1（Felix Böhm，BSD-2-Clause）的部分实现。许可原文保留在生成文件的开头。

entities 的码点解码逻辑改编自 Mathias Bynens 的 [he](https://github.com/mathiasbynens/he/blob/36afe179392226cf1b6ccdb16ebbb7a5a844d93a/src/he.js#L106-L134)。[he 的 MIT 许可](licenses/he-MIT.txt)也适用于 Electron 依赖中的这部分实现。

## Electron 运行时及依赖

Electron 发行包中保留运行时的 `LICENSE` 和 Chromium 组件的 `LICENSES.chromium.html`。下表列出当前 [npm 锁文件](package-lock.json)中的生产依赖。Electron 打包脚本会将这些包各自的 `LICENSE` 一并复制到对应的 `node_modules` 子目录。

| 组件 | 版本 | 许可 |
| --- | --- | --- |
| dom-serializer | 2.0.0 | MIT |
| domelementtype | 2.3.0 | BSD-2-Clause |
| domhandler | 5.0.3 | BSD-2-Clause |
| domutils | 3.2.2 | BSD-2-Clause |
| entities | 7.0.1、4.5.0（dom-serializer 内嵌依赖） | BSD-2-Clause |
| htmlparser2 | 10.1.0 | MIT |
| pend | 1.2.0 | MIT |
| yauzl | 3.4.0 | MIT |

yauzl 还包含两段改编代码，随包提供上游许可原文。

- `crc32.js` 改编自 Brian J. Brennan 的 [buffer-crc32](https://github.com/brianloveswords/buffer-crc32/tree/v0.2.13)，见 [MIT 许可](licenses/buffer-crc32-MIT.txt)。
- `fd-slicer.js` 改编自 Andrew Kelley 的 [node-fd-slicer](https://github.com/andrewrk/node-fd-slicer)，见 [MIT 许可](licenses/node-fd-slicer-MIT.txt)。

## Chrome 网页录制扩展

扩展在本机使用 [tldts 7.6.9](https://www.npmjs.com/package/tldts/v/7.6.9) 识别域名边界。三个扩展包均附带 [MIT 许可与版权声明](web-recorder/unpacked/tldts-LICENSE.txt)。此依赖仅用于扩展。
