# SynthV Agent Bridge

[English](README.md) · [简体中文](README_CN.md) · [Releases](https://github.com/ExplodingUFO/synthv-agent-bridge/releases) · [Changelog](CHANGELOG.md)

[![CI](https://github.com/ExplodingUFO/synthv-agent-bridge/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/ExplodingUFO/synthv-agent-bridge/actions/workflows/ci.yml) [![License](https://img.shields.io/badge/license-Apache%202.0-blue)](LICENSE)

Connect your AI assistant to **Synthesizer V Studio 2 Pro** through MCP. Work with the phrase selected in the editor, preview changes, and compare a fresh vocal render against a reference without starting playback.

> “Compare this phrase with my reference vocal. Find where the pitch drifts, try a correction on the selected notes, then render again and show me the difference.”

**[v0.8.4](https://github.com/ExplodingUFO/synthv-agent-bridge/releases/tag/v0.8.4)** lets you try two versions of a phrase in an isolated project, restore the baseline after each render, check neighboring notes and export a loudness-matched blind test. For layered vocals, inspect possible octave errors and assess pitch, rhythm, diction and dynamics separately.

## Install and connect in one command

Open Synthesizer V Studio 2 Pro 2.1.2 or later once. The command picks the native package, verifies SHA-256 and runs Setup. It then registers the MCP server across projects for each detected **Codex, Claude Code and Cursor** installation.

**macOS and Linux**

```sh
curl -fsSL https://raw.githubusercontent.com/ExplodingUFO/synthv-agent-bridge/main/installer/connect.sh | sh
```

**Windows PowerShell**

```powershell
irm https://raw.githubusercontent.com/ExplodingUFO/synthv-agent-bridge/main/installer/connect.ps1 | iex
```

1. In SynthV choose **Scripts → Rescan**, then **SynthV Agent Bridge → Start SynthV Agent Bridge**.
2. Restart your clients and enable the server if prompted. Ask the assistant to run `sv_status` and check that both `connected` and `fresh` are `true`.

The connector saves a local backup before each profile change and prints its path. Existing servers with the same name stay in place. Run the command again after installing another client.

## Upgrade in one command

Close active MCP connections and run the command for your system. The installer keeps your client settings and the previous version. Rescan scripts and start the Bridge in SynthV, then reconnect your clients.

**macOS and Linux**

```sh
curl -fsSL https://raw.githubusercontent.com/ExplodingUFO/synthv-agent-bridge/main/installer/connect.sh | sh -s -- upgrade
```

**Windows PowerShell**

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/ExplodingUFO/synthv-agent-bridge/main/installer/connect.ps1))) upgrade
```

<details>
<summary>Connection status, uninstall and project-only setup</summary>

Close active MCP connections first. These commands uninstall managed registrations, application files and scripts. Backups and user edits are preserved.

```sh
curl -fsSL https://raw.githubusercontent.com/ExplodingUFO/synthv-agent-bridge/main/installer/connect.sh | sh -s -- uninstall
```

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/ExplodingUFO/synthv-agent-bridge/main/installer/connect.ps1))) uninstall
```

Replace the final `uninstall` with `status` to inspect registrations or `disconnect` to remove only managed entries. Find backups under `synthv-agent-bridge/backups` in your user data directory.

For project-only setup, set `SYNTHV_AGENT_PROJECT` to your project directory and use the command below. The default project is `SynthV Agent Bridge` in your home directory. Set `SYNTHV_SCRIPTS_DIR` for a custom SynthV scripts folder.

```sh
curl -fsSL https://raw.githubusercontent.com/ExplodingUFO/synthv-agent-bridge/main/install.sh | sh
```

```powershell
irm https://raw.githubusercontent.com/ExplodingUFO/synthv-agent-bridge/main/install.ps1 | iex
```

</details>

## Offline packages for v0.8.4

Pick the package for your computer. Each includes Node.js, the MCP server, the SynthV scripts and the installer. Setup runs offline.

| System | x64 | ARM64 | Run after extraction |
| --- | --- | --- | --- |
| Windows | [Intel / AMD](https://github.com/ExplodingUFO/synthv-agent-bridge/releases/download/v0.8.4/synthv-agent-bridge-0.8.4-windows-x64.zip) | [Windows on Arm](https://github.com/ExplodingUFO/synthv-agent-bridge/releases/download/v0.8.4/synthv-agent-bridge-0.8.4-windows-arm64.zip) | Double-click `Setup.cmd` |
| macOS | [Intel](https://github.com/ExplodingUFO/synthv-agent-bridge/releases/download/v0.8.4/synthv-agent-bridge-0.8.4-macos-x64.zip) | [Apple silicon](https://github.com/ExplodingUFO/synthv-agent-bridge/releases/download/v0.8.4/synthv-agent-bridge-0.8.4-macos-arm64.zip) | Double-click `Setup.command` |
| Linux | [x64](https://github.com/ExplodingUFO/synthv-agent-bridge/releases/download/v0.8.4/synthv-agent-bridge-0.8.4-linux-x64.tar.gz) | [ARM64](https://github.com/ExplodingUFO/synthv-agent-bridge/releases/download/v0.8.4/synthv-agent-bridge-0.8.4-linux-arm64.tar.gz) | Run `./Setup.sh` |

[Release notes](https://github.com/ExplodingUFO/synthv-agent-bridge/releases/tag/v0.8.4) · [SHA-256 checksums](https://github.com/ExplodingUFO/synthv-agent-bridge/releases/download/v0.8.4/SHA256SUMS.txt) · [Video demo](https://www.bilibili.com/video/BV1kU3P6LEoF)

<details>
<summary>Offline setup and manual MCP configuration</summary>

1. **Install.** Open SynthV once. Extract the whole archive to a permanent, writable folder and run Setup. Keep the folder there. Your MCP client runs the server from it.
2. **Start the Bridge.** In SynthV choose **Scripts → Rescan**, then **SynthV Agent Bridge → Start SynthV Agent Bridge**. Reopen SynthV to load the optional connection sidebar.
3. **Connect your assistant.** Copy the server entry from the generated `mcp-config.json` into your client's MCP settings. Reconnect and ask the assistant to run `sv_status`. Look for `connected: true` and `fresh: true`.

For a custom script location, choose **Scripts → Open Scripts Folder** and pass that directory to Setup with `--target`.

**Upgrading** · Close the MCP connection. Extract the new package into a fresh folder, run Setup and reconnect using the new configuration. Setup backs up changed Lua scripts. Rescan and restart the Bridge when prompted.

</details>

## Work with a performance

| Task | What to ask your assistant |
| --- | --- |
| Inspect a phrase | “Show the selected phrase, its note boundaries and the pitch curve. Flag gaps between notes.” |
| Edit precisely | “Preview a 2 dB rise across the last two beats. Keep all points outside the selection.” |
| Compare vocals | “Align the two vocal clips. Compare pitch shape, dynamics and vibrato, and tell me how much voiced audio matched.” |
| Export silently | “Save seconds 12–18 from the lead and harmony as separate WAVs and show their spectral peaks.” |

Preview changes first. Each edit to project content creates one SynthV Undo record. Choose the singer in SynthV and share the Vocal Mode names from its panel when editing singing styles.

### Silent rendering and tuning

Stop playback, open **Render**, and select the WAV outputs and folder. The native helper uses Accessibility on macOS or UI Automation on Windows. Linux uses desktop handoff. In handoff mode the operator or desktop agent exports the requested prefix, then processing resumes automatically.

SynthV exports every checked track and mix. The Bridge verifies fresh files, cuts matching windows from up to eight stems, and measures pitch, loudness and spectrum locally. Tune one control or several Group Voice parameters together. Each trial compares a fresh render with your reference. Joint trials can recheck the winner on held-out phrases.

<details>
<summary>Run a tuning plan from the terminal</summary>

Copy [tune.example.json](docs/tune.example.json) to `plan.json`. Choose the project, reference, track, time range, control and goals. Set `rightsConfirmed` to true for authorized audio. From the extracted folder, preview the plan first.

```sh
./runtime/node scripts/tune-vocal.mjs --config plan.json
./runtime/node scripts/tune-vocal.mjs --config plan.json --apply
```

On Windows use `.\runtime\node.exe`. Add `--restore` to the second command to restore the starting value after measuring. [Tuning parameters and examples](docs/actions.md#silent-tuning)

</details>

**Try one phrase**　[Define candidates](docs/actions.md#single-phrase-trials) and preview `run_phrase_trial` through `sv_command` in a separate project copy. Render 1–8 variants, restore the baseline after each and export loudness-matched blind tests. Keep the original or explicitly commit one candidate. The `scripts/try-phrase.mjs` CLI remains available.

**Check a transcription and prepare harmonies**　Use `review_transcription` through `sv_query` to locate overlaps, gaps, short notes and leaps. `plan_harmony_part` prepares an independent part from your transposition or explicit pitches while preserving timing and rests.

## Compare the actual performance

Select a phrase and provide a lead WAV and an optional reference. Try “Check the transition into the next syllable. Keep the voice settings and give me two loudness-matched clips.”

The Bridge maps notes to WAV frames, estimates voicing, frication and releases, and checks pitch, rhythm, diction and dynamics independently. Ambiguous octaves go to review. In an isolated project, audition one phoneme change at a time or test several together. Each trial verifies restoration before you choose what to keep. [Diction and listening](docs/actions.md#diction-and-listening)

Compare two singers’ phrasing independently of overall pitch and gain. Set spectral drift limits against the original dry take, then let the tuning loop render and verify candidates. An optional local singing model adds phone-level timing estimates. [Local alignment and timbre protection](docs/actions.md#local-alignment-and-timbre-protection)

The packages also include [joint Voice trials](docs/actions.md#joint-voice-trials), [phone onset calibration](docs/actions.md#calibrate-phone-onsets) and [guided lead separation](docs/actions.md#estimate-the-lead-in-a-vocal-stack).

## MCP interface

The **0.11.0 source build** exposes 92 actions through six tools on protocol v3, with 33 queries, 50 commands and 9 UI actions. The downloads above install v0.8.4.

On macOS, `open_project` sends a local `.svp` directly to the selected Studio process without opening Finder or a file picker.

**Try edits on a copy.** Save your work, then ask the assistant to check the current project and preview `create_trial_project` with a new local `.svp` path. On apply, SynthV uses Save As and leaves the copy open. [Project commands](docs/actions.md#project-files) have no Undo. Check the active project again before editing.

Discover up to 32 automation lanes in one phrase read, preview a local blend and check changes outside the edit. The [phrase trial runner](docs/actions.md#single-phrase-trials) compares up to eight candidates with a baseline, protects timbre and tests held-out windows. Use `analyze_vocal_acoustics` for phone-level measurements and `analyze_parameter_sensitivity` to model how a singer responds to one or two controls.

Use `sv_describe` to discover each action's inputs and availability.

| Tool | Purpose |
| --- | --- |
| `sv_status` | Check the connection, editor capabilities and command receipts |
| `sv_describe` | Discover actions, schemas and target context |
| `sv_query` | Read the project or analyze local audio |
| `sv_command` | Manage project files, preview and apply edits, render and slice WAVs |
| `sv_ui` | Control selection, view and playback |
| `sv_review` | Inspect sidebar status |

The server communicates with a persistent Lua script through local files. SynthV owns the open project. Audio processing runs on your machine.

## Build from source

With Node.js 20.10 or later, npm and Git installed, run these commands.

```sh
git clone https://github.com/ExplodingUFO/synthv-agent-bridge.git
cd synthv-agent-bridge
npm run setup
```

The stdio entry point is `node dist/src/cli.js`. Run `npm run doctor` to check the connection and `npm run check` to run the test suite. On macOS, Command Line Tools build the native render helper.

[Action reference](docs/actions.md) · [Source setup](https://github.com/ExplodingUFO/synthv-agent-bridge/blob/main/docs/quickstart.md) · [Configuration](https://github.com/ExplodingUFO/synthv-agent-bridge/blob/main/.env.example) · [Architecture](https://github.com/ExplodingUFO/synthv-agent-bridge/blob/main/docs/architecture-v3.md) · [Security](SECURITY.md) · [Contributing](https://github.com/ExplodingUFO/synthv-agent-bridge/blob/main/CONTRIBUTING.md)

## Credits

This fork builds on [SynthVCopilot/synthv-agent-bridge](https://github.com/SynthVCopilot/synthv-agent-bridge) and Haruki Okada’s [mcp-svstudio](https://github.com/ocadaruma/mcp-svstudio). Synthesizer V and Synthesizer V Studio are trademarks of Dreamtonics.

[Apache License 2.0](LICENSE)
