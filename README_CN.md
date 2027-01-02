# SynthV Agent Bridge

[English](README.md) · [简体中文](README_CN.md) · [下载](https://github.com/ExplodingUFO/synthv-agent-bridge/releases) · [更新日志](CHANGELOG.md)

[![CI](https://github.com/ExplodingUFO/synthv-agent-bridge/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/ExplodingUFO/synthv-agent-bridge/actions/workflows/ci.yml) [![许可证](https://img.shields.io/badge/license-Apache%202.0-blue)](LICENSE)

通过 MCP 把 AI 助手接入 **Synthesizer V Studio 2 Pro**。在编辑器里选中一句人声，让助手分析音高和力度、预览修改，再静默渲染，与参考人声逐段比较。

> “对比选中的乐句和参考人声，找出音高开始偏离的位置。试着微调这些音符，重新渲染后告诉我误差改善了多少。”

**[v0.8.4](https://github.com/ExplodingUFO/synthv-agent-bridge/releases/tag/v0.8.4)** 现在可以在独立工程里试调同一句的两个版本，逐版恢复原值，检查邻字变化，再导出等响盲听包。遇到叠唱时，助手会标出可疑的八度差异，分别评估参考轨的音高、节奏、吐字和力度。

## 一行安装并连接

先打开一次 Synthesizer V Studio 2 Pro 2.1.2 或更高版本。下方命令自动选择安装包，校验 SHA-256 并完成安装，随后为检测到的 **Codex、Claude Code 和 Cursor** 注册用户级 MCP 服务。所有项目都能使用。

**macOS 和 Linux**

```sh
curl -fsSL https://raw.githubusercontent.com/ExplodingUFO/synthv-agent-bridge/main/installer/connect.sh | sh
```

**Windows PowerShell**

```powershell
irm https://raw.githubusercontent.com/ExplodingUFO/synthv-agent-bridge/main/installer/connect.ps1 | iex
```

1. 在 SynthV 中选择 **脚本 → 重新扫描**，再选择 **SynthV Agent Bridge → Start SynthV Agent Bridge**。
2. 重启客户端，按提示启用服务。让助手运行 `sv_status`，确认 `connected` 和 `fresh` 均为 `true`。

每次修改客户端配置前都会在本机备份原文件，并显示备份路径。已有的同名服务会保留。装了新客户端后，重新运行上面的命令即可接入。

## 一行升级

断开正在使用的 MCP 连接，按系统选择一条命令。升级会保留原有客户端配置和上一版程序。完成后，在 SynthV 中重新扫描并启动 Bridge，再重连客户端。

**macOS 和 Linux**

```sh
curl -fsSL https://raw.githubusercontent.com/ExplodingUFO/synthv-agent-bridge/main/installer/connect.sh | sh -s -- upgrade
```

**Windows PowerShell**

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/ExplodingUFO/synthv-agent-bridge/main/installer/connect.ps1))) upgrade
```

<details>
<summary>查看连接、卸载与项目级安装</summary>

先断开正在使用的 MCP 连接。以下命令卸载由连接工具管理的服务、程序和脚本，保留备份及用户后续修改的配置。

```sh
curl -fsSL https://raw.githubusercontent.com/ExplodingUFO/synthv-agent-bridge/main/installer/connect.sh | sh -s -- uninstall
```

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/ExplodingUFO/synthv-agent-bridge/main/installer/connect.ps1))) uninstall
```

将末尾的 `uninstall` 换成 `status` 查看配置，`disconnect` 只移除自动添加的服务。备份位于用户数据目录的 `synthv-agent-bridge/backups`。

仅在一个项目中使用时，设置 `SYNTHV_AGENT_PROJECT` 后运行下面的项目安装命令。默认项目是用户主目录下的 `SynthV Agent Bridge`。自定义脚本目录可用 `SYNTHV_SCRIPTS_DIR` 指定。

```sh
curl -fsSL https://raw.githubusercontent.com/ExplodingUFO/synthv-agent-bridge/main/install.sh | sh
```

```powershell
irm https://raw.githubusercontent.com/ExplodingUFO/synthv-agent-bridge/main/install.ps1 | iex
```

</details>

## 离线安装包 v0.8.4

选择与你的电脑匹配的安装包。每份都包含 Node.js、MCP 服务、SynthV 脚本和离线安装器。

| 系统 | x64 | ARM64 | 解压后运行 |
| --- | --- | --- | --- |
| Windows | [Intel / AMD](https://github.com/ExplodingUFO/synthv-agent-bridge/releases/download/v0.8.4/synthv-agent-bridge-0.8.4-windows-x64.zip) | [Windows on Arm](https://github.com/ExplodingUFO/synthv-agent-bridge/releases/download/v0.8.4/synthv-agent-bridge-0.8.4-windows-arm64.zip) | 双击 `Setup.cmd` |
| macOS | [Intel](https://github.com/ExplodingUFO/synthv-agent-bridge/releases/download/v0.8.4/synthv-agent-bridge-0.8.4-macos-x64.zip) | [Apple 芯片](https://github.com/ExplodingUFO/synthv-agent-bridge/releases/download/v0.8.4/synthv-agent-bridge-0.8.4-macos-arm64.zip) | 双击 `Setup.command` |
| Linux | [x64](https://github.com/ExplodingUFO/synthv-agent-bridge/releases/download/v0.8.4/synthv-agent-bridge-0.8.4-linux-x64.tar.gz) | [ARM64](https://github.com/ExplodingUFO/synthv-agent-bridge/releases/download/v0.8.4/synthv-agent-bridge-0.8.4-linux-arm64.tar.gz) | 运行 `./Setup.sh` |

[版本说明](https://github.com/ExplodingUFO/synthv-agent-bridge/releases/tag/v0.8.4) · [SHA-256 校验文件](https://github.com/ExplodingUFO/synthv-agent-bridge/releases/download/v0.8.4/SHA256SUMS.txt) · [视频演示](https://www.bilibili.com/video/BV1kU3P6LEoF)

<details>
<summary>离线安装与手动配置 MCP</summary>

1. **安装**　先打开一次 SynthV。将安装包完整解压到一个可写的固定目录，运行安装器。MCP 服务会从这个目录启动，请保留整个文件夹。
2. **启动 Bridge**　在 SynthV 中选择 **脚本 → 重新扫描**，再选择 **SynthV Agent Bridge → Start SynthV Agent Bridge**。重启编辑器后可使用连接状态侧栏。
3. **接入助手**　将安装器生成的 `mcp-config.json` 中的服务条目添加到客户端的 MCP 设置。重新连接，让助手调用 `sv_status`，看到 `connected: true` 和 `fresh: true` 即可开始使用。

自定义安装路径时，在 SynthV 中选择 **脚本 → 打开脚本文件夹**，用 `--target` 将该文件夹传给安装器。

**升级**　先断开 MCP 连接，将新版解压到新目录并运行安装器。安装器会备份有变化的 Lua 脚本。按提示重新扫描并启动 Bridge，再用新目录中的配置连接客户端。

</details>

## 让助手参与调音

| 任务 | 可以直接这样说 |
| --- | --- |
| 查看乐句 | “列出选中乐句的音符边界和音高曲线，标出音符之间的间隙。” |
| 精细编辑 | “把最后两拍的响度逐渐抬高 2 dB，保留选区外的曲线点。先给我看预览。” |
| 对比人声 | “对齐这两段人声，比较音高走势、力度和颤音，告诉我有多少发声片段能相互匹配。” |
| 静默切片 | “把主唱与和声的第 12 到 18 秒分别保存为 WAV，再列出各自的频谱主峰。” |

编辑工程内容前可先预览，应用后会生成一条 SynthV 撤销记录。调整唱法时，先在编辑器里选好歌手，再把面板上的唱法名称告诉助手。

### 静默渲染与自动调音

停止播放，打开**渲染**面板，选择需要导出的音轨、WAV 格式和输出目录。macOS 通过辅助功能操作面板，Windows 使用 UI 自动化，Linux 可由桌面智能体接力。接力模式下，按任务给出的前缀导出文件，程序会自动继续分析。

SynthV 导出面板中勾选的全部音轨和混音。Bridge 核验新文件，按同一时间范围切分最多 8 条音轨，并在本机测量音高、响度与频谱。自动调音支持单个控制量或多个声线参数联合试调。每轮重新渲染，与参考人声比较，再用预留乐句复核联合试调结果。

<details>
<summary>在终端运行调音任务</summary>

复制[配置示例](docs/tune.example.json)为 `plan.json`，填写工程、参考音频、音轨、时段、控制量和目标。确认音频使用权后，将 `rightsConfirmed` 设为 `true`。在解压目录中先预检，再执行。

```sh
./runtime/node scripts/tune-vocal.mjs --config plan.json
./runtime/node scripts/tune-vocal.mjs --config plan.json --apply
```

Windows 使用 `.\runtime\node.exe`。在第二条命令末尾加上 `--restore` 可在测量结束后恢复原值。[调音参数与示例](docs/actions_cn.md#静默调音)

</details>

**试调一条乐句**　[配置候选](docs/actions_cn.md#单乐句联合试调)，在独立副本中用 `sv_command` 的 `run_phrase_trial` 预检并试唱 1–8 版。每版导出后恢复原值，生成等响盲听包。听完可以保留原版，也可以确认后单独提交一版。命令行仍支持 `scripts/try-phrase.mjs`。

**检查转谱、准备和声**　用 `sv_query` 的 `review_transcription` 定位重叠、间隙、短音和跳进。`plan_harmony_part` 按指定移调量或逐音音高生成新轨和独立音符组的写入参数，保留原有节奏与休止。

## 对照实际演唱

选中一句，提供主唱干声和可选的参考人声。试着告诉助手“听一下这个字和下一字的衔接，保留歌手音色，先给我两版等响试听。”

助手可以核对工程和 WAV 的时间轴，逐字测量发声、摩擦音和收尾，再分别判断参考轨的音高、节奏、吐字与力度是否可靠。对有八度疑点的音高先复核。用独立试验工程试唱时，每版导出后核验恢复结果，选定后再提交。[逐字分析与复听](docs/actions_cn.md#逐字分析与复听)

换一位歌手时，可以比较相对音高走向、力度、滑音和颤音。以目标歌手原始干声为基准设置音色变化上限，让调音循环自动渲染、筛选和复测候选。可选的本地歌声模型还能估计每个音素的起止位置。[本地歌声对齐和音色保护](docs/actions_cn.md#本地歌声对齐和音色保护)

安装包还支持[多参数试唱](docs/actions_cn.md#多参数试唱)、[人工标注校准](docs/actions_cn.md#校准音素起点)和[从叠唱中提取主声部候选](docs/actions_cn.md#提取主声部候选)。

## MCP 接口

**0.11.0 源码版**通过协议 v3 的 6 个工具提供 92 个动作，包括 33 个查询、50 个命令和 9 个界面动作。上方下载链接对应已发布的 v0.8.4。

在 macOS 上，`open_project` 直接将本地 `.svp` 交给指定的 SynthV 进程，无需 Finder 或文件选取窗口。

**在副本里试调。** 先保存工程，再让助手核对当前工程，用新的本地 `.svp` 路径预览 `create_trial_project`。执行后 SynthV 会另存并停留在副本。[工程文件操作](docs/actions_cn.md#工程文件操作)无法撤销，编辑前请重新核对当前工程。

一次读取最多 32 条参数曲线，预览局部融合并核对区间外的变化。[单乐句试调](docs/actions_cn.md#单乐句联合试调)可将最多 8 个候选与基准对照，检查音色漂移和留出片段。用 `analyze_vocal_acoustics` 测量音素级声学特征，用 `analyze_parameter_sensitivity` 估计歌手对单个参数和参数组合的响应。

使用 `sv_describe` 查看各动作的参数和可用状态。

| 工具 | 用途 |
| --- | --- |
| `sv_status` | 查看连接、编辑器能力和命令回执 |
| `sv_describe` | 查看动作目录、参数和目标上下文 |
| `sv_query` | 读取工程或分析本地音频 |
| `sv_command` | 管理工程文件、预览和应用编辑、渲染、切片 |
| `sv_ui` | 操作选区、视图和播放控制 |
| `sv_review` | 查看侧栏状态 |

MCP 服务通过本地文件与常驻的 Lua 脚本通信。SynthV 管理当前打开的工程，音频分析在本机完成。

## 从源码构建

安装 Node.js 20.10 或更高版本、npm 和 Git，然后运行以下命令。

```sh
git clone https://github.com/ExplodingUFO/synthv-agent-bridge.git
cd synthv-agent-bridge
npm run setup
```

stdio 启动命令为 `node dist/src/cli.js`。用 `npm run doctor` 检查连接，`npm run check` 运行测试。macOS 上的原生渲染助手通过命令行开发工具构建。

[动作参考](docs/actions_cn.md) · [源码安装](https://github.com/ExplodingUFO/synthv-agent-bridge/blob/main/docs/quickstart_cn.md) · [配置](https://github.com/ExplodingUFO/synthv-agent-bridge/blob/main/.env.example) · [架构](https://github.com/ExplodingUFO/synthv-agent-bridge/blob/main/docs/architecture-v3.md) · [安全](SECURITY.md) · [参与贡献](https://github.com/ExplodingUFO/synthv-agent-bridge/blob/main/CONTRIBUTING.md)

## 致谢

本项目基于 [SynthVCopilot/synthv-agent-bridge](https://github.com/SynthVCopilot/synthv-agent-bridge)，设计灵感来自 Haruki Okada 的 [mcp-svstudio](https://github.com/ocadaruma/mcp-svstudio)。Synthesizer V 和 Synthesizer V Studio 是 Dreamtonics 的商标。

[Apache License 2.0](LICENSE)
