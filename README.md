<div align="center">

<img src="src-tauri/icons/128x128@2x.png" alt="CueCast Icon" width="96" height="96" />

# CueCast

**Windows 开源二合一商业级录屏工作室 & 系统级隐身语音提词器**

100% 本地离线运行 · 零外部 FFmpeg 依赖 · 支持 24H+ 无限时长流式录制 · MIT 开源

[![Release](https://img.shields.io/github/v/release/chenhuidun-dev/CueCast?style=flat-square&color=5e6ad2)](https://github.com/chenhuidun-dev/CueCast/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-30a46c?style=flat-square)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%2010%2F11%20x64-0078d4?style=flat-square)](#安装与下载)
[![Tech](https://img.shields.io/badge/Built%20with-Tauri%202%20%2B%20Rust%20%2B%20React-18181b?style=flat-square)](#技术架构)

</div>

---

## 为什么做 CueCast？

在 Windows 上做高质量教程、演示与口播视频，通常需要在多个工具之间来回切换：一个负责高颜值自动缩放录屏，一个负责防录屏悬浮提词，再导进剪映删气口和加字幕。

**CueCast** 基于 **Tauri 2 + Rust + React + WebGL2 + WebCodecs**，将整条「录屏 → 隐身提词 → 非破坏性精剪 → 硬件加速直出 MP4」工作流整合进一个 **~39 MB 单文件原生 Windows 应用**：

- **零云端依赖、零隐私上传**：录屏、双轨音频、摄像头画中画、离线中英双语语音跟随与字幕识别全部在本地完成。
- **开箱即用**：内置全部 Rust 底层采集与推理依赖，无需额外安装 FFmpeg 或 Python 环境。
- **商业级 Monochrome Pro 界面**：无边框一体化标题栏、深色 / 浅色双主题、全自研 Studio 音视频播放器与零原生浏览器控件体验。

---

## 核心特性

### 1. 系统级隐身提词器（100% 不入画）
- **真·防录屏隐身**：基于 Win32 `WDA_EXCLUDEFROMCAPTURE` + `LWA_ALPHA` 整窗透明度（规避 DWM 逐像素透明黑框问题），录屏与截屏均完全不可见。
- **离线实时语音跟随**：内置 **Sherpa-ONNX Zipformer** 中英双语流式模型，念到哪滚到哪、脱稿自动暂停等待、点击任意行即时定位。
- **多源导稿与断句**：支持导入 `.pptx`（自动提取演讲者备注）/ `.md` / `.txt`，内置零 API 本地气口断句，也可接入 DeepSeek / OpenAI / Ollama 兼容 API 智能断句。
- **全局热键控制**：支持显隐提词器、暂停/继续滚动、一键鼠标穿透。

### 2. Rust 原生多轨采集 & 24H+ 无限时长稳定性
- **三种采集模式**：全屏显示器（可视化多屏卡片）、单应用窗口（带实时窗口缩略图预览与跨 DPI 跟随）、可拖动空心选框自由区域录制。
- **纯净分轨独立落盘**：
  - 屏幕轨：`windows-capture`（WGC 硬件加速），支持隐藏系统光标（`WithoutCursor`）与隐藏采集黄框（`WithoutBorder`）。
  - 音频轨：独立 WASAPI 麦克风（`mic.wav`）与系统音频回采（`system.wav`），采用 **RF64 64-bit WAV** 突破传统 WAV 4GB / 6 小时上限，静音期按单调时钟补零防漂移。
  - 摄像头轨：独立流式 fMP4 写盘（`camera.mp4`），精确记录音画偏移。
  - 键鼠事件轨：流式 NDJSON 记录物理坐标归一化轨迹与组合快捷键（隐私保护，绝不记录普通打字与密码）。
- **长时间录制保护**：录制期间自动阻止系统休眠、每 10 秒磁盘剩余空间守护、可选自动分片（默认关闭，支持 `1H / 2H / 3H / 5H` 或自定义小时数无缝切段）、录制中自动最小化进托盘且隐藏任务栏图标。

### 3. 非破坏性高颜值编辑器 & GPU 硬编导出
- **智能自动缩放**：根据鼠标点击自动聚类生成丝滑弹簧缩放片段，支持时间轴拖拽移动/调宽/增删与焦点微调。
- **画布与画中画**：8 款精选渐变背景 + 自定义壁纸图、16:9 / 9:16 / 1:1 多画幅、圆角/边距/投影调节、圆形/圆角/宽屏摄像头画中画与四角定位、平滑矢量光标、点击波纹、快捷键气泡徽章。
- **音频精修 & 离线高精度字幕**：
  - 自动闪避（Auto-Ducking，开口说话自动压低 BGM）与人声响度均衡；
  - 一键检测并跳过静音气口（支持点击单条静音恢复、鼠标拖拽手删片段、首尾裁切）；
  - 内置 **SenseVoice-Small** 离线高精度带标点语音转字幕，自动生成 `.srt` 与 `.txt`，支持逐句微调与视频硬字幕烧录。
- **WebGL2 + WebCodecs 硬件加速流式导出**：支持 1080p / 2K / 4K / 原画质与 30/60fps，O(1) 恒定内存流式写盘，无需 FFmpeg。
- **零拷贝导入 & 极速项目库**：支持直接拖入或导入外部 `MP4 / MOV / MKV / WebM` 编辑；持久化 20 KB 静态首帧封面，百级项目 60fps 秒开；内置自研分轨播放器（倍速调节 + 资源管理器精准定位文件）。

---

## 界面预览

| 录制工作台 | 极速项目库（持久化首帧封面） |
| :---: | :---: |
| ![录制工作台](docs/screenshots/recorder.jpg) | ![极速项目库](docs/screenshots/library.jpg) |

---

## 安装与下载

前往 [GitHub Releases](https://github.com/chenhuidun-dev/CueCast/releases) 下载最新 `v1.0.0`：

| 版本 | 文件名 | 说明 |
| :--- | :--- | :--- |
| **Windows 安装版（推荐）** | `CueCast_1.0.0_x64-setup.exe` | 简体中文 NSIS 安装向导，免管理员权限双击即装，自动创建开始菜单与桌面快捷方式 |
| **绿色免安装便携版** | `CueCast_1.0.0_x64_portable.zip` | 解压即用，单文件无依赖 |

### 系统要求
- **操作系统**：Windows 10（2004 / Build 19041 及以上）或 Windows 11 64 位
- **运行环境**：Microsoft Edge WebView2 Runtime（Windows 11 默认内置，安装器会自动检测补齐）

### 默认全局快捷键（均可在偏好设置中自定义）

| 快捷键 | 功能 |
| :--- | :--- |
| `Alt + Shift + R` | 开始 / 停止录屏 |
| `Alt + T` | 显示 / 隐藏隐身提词器 |
| `Alt + Space` | 暂停 / 继续提词自动滚动 |
| `Alt + P` | 开启 / 关闭提词器鼠标穿透 |

---

## 技术架构

```mermaid
flowchart TB
    subgraph Rust["Rust 原生引擎 (Tauri 2)"]
        WGC["Windows Graphics Capture\nscreen.mp4 (H.264 硬件编码)"]
        WASAPI["WASAPI 双轨采集\nmic.wav & system.wav (RF64 64-bit)"]
        HOOK["低延迟键鼠钩子\nmouse_events.ndjson"]
        STEALTH["Win32 隐身层\nWDA_EXCLUDEFROMCAPTURE + LWA_ALPHA"]
        ASR["Sherpa-ONNX 离线推理\nZipformer 实时跟随 / SenseVoice 字幕"]
    end

    subgraph UI["React 19 + TypeScript 工作台"]
        REC["录制台 & 项目库\n零解码器持久化缩略图队列"]
        EDIT["非破坏性剪辑器\n脏标记按需渲染 Canvas"]
        EXPORT["Web Worker 导出管线\nWebGL2 合成 + Mediabunny WebCodecs 硬编"]
    end

    WGC & WASAPI & HOOK --> EDIT
    STEALTH & ASR --> REC
    EDIT --> EXPORT
```

---

## 本地编译与开发

### 前置依赖
- [Node.js](https://nodejs.org/) 20+
- [Rust](https://www.rust-lang.org/)（stable MSVC 工具链）
- Visual Studio Build Tools（勾选 **使用 C++ 的桌面开发**）

### 常用命令

```bash
# 1. 安装前端依赖
npm install

# 2. 启动开发模式（热重载）
npm run tauri dev

# 3. 运行自动化测试
npm test                                                    # 前端核心逻辑单测
cargo test --manifest-path src-tauri/Cargo.toml --lib       # Rust 后端单元测试

# 4. 构建正式版 Windows NSIS 安装器
npm run tauri build
```

构建产物输出位置：
- 独立可执行文件：`src-tauri/target/release/cuecast.exe`
- Windows NSIS 安装器：`src-tauri/target/release/bundle/nsis/CueCast_1.0.0_x64-setup.exe`

---

## 致谢

CueCast 的实现离不开以下优秀开源项目：
- [Tauri](https://tauri.app/) — 轻量跨平台桌面应用框架
- [windows-capture](https://github.com/NiiightmareXD/windows-capture) — 高性能 Rust Windows Graphics Capture 封装
- [Sherpa-ONNX](https://github.com/k2-fsa/sherpa-onnx) — 离线本地语音识别推理引擎
- [Mediabunny](https://github.com/Vanilagy/mediabunny) — 现代 WebCodecs 媒体封装与解复用库

---

## 交流与反馈

如果在使用过程中有任何问题、功能建议或新的想法，欢迎提交 [Issue](https://github.com/chenhuidun-dev/CueCast/issues)，也非常欢迎扫码加我微信好友一起交流：

<div align="center">
  <img src="docs/screenshots/wechat-qr.png" alt="微信交流二维码" width="220" />
</div>

---

## License

本项目基于 [MIT License](LICENSE) 开源。Copyright © 2026 chenhuidun.
