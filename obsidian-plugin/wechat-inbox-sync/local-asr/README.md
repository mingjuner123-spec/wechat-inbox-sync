# 本地转写方案

这个目录用于准备“无 API、本地转写”的 Windows/macOS 方案。插件会把音频/视频先下载到本机临时目录，再调用本地引擎转写，转写完成后删除临时文件。

## 默认引擎（Windows / macOS）

Windows 和 macOS（Apple 芯片与 Intel）默认使用 SenseVoice-Small int8
（sherpa-onnx 原生程序 + Silero VAD）：准确度和速度都优于原来的 Whisper small，
且不需要 Python 环境。macOS 使用 universal2 原生程序，一个安装包同时支持两种架构。

安装脚本：

```text
install-sensevoice-native.ps1   # Windows：解压原生运行时、模型和 VAD
install-sensevoice-native.sh    # macOS：同上，只接受插件授权下发的国内下载包
transcribe-sensevoice.ps1/.sh   # 新的 transcribe.ps1/.sh，解析原生输出并写 .segments / .engine.json
transcribe-sensevoice-python.ps1# Windows 原生不可用时回退到 Python SenseVoice
transcribe-whisper.ps1/.sh      # 安装时自动保留的 Whisper 兜底脚本
```

回退顺序是：原生 SenseVoice → Python SenseVoice（如果存在）→ Whisper。
`transcribe.ps1` 始终是当前生效的入口，原有 Whisper 实现不会被删除。
关闭/恢复 SenseVoice 可以运行 `disable-sensevoice.ps1` / `enable-sensevoice.ps1`。

## Windows 一键安装

在 PowerShell 里运行：

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install-local-asr.ps1
```

安装脚本会下载：

- whisper.cpp Windows 版本
- ffmpeg
- Whisper small 模型

默认安装到：

```text
%USERPROFILE%\.wechat-inbox-local-asr
```

插件默认命令：

```text
powershell -NoProfile -ExecutionPolicy Bypass -File "$env:USERPROFILE\.wechat-inbox-local-asr\transcribe.ps1" -InputPath {input} -OutputPath {output} -Language {language}
```

## macOS 一键安装

在终端里运行：

```bash
/bin/bash ./install-local-asr-macos.sh
```

安装脚本会通过 uv（自动安装 Python）完成环境搭建，无需手动安装 Homebrew。

安装内容：

- Python 3.12（如系统无可用 Python 则自动下载）
- whisper.cpp（通过 Python wheel）
- ffmpeg（通过 Python imageio-ffmpeg）
- Whisper small 模型

默认安装到：

```text
$HOME/.wechat-inbox-local-asr
```

插件默认命令：

```text
/bin/bash "$HOME/.wechat-inbox-local-asr/transcribe.sh" --input {input} --output {output} --language {language}
```

苹果芯片（M1/M2/M3）和 Intel Mac 都可使用，无需额外配置。

## 适用范围

- 适合不想配置腾讯云、阿里云、豆包 API 的用户。
- 对 30 分钟以上音频会比较吃电脑性能，首次运行也会更慢。
- 识别质量和速度取决于电脑性能、模型大小和原始音频质量。
