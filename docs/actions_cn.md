# 动作参考

[English](actions.md) | [简体中文](actions_cn.md)

0.11.0 源码版通过 6 个 MCP 工具提供 92 个动作，包括 33 个查询、50 个命令和 9 个界面动作。用 `sv_describe` 加 `action` 名称获取当前参数结构。

| 工具 | 执行内容 |
|---|---|
| `sv_status` | 用 `operation` 指定 `bridge`、`host`（含编辑范围）、`ping`、`reload`、`diagnostics`、`receipt`（带 `traceId`）或 `stopWrites`（停止工程写入和本地导出，直至 MCP 重启）。 |
| `sv_describe` | 列出动作，或用 `action` 获取参数结构。传入 `contextId` 查看模式、目标和守卫范围。 |
| `sv_query` | 顶层 `fields` 选取结果字段，`noteFields` 选取音符列，始终保留 `noteIndex`。 |
| `sv_command` | 管理工程、编辑内容或导出文件。顶层 `preview: true` 只预检，不写入、不产生撤销记录。正式提交会重新预检。 |
| `sv_ui` | 界面动作。 |
| `sv_review` | `operation: "status"`，读取可选侧栏的状态。 |

约定：

- 轨道、音符组、音符、Smart Pitch 控制和事务步骤的索引都**从 1 开始**。
- 音符和自动化的位置是音符组内的 **blick**（每个四分音符 705,600,000），字段名
  带 `absolute` 的除外。
- 播放位置和 `*Seconds` 字段以秒为单位。

**连接恢复。** 用 `sv_status` 的 `operation: "bridge"` 查看 `readyForHostReads`、`readyForWrites`、`readyForOfflineAnalysis` 和 `connection.nextAction`。构建不匹配时仍可能允许本地 WAV 分析。通道忙时可设 `waitForReadyMs`（0–10000），就绪后再试读取。显式 `reload` 后复查状态并重新获取 Context。写入结果不明时，用 `operation: "receipt"` 和 `traceId` 查回执，再重读目标，禁止自动重放。渲染结果不明时另查输出文件。

## 动作目录

有两种标记表示动作尚未完全验证：

- **已禁用。** 出于原生崩溃风险，运行时拒绝六个动作和引用克隆的隔离模式，保留参数结构供诊断。
- **实验性。** 动作尚待专项真机验收。

如果 `apply_group_tuning` 中断，使用 `sv_status` 的 `operation: "diagnostics"` 和原 `traceId` 检查 `lastHostBoundary`。该记录只说明最后进入的阶段，曲线序号从 1 开始。写入结果仍为未知，先核对工程再决定后续操作。

### 读取（`sv_query`）

| 动作 | 用途 |
|---|---|
| `get_project_state` | 传 `{}` 立即读取当前工程状态。 |
| `wait_project_ready` | 传 `{filePath?, timeoutMs?}` 等待工程就绪，可指定目标文件，默认等待 15 秒。 |
| `get_project_info` | 工程文件、计时、播放、宿主和当前编辑器位置。 |
| `get_script_data` | 分页列出 `synthv-agent-bridge.*` 公开键或读取单个值（JSON 上限 16 KiB）。内部 Retake 标识不对外开放。 |
| `list_tracks` | 分页列出轨道摘要，包括音符组数、音符数和混音器状态。 |
| `list_note_groups` | 分页列出库音符组和引用数，2.3.0+ 还会返回 `scale`。启用 `includeReferences` 后，保持音符组页不变，用 `referenceOffset` 和 `referenceLimit` 翻阅引用位置。 |
| `get_track_notes` | 某条轨道的音符组和音符分页，含属性、偏移，2.3.0+ 还有音符组 `scale`。 |
| `review_transcription` | 转谱或导入后，指定 `trackIndex`、`groupIndex` 和 `firstNote` 至 `lastNote`，每次检查 1–512 个已有音符。按工程时间定位重叠、间隙和空歌词。可指定 `minDurationMs`、`maxLeapSemitones` 和 `pitchRange: [最低音, 最高音]`。间隙可能是有意休止。此查询不执行转谱或修正。 |
| `plan_harmony_part` | 同样指定音符范围，传入 `name`，以及移调半音数 `semitones` 或逐音绝对 MIDI 音高 `pitches`。可用 `pitchRange` 限制音域。保留歌词、工程时间和休止。先预览并执行返回的 `addTrack`，再用 `get_track_notes` 和 `contextMode: "writeIntent"` 读取新轨主音符组。将其 `contextId` 加到 `addNotes` 顶层，预览后执行。共两条撤销记录。`requireEmptyTrack` 会拒绝已有内容或带偏移的目标轨。源声库和调校不随音符复制。 |
| `get_group_voice` | 音符组的歌声参数、唱法和实验性的齐唱（Unison）字段。 |
| `get_note_phoneme_data` | 用户指定和计算得出的音素、音素集覆盖，以及单个音素的属性。 |
| `get_phrase_context` | 读取乐句音符、歌声、自动化和诊断。顶层 `include` 还支持 `coordinates`、`pitchControls`、`automationDefinitions` 和 `computationState`。指定 `args.useArrangementSelection: true` 可定位编排区唯一选中的歌声组，即使钢琴卷帘停在别处。 |
| `get_computed_group_data` | 计算得出的音素、说唱属性和可选的音高采样。 |
| `get_note_retakes` | 读取 `takeCount`、`defaultTakeId`（0）和 `trackedTakeIds`。Bridge 只跟踪自己生成的 Take ID，无法核验当前激活的 Take 和合成种子。 |
| `get_pitch_controls` | Smart Pitch 控制点和曲线。 |
| `get_automation` | 参数定义、插值方式，以及曲线摘要或某个闭区间内的点。 |
| `sample_automation` | 在指定位置采样曲线值，可选原生插值或线性插值。 |
| `get_track_mixer` | 增益、声像、静音、独奏；2.3.0+ 还有只读的 `fx`（压缩、均衡、混响、房间）。 |
| `get_time_axis` | 速度和拍号标记。 |
| `convert_time` | 在秒、四分音符和 blick 之间换算，可按网格取整。 |
| `convert_pitch` | MIDI 音高与频率互换，并判断是否为黑键。 |
| `detect_vocal_pitch` | 读取单声部 WAV 的基频、发声比例、力度范围和周期性音高起伏。可调 `pitch` 内的检测范围、步长、门限与周期性阈值。用 `page: {}` 分页读取相对片段起点的帧。无可靠估计时返回 `null`。 |
| `resolve_vocal_timeline` | 按当前选区、明确音符或离线 `score`，将工程速度表、组偏移、影片零点映射到 `source` 的采样帧。 |
| `analyze_sung_diction` | 传 `lead` 和可选的 `reference`。用 2–5 ms 步长分析发声和摩擦音，默认带前后各一个字。用 `responseMode: "full"` 查看边界证据，按 `offset`、`limit` 翻页。 |
| `plan_diction_trial` | 按 `analysisId`、`writeScope` 与指定音素生成基准、单变量和联合候选，列出原值、增量、最终值及相邻字。 |
| `analyze_vocal_acoustics` | 对授权的本地 WAV `source` 和可选 `reference` 按 `hopMs` 5 或 10（默认）毫秒测量 F0、频带、HNR、CPP 和可靠性。用 `offset`、`limit`（0–64）翻页，后续页固定各文件的 `expectedFileFingerprint`。 |
| `compare_vocal_layers` | 按 `fileStartSeconds` 对齐 `layers` 中可用的 `synth`、`dry`、`doubles`、`doubleLeft`、`doubleRight`、`lowOctave`、`effects`、`accompaniment` 或 `mix`。可选 `windows` 返回分频重叠、起音与音高差、中侧能量、相位、单声道折叠损失和短时 LUFS。 |
| `compare_vocal_performance` | 用 `reference` 和 `candidate` 分别指定含绝对路径和起止时间的片段。选择 `timeline` 原时间轴、`lag` 固定延迟或 `elastic` 局部对齐。差值方向为候选减参考。先检查有效配对数，再看移调前后误差、音高与力度相关性。 |
| `analyze_correlations` | 传 2–8 组等长、同间隔 `series`，每组含 `name` 和 `values`。支持 Pearson 和 Spearman。正的 `lag` 表示第二组较晚，单位为采样步。缺失值用 `null`。 |
| `analyze_parameter_sensitivity` | 传 `parameter` 和 `experiment`。`experiment.kind` 为 `measurements` 或 `renders` 时，比较 `baseline` 和 `variants`，每项含 `value` 及相应的 `metrics` 或 `clip`。渲染样本需 `experiment.rightsConfirmed: true`。本地模型用 `fitResponse` 或 `predictResponse`。 |
| `plan_vocal_iteration` | 给出单参数上下界、分辨率、单步上限和带方向的试探步长。先传基准，再传最多 31 次实测值。每个目标传一个带符号的残差（测量值减目标值）。返回归一化误差、最佳试验值、下一步或停止原因。 |
| `analyze_audio_window` | 传本地 WAV 绝对路径、`rightsConfirmed: true` 和工程秒数区间 `[startSeconds, endSeconds)`。局部渲染用 `fileStartSeconds` 标注文件起点。返回 SHA-256 指纹、电平、频谱主峰和最多 8 个时间窗摘要。用 `spectrum: {offset: 0, limit: 128}` 读取平均频谱的 dBFS 频点，按 `nextOffset` 翻页并传回 `expectedFileFingerprint`。 |
| `inspect_score_file` | 不改动 SynthV 地预览本地 MusicXML 或 MIDI 文件，并返回其 SHA-256 守卫。 |

### 工程文件操作

两个状态查询均返回 `{ready, reason?, projectId?, fileName, dirty, native?}`。确认 `ready` 为真后，将最新的 `projectId` 填入 `args.expectedProjectId`。下列六个 `sv_command` 动作都必填此项。用顶层 `preview: true` 预检，可选的 `args.timeoutMs` 控制回读等待时间，默认 15 秒。

打开、另存为和创建试验副本时，须在 `args.filePath` 传入本地 `.svp` 绝对路径。打开、新建、关闭工程和创建试验副本都要求当前工程没有未保存的修改（`dirty: false`）。

| 动作 | SynthV 中的效果 |
|---|---|
| `open_project` | 打开 `filePath` 指定的已有文件。 |
| `new_project` | 切换到空白工程。 |
| `close_project` | 关闭当前工程并停留在空白工程。macOS 没有“关闭”菜单项，使用“新建”切换。 |
| `save_project` | 原地保存，仅适用于已有文件名的工程。 |
| `save_project_as` | 另存到新的 `filePath`，允许有未保存的修改，禁止覆盖已有文件。 |
| `create_trial_project` | 从已保存且无变更的工程出发，用 SynthV 的“另存为”写入新的 `filePath`，并停留在副本。 |

**这些操作无法撤销，也不会自动重试。** 切换或超时后，重新读取工程状态并获取新的编辑 Context。驱动不会自动确认丢弃修改或覆盖文件。

macOS 的 `open_project` 直接将工程交给指定的 SynthV 进程，无需 Finder 或打开面板。辅助功能负责核验窗口状态，另存为和创建试唱副本会使用 SynthV 的保存面板。Windows UIA 仅经模拟验证。Linux 可选用 AT-SPI，仅支持 `inspect`、`new`、`close` 和 `save`。多实例须分别使用独立的 IPC 目录，并在各自的 MCP 服务环境中将 `SYNTHV_AGENT_PROJECT_PID` 设为对应的 SynthV 进程 ID。

### 编辑（`sv_command`）

| 动作 | 用途 |
|---|---|
| `add_notes` | 添加音符。默认 `grouping=ensureNonMain`：目标是轨道主音符组时，会新建一个音符组来放音符。SynthV 2.3.0 会拒绝对主音符组使用 `grouping=target`。 如需刻意留空，在后一个音符传 `restBefore: true`。 |
| `edit_notes` | 修改起点、时长、音高、歌词、音素、微调、语言、类型、说唱重音或属性。 |
| `transform_notes` | 对一批受守卫的音符的起点、时长或音高统一偏移或缩放。 |
| `humanize_notes` | 按种子添加有上限的时值随机变化。 |
| `fit_lyrics` | 把音节和可选的音素分配给受守卫的音符。 |
| `set_note_phoneme_properties` | 修改音素序列、语言、音素集、音节均分，以及单个音素的时值或强度。 |
| `run_diction_trial` | 仅在明确的独立工程试唱一个候选。先预览，再导出基准、核对干声、修改、重新渲染、恢复和复测。 |
| `run_phrase_trial` | 在独立副本中[试唱 1–8 版乐句](#单乐句联合试调)，逐版恢复并导出盲听包。选定后再单独提交。 |
| `export_listening_test` | 传 2–3 个含标签和指纹的 `sources`、同一时间窗和 `outputDirectory`。输出等响 WAV 与索引。用 `blind: true` 随机排序并单独保存揭晓表。 |
| `render_audio` | 传当前工程 `projectFile`、已选的 `outputDirectory`、`rightsConfirmed: true`、`startSeconds`、`endSeconds` 和 1–8 个 `suffixes`，如 `["Lead","MixDown"]`。预览只检查面板。执行时设置新前缀并导出面板全部勾选项，只等待并验证指定的 WAV。时间范围只用于验证。用返回的文件路径和指纹继续切片。 |
| `export_audio_window` | 传同一时间窗、授权确认和 1–8 条 `sources`，各含 `filePath`、`expectedFileFingerprint` 及可选的 `fileStartSeconds`。每条上限为 30 秒或 200 万帧，取较短者。先预览，再在首条 WAV 旁的新目录保存无损切片并逐个回读校验。无播放，无工程撤销记录。 |
| `import_monophonic_score` | 从一条已预览、已确认版权的旋律导入最多 512 个音符；文件哈希必须保持一致。 |
| `generate_note_retake` | 生成时值、音高或音色方面的重唱。 |
| `activate_note_retake` | 启用默认或 Bridge 生成的 Take。宿主无法确认当前 Take，返回 `activationVerified: false`，不支持 `mustChange`。 |
| `add_pitch_controls` | 添加 Smart Pitch 控制点或曲线。 |
| `edit_pitch_controls` | 修改受守卫的 Smart Pitch 对象。 |
| `set_automation_points` | 添加或更新曲线点，可先清除全部或某一区间。2.3.0+ 可通过 `interpolationMethod` 设置 `linear`、`cosine` 或 `cubic`。 |
| `simplify_automation` | 删除区间内无关紧要的点。 |
| `apply_expression_preset` | 颤音需指定音符和 `strength`。其他预设用两个端点替换闭区间内的曲线，需指定 `beginPosition`、`endPosition`、`startValue` 和 `endValue`。 |
| `apply_group_tuning` | 在一条撤销记录内，一次修改同一音符组的歌声、唱法、音符、音素和多条曲线。 |
| `set_group_voice` | 修改音符组的歌声参数和唱法。 |
| `copy_group_voice` | **实验性。** 把源音符组已存储的歌声参数和唱法轴合并到目标音符组。目标独有的值会保留，也不会重置为默认值。不会复制歌手本身，请在 SynthV 中手动选择。 |
| `update_group` | 重命名音符组、在 2.3.0+ 上设置 `scale`，或修改引用的静音、偏移、范围和歌声。 |
| `create_note_group` | 创建库音符组，可同时放入音符。 |
| `add_group_reference` | 把库音符组放到某条轨道上。 |
| `clone_group_reference` | 在另一条轨道上创建关联引用；隔离式变体**已禁用**。 |
| `clone_note_group` | **已禁用。** 把音符组深拷贝到库中。 |
| `add_track` | 新建轨道。 |
| `update_track` | 重命名、改颜色，或修改是否参与渲染面板。 |
| `clone_track` | **已禁用。** 克隆轨道的主歌声上下文。 |
| `clone_track_shell` | **已禁用。** 把轨道的主歌声上下文克隆成一条空轨道。 |
| `create_harmony_track` | **已禁用。** 克隆、移调并按音域调整，生成和声轨。 |
| `set_track_mixer` | 修改增益、声像、静音和独奏。 |
| `set_time_axis` | 添加、替换或删除速度和拍号标记。 |
| `script_data` | 在 SynthV 对象上存储带命名空间的 Bridge 元数据（键以 `synthv-agent-bridge.` 开头）。 |

### 删除（`sv_command`）

| 动作 | 用途 |
|---|---|
| `delete_notes` | 删除受守卫的音符。 |
| `delete_pitch_controls` | 删除受守卫的 Smart Pitch 对象。 |
| `clear_automation` | 清除整条曲线或某个闭区间。 |
| `delete_note_retake` | 删除一个由 Bridge 生成的非默认 Take。 |
| `delete_group_reference` | 移除一个非主音符组引用。 |
| `delete_note_group` | 删除库音符组及其全部引用。 |
| `delete_track` | 删除一条轨道（不能删除最后一条）。 |

### 界面（`sv_ui`）

| 动作 | 用途 |
|---|---|
| `get_selection` | 读取选中的音符组、音符、Smart Pitch 控制和自动化点。用 `summary` 取摘要，`sinceRevision` 配合可选的 `waitMs` 跟踪变化。 |
| `set_selection` | 替换、追加、移除或清空选区，并返回 SynthV 实际选中的内容。 |
| `get_editor_view` | 可见的时间与数值范围，以及像素比例。 |
| `set_editor_view` | 平移或缩放钢琴卷帘或编排视图，并返回结果。 |
| `snap_position` | 按当前网格吸附一个位置。 |
| `convert_editor_coordinates` | 在时间/数值与 x/y 坐标之间换算。 |
| `playback` | 读取状态、播放、暂停、停止、跳转或循环。`audition` 持续循环试听，直到停止或恢复。`restore` 凭一次性 `auditionId` 恢复之前的播放状态和播放头。 |
| `host_clipboard` | 读写宿主剪贴板中的文本。 |
| `show_dialog` | 显示消息、输入、确认或自定义表单对话框。 |

### 事务（`sv_command`）

| 动作 | 用途 |
|---|---|
| `apply_transaction` | **已禁用。** 在一条撤销记录内执行最多 32 次写入。 |
| `rollback_transaction` | **已禁用。** 执行保存下来的反向计划。 |

## Context 与守卫

编辑工程内容前必须证明目标自读取以来没有被改动过。

- 用 `sv_query` 加 `contextMode: "writeIntent"` 读取，结果里会带一个
  `contextId`。它把定位信息和指纹保存在 MCP 服务器的内存中。
- 把这个 `contextId` 传给 `sv_command`，服务器会自动补全：
  - 音符组和引用的 UUID；
  - 轨道、自动化和时间轴的指纹；
  - 音符和 Smart Pitch 的守卫。

  所以编辑音符时只需要 `noteIndex` 和 `changes`。
- `copy_group_voice`、`add_group_reference` 和 `clone_group_reference` 可用
  `args.sourceContextId` 和 `args.destinationContextId` 分别指定源和目标。
- `contextId` 绑定了目标类型和范围。把它用在别的目标上，或者同时传入与之冲突
  的定位或守卫，会返回 `CONTEXT_SCOPE_MISMATCH`。`readOnly` Context 永远不能
  用于写入。
- 在打开撤销记录之前，SynthV 仍会逐一核对完整指纹。
- SynthV 重启或 Bridge 重新加载时，服务器会清空所有 Context 和守卫令牌。
  之后的写入会返回 `SYNTHV_SESSION_CHANGED`；重新读取可以立即进行，并会带上
  `sessionReset`。

紧凑模式的读取会返回简短的**守卫令牌（Guard Token）**，代替冗长的指纹：

- 把音符的 `guardToken` 传给 `set_note_phoneme_properties`；
- 把曲线的令牌作为 `expectedGuardToken` 传给 `set_automation_points`。

令牌只存在于当前的 MCP 进程中，收到 `UNKNOWN_GUARD_TOKEN` 就需要重新读取。

音符指纹涵盖以下内容：

- 音符组 UUID 和音符索引；
- 起点、时长和音高；
- 微调、歌词和音素；
- 语言、类型、音高模式和说唱重音；
- 重唱数量和音符属性。

因此，旧的修改计划不会覆盖用户已经手动改过的音符。

## 安全写入

1. 只读取要修改的对象：
   - 调整乐句时，用 `get_phrase_context`；
   - 调整歌声或唱法时，用不带定位参数的 `get_group_voice`，它会定位到钢琴卷帘
     当前的音符组。
2. 构造一个小而易于检查的修改。
3. 带上那次读取得到的 `contextId` 发送，并选用能完成任务的最小动作：
   - 一次性调整同一音符组的歌声、音符和多条曲线时，用 `apply_group_tuning`；
   - 只改一类内容时，用 `edit_notes`、`set_automation_points` 等专门动作。
4. 遇到任何 `STALE_*` 结果，重新读取，不要猜。

**共享音符组。** 音符组的内容由它的全部引用共享。被引用多次的音符组，写入默认
会失败。如果确实要同时修改所有关联的位置，需要同时传入：

- `sharedGroupPolicy: "allowAllReferences"`；
- 最新读到的 `expectedReferenceCount`。

**曲线融合。** 用 `apply_group_tuning` 时，每条自动化都要设 `clearMode: "range"` 和 `fusion`。`fusion.mode` 可选 `replace`、`add`（叠加增量）或 `blend`（新曲线的 `weight` 为 0–1）。点位按组内 blick 递增。传 `rangeBegin`、`rangeEnd`，或在持有完整曲线守卫时用 `fusion.projectSeconds`（`start`、`end`）或 `fusion.noteIndex` 推导范围。指定 `phonemeIndex` 还须提供音符编号和自行估计的边界。

用 `writeIntent` 和顶层 `preview: true` 预览，检查 `impact.references` 与 `impact.curveReports` 中的影响范围及限幅情况。可选的 `fadeIn`、`fadeOut` 以 blick 计，另可用 `clamp`、`maxRatePerSecond` 和 `maxError` 约束结果。重新获取 `writeIntent`，将最近一次的 `impact.fusionRevision` 填入 `args.fusionRevision`，原样提交该批修改。执行后核对区间外采样差 `maxOutsideDelta`。预览失效须重新预览。

**批量大小。** `edit_notes` 和 `delete_notes` 每次最多接受 512 项，但 SynthV 在
大批量时不稳定，建议每次控制在 60 个音符左右。

**复用 Context。** 只要涉及的音符都没有变化，一次 `writeIntent` 读取可以供多个
互不重叠的批次使用。以下两种情况需要重新读取：

- 这个 Context 中的某个音符已经被修改过；
- `add_notes` 或 `delete_notes` 让后面的索引发生了移动。

这两种情况都会在写入前失败，所以 Context 复用过头只会多一次被拒绝的调用，不会
改错东西。

**撤销。** 编辑工程内容使用一条 SynthV 撤销记录。工程文件操作和本地 WAV 导出不创建撤销记录。如果失败结果报告 `undoRequired: true`，先在 SynthV 中执行一次
**编辑 → 撤销**，再重新读取或重试。

## 分页与紧凑响应

**默认上限。** 集合类读取默认分页，并返回续读信息。未限定范围、结果超过约
20,000 字符的读取会直接失败，并提示如何缩小范围，避免撑满 Agent 的上下文。

**自动化。** 默认只返回不含点的摘要，除非明确请求某个闭区间。

**轨道音符。** `get_track_notes` 会去掉重复的 blick 和四分音符位置字段。24 个
及以上音符的音符组会以 `{columns, rows}` 形式返回；传 `dense: "never"` 可以拿到
普通对象。

**字段过滤。** `sv_query.fields` 只过滤结果的顶层字段。如果一个字段都没匹配上，
会返回 `projectionWarning`，列出实际存在的字段。

**乐句读取。** 调整乐句前推荐先用 `get_phrase_context`：

- **返回内容。** 它会自动找到钢琴卷帘当前的音符组，并优先使用选中的音符。
  `include` 可以从 `notes`、`voice`、`automation`、`analysis`、
  `recommendations`、`pitchAnalysis`、`selection` 和 `diagnostics` 中选择，
  默认是 `notes`、`voice` 和 `analysis`。
- **曲线发现。** 在 `include` 中加 `automation` 和 `automationDefinitions`。`args.automationParameters` 可传最多 32 个准确 ID，或用 `"all"` 获取 10 条内置曲线及候选和可见唱法。`args.vocalModeCandidates: ["Airy"]` 查询 `vocalMode_Airy`，合计上限 32 条。检查 `automationDiscovery`、每条曲线的 `status`、`curveState` 和 `groupBase`。唱法枚举可能不完整，组级三轴与动态曲线各有独立范围。
- **诊断。** 会标出重叠、大跨度音高跳跃、长音、可换气的间隙和密集短音，但不会
  修改工程。
- **多区间。** `ranges` 最多接受 32 个绝对时间区间，它们共用一个 `notes` 数组。
- **区间匹配。** 默认的 `rangeMatch: "overlap"` 会保留跨过区间起点的长音；
  `"onset"` 更快，但会带上 `mayExcludeEarlierSustains: true`。
- **翻页。** 未限定范围的分页会返回 `page.cursorToken`，下次作为 `cursorToken`
  传回即可。如果边界音符已经改变，SynthV 会以 `STALE_RANGE_CURSOR` 拒绝。

**音素读取。** `get_note_phoneme_data` 可以按 `noteIndices` 或
`startSeconds`/`endSeconds` 范围过滤。只需要守卫或用户覆盖值时，传
`includeComputedPhonemes: false`，可以省掉整组音素的计算。

**紧凑模式。** `get_note_phoneme_data`、`get_automation`、`sample_automation`、
`set_note_phoneme_properties` 和 `set_automation_points` 都接受
`responseMode: "compact"`。紧凑模式下，写入只返回计数和新的守卫令牌，不返回完整
的音符或曲线。

## 与宿主相关的行为

- **数值范围来自宿主。** 自动化数值按实时的 `getDefinition().range` 校验，不同
  SynthV 版本、不同参数的范围都可能不同，例如 SynthV 2.3.0 上的 `tension` 是
  ±2。音素的位置和活跃度范围是 `0..1`，强度是 `-1..1`。
- **音素写入先试写。** 写入前会先在一个分离的副本上验证，再在打开撤销记录后于
  真实音符上再验证一次。如果声库或宿主对数值做了量化或忽略，会返回
  `HOST_POSTCONDITION_FAILED`。
- **音高自动模式。** 包括 SynthV 2.3.0 在内的部分宿主提供了
  `Note:getPitchAutoMode()`，却没有对应的 setter。真正需要修改时，会在打开撤销
  记录前返回 `UNSUPPORTED_HOST_CAPABILITY`；值已经一致时直接跳过。
- **音符语言。** `languageOverride` 接受 `mandarin`、`japanese`、`english`、
  `cantonese`、`korean` 和 `spanish`；SynthV 2.3.0+ 还接受 `french`、`german`、
  `italian` 和 `portuguese`。
- **音素集覆盖。** `phonesetOverride` 对应 SynthV 2.3.0 的 `phoneset` 属性，
  也就是 X-SAMPA 开关。
- **音符组调式。** `scale` 的根音必须来自 `SV:scaleNotes()`（只用升号，例如
  `C#`），类型必须来自 `SV:scaleTypes()`（例如 `Major`、`NaturalMinor`、
  `Dorian`）。
- **时间轴。** `set_time_axis` 替换标记的方式是先删除再添加，之后会校验结果。
- **轨道颜色。** 轨道写入接受 `#RRGGBB` 或 SynthV 原生的 `AARRGGBB`。
  `#RRGGBB` 会存成不透明的 `ffRRGGBB` 并校验；读取时返回原始值，以及
  `displayColorArgb` 和 `displayColorRgb`。

SynthV 脚本 API 与这些动作的完整对应关系见 [API 覆盖矩阵](sv2-api-coverage-v3.md)，
错误码见 [errors-v3.md](errors-v3.md)。

## 本地声学证据

使用已获授权的本地 WAV，设置 `rightsConfirmed: true`。窗口时间以秒为单位。

- `analyze_vocal_acoustics` 最多接收 16 个 `segments`，每段填写 `startSeconds`、`endSeconds` 和 `role`。角色可选 `steady`（最多一次）、`release`、`tail` 或 `phoneme`（须提供从 1 开始的 `noteIndex` 和 `phonemeIndex`）。每个文件以自身稳态 RMS 为基准，未指定时用全窗 RMS。估计边界时可传最多 16 个有序且不重叠的 `syllables`，含 `noteIndex` 和 `phones`。
- 配对分析要求 `source` 和 `reference` 均为 `kind: "solo"`，各带 `expectedFileFingerprint`，采样率相同。设 `offset: 0`、`limit: 0`，省略分段与音节。在 `pairedFeedback` 中填写 `referenceStartSeconds`、`candidateKind: "drySolo"`、`minPairs` ≥ 3 和取值在 (0, 1] 的 `minVoicedCoverage`。仅当 `comparison.paired.canUseForFeedback` 为真时才可使用 `deltas`，方向为源减参考。
- `compare_vocal_layers` 可传 1–12 个 `windows`，每窗至少 10 毫秒，重复计算重叠部分后合计不超过 30 秒。填写 `startSeconds`、`endSeconds`，可加 `label` 或 `phoneme`。七频带 `maskingFraction` 估算同步能量重叠，可懂度需另行判断。
- 使用 `analyze_parameter_sensitivity` 时指定 `parameter` 和 `experiment.kind: "fitResponse"`。提供单一 `scope`、`metric`、`tolerance` 和 2–128 个含 `value`、`measured`、`quality: "yes"` 的 `samples`。指定 `interactionParameter` 时须加 `interactionValue`，覆盖完整网格。训练和域内独立 `holdout` 误差均达标才能复用。`predictResponse` 需要原样的 `model`、匹配的范围、已确认的质量和域内取值。跨工程复用要求声库证据与分层一致，双方均设 `singerIdentity: "userConfirmed"`。

## 静默调音

复制[配置示例](tune.example.json)，填写本地绝对路径，工程路径取自 `get_project_info`。
仅在确认参考人声与导出内容的使用权后设置 `rightsConfirmed: true`。停止播放，打开渲染面板，
选择 WAV 和相同的输出目录。`suffix` 是随机前缀和下划线之后、`.wav` 之前的文件名部分。
运行期间请保持面板和工程不变。

- `npm run tune -- --config plan.json` 预检参考人声、目标和驱动。加 `--apply` 执行，
  同时加 `--restore` 可在结束时恢复原值。撤销记录和渲染文件会保留。
  重新应用较早的优胜值时可能在 `maxTrials` 之外额外渲染一次以复核。
- 每次选一个控制量。`noteDetune` 给指定音符增加相同的音分偏移，保留原有差异。
  改用 `gain` 时只保留轨道序号和名称，使用绝对 dB 值并关闭增益旁通。
  改用 `groupVoice` 时把 `noteIndices` 换成已有数值的 `parameter`。序号从 1 开始。
- 从 `compare_vocal_performance` 的摘要选取数值指标，如 `pitchOffsetCents`、
  `pitchMaeCents`、`rmsDeltaDb`。带符号差值以 0 为目标表示匹配参考。
  自行设定控制范围、步长、目标、容差、可选权重及最低有效发声覆盖率。
- `auto` 优先用原生驱动。macOS 构建助手需命令行开发工具，运行需辅助功能权限。
  预检时驱动不可用会进入 `desktop` 模式，输出 `renderPending`。由桌面智能体或操作者
  在超时前按指定的目录和前缀导出，程序验收文件后继续。`native` 模式强制使用原生驱动。
  若导出回执丢失，不会自动重复导出。工程身份或写入结果不明时先检查工程和撤销历史。

### 逐字分析与复听

1. 使用有权处理的本地 WAV，传 `rightsConfirmed: true`。文件零点用工程秒 `fileStartSeconds`，或给出裁剪前的 `sourceStartSeconds` 与 `trimFrames`。影片零点 `pvZeroProjectSeconds` 独立。离线 `score` 包含 `blicksPerQuarter`、`tempos[{position,bpm}]` 和 `notes[{noteIndex,onset,duration,phones,phonemeAttributes}]`，只用于分析和规划。翻页时固定每个文件的 `expectedFileFingerprint`。
2. 为 `compare_vocal_performance` 设置 `quality: true`、`matchScope` 和已知的 `referenceKind`。查看原值、可信子集和各目标的 `quality.canUseFor`。仅 `yes` 允许自动使用。普通话分析选 `languageProfile: "mandarin"`。测量以字头为零点，负数表示提前。无法分辨的鼻尾保留空值，优先试听 `reviewRegions`。
3. 规划时在 `variables` 点名 `noteIndex`、`phonemeIndex`、`symbol`，为 `leftOffset` 给出 `deltaMs` 或为 `strength` 给出 `delta`。完整原值是恢复的依据。多变量数值搜索用 `plan_vocal_iteration` 的 `variables`、`constraints`、`trialBudget` 和 `holdoutRanges`，按 `nextValues` 测量并回传，先重复基准估计波动。
4. 在另存的试验工程分析完整干声，用 `get_phrase_context` 重新读取 `writeIntent`。给试唱命令传顶层 `contextId`、`preview`，参数传 `planId`、`candidateIndex`、`projectFile`、`originalProjectFile`、`isolatedProjectConfirmed: true`、`outputDirectory`、`suffix` 和授权。每次非基准试唱使用两次渲染和两条独立撤销记录。仅当 `restored` 为真才继续。手改或回执不明时先核对现场。按 `traceId` 在同一服务的 `sv_status` 查询最近 100 次本地输出回执。
5. 短于 400 ms 的听测片段用外层 `phrase` 计算整句增益。索引含估算真峰和播放建议。试听决定后重新读取目标和原值，仅将选中的 `noteEdits` 交给 `apply_group_tuning` 预览和提交。歌手身份与听感由用户确认。

### 本地歌声对齐和音色保护

`analyze_sung_diction` 可按需使用 [HubertFA](https://github.com/wolfgitpr/HubertFA) v5。将可信模型的 `model.onnx`、`config.json`、`vocab.json`、`VERSION` 放在同一目录，在该目录运行 `npm install --ignore-scripts --no-audit --prefix . onnxruntime-node@1.31.1`。启动 MCP 时把 `SYNTHV_AGENT_ALIGNMENT_HOME` 设为该目录的绝对路径。服务只在收到对齐请求时加载本机 CPU 模型，默认声学分析无需安装模型。模型和运行库由使用者管理。

- [普通话三段式模型](https://github.com/Isogelun/Singing-Synthesis/releases/tag/20251124) 可传 `"forcedAlignment":{"language":"zh","aliases":{"ng":"_ng","-n":"_n","aa":"A","iz":"i0"}}`。按模型词表补齐映射，一个原音素可映射为多个标签。立体声需指定从 1 开始的 `channel`。每段含邻字和留白共 0.25–15 秒。
- `alignedPhones` 按原音符起点计时。查看 `onsetMs`、原文件采样帧 `onsetFileFrame`、路径支持区间 `onsetRangeMs` 和弃权原因 `reason`。模型路径区间未经人工标注校准。试唱后用 `phoneReview` 比较目标音素，另看 `measured` 中的声学证据。
- 给 `compare_vocal_performance` 传 `expression: true`，查看 `expression.metrics`、`coverage` 和局部复听证据。自动调音目标可直接使用 `exprPitchShapeMaeCents`、`exprDynamicsShapeMaeDb`、`exprSlideSpeedDeltaCentsPerSecond`、`exprVibratoRateDeltaHz` 等指标。声明 `transposeSemitones` 后，迭代用可信帧的移调残差，原始统计仍保留。
- 当音高需要复核时，`expression.reviewWindows` 标出至多三个两侧都连续至少 200 毫秒的窗口。窗口按局部音高一致性筛选，相对走势只供复听定位，不能作为优化目标。
- `timbreBaseline` 指向目标歌手自己的原始干声，需提供相同时间窗和 `expectedFileFingerprint`。静默调音计划可设置 `timbreGuard`，用 `maxDistanceDb`、`maxP90Db` 和 `minCoverage` 指定整体与局部频谱漂移上限及最低覆盖比例。循环以第一次渲染为基准，超限时停止探索，重新应用早先候选后再次渲染核验。音色距离反映频谱包络变化，声库身份和主观听感仍需复核。

### 声学反馈

声学目标需设置 `candidateKind: "drySolo"`、`referenceKind: "solo"`、`matchScope: "sameLyrics"` 和 `alignment: "timeline"`。`tune` 放在顶层，`try-phrase` 放在 `feedback` 内。使用等长对齐窗口、顶层 `timbreGuard` 和可核验效果旁通的原生驱动，不支持桌面代渲染。至少需要三对或三帧，覆盖率门槛须为正。前者用 `minPairs` 和 `minVoicedCoverage`，后者用 `minUsableFrames` 和 `minUsableCoverage`。

可选指标包括 `hnrDeltaDb`、`cppDeltaDb`、`aperiodicityDelta`、`tiltDeltaDbPerOctave` 和 `h1MinusH2DeltaDb`。证据冲突、覆盖不足或需要复核时禁止自动使用。`tune` 重新应用声学优胜值后会复测，超差时尝试受保护恢复。

### 单乐句联合试调

通过 MCP 操作时，将下方[示例对象](phrase.example.json)填好后作为 `args.plan`。原生渲染面板会导出所选轨道全长，时间窗口只限定核验与试听范围。试唱期间请保持工程空闲。

1. 用 `get_phrase_context` 读取同一音符组和时间窗口。顶层传 `contextMode: "writeIntent"`、`include: ["notes", "automation", "pitchControls"]`。在 `args` 中传 `rangeMatch: "overlap"`、`preferSelectedNotes: false`，`automationParameters` 包含 `loudness`、`pitchDelta`、`gender` 及所有要改的曲线。明确列入 `allowed` 后，还可试调已有音素的 `activity`、`position` 和颤音包络 `vibratoEnv`。
2. 调用 `sv_command` 的 `run_phrase_trial`，顶层传 `contextId`、`preview: true`，参数为 `args: {plan}`。核对改动、预算和渲染设置后，改用 `preview: false`、`args: {plan, previewId}`。同一会话只保留最近一次预览，使用一次后失效。仅授权局部写入的策略无法执行整轨导出。
3. 先听 `blindTests`，再看各批的 `revealFile`。保留原版无需操作。若要在副本中保留一个合格候选，重新读取乐句上下文，传 `args: {plan, commit: {baselineId, candidateId}}`。可先预览提交。正式提交会消耗本轮所有候选的提交资格，产生一条撤销记录。保存副本是单独的操作。

如果中断，检查 `restored`、`residual`，用 `sv_status` 的 `operation: "receipt"` 和 `traceId` 查回执。先核对试唱副本和导出文件，切勿重放结果未知的写入或在其他会话中撤销。

复制[示例](phrase.example.json)为 `phrase.json`，填入原工程和独立副本的绝对路径。打开副本，停止播放，设置渲染目录和干声后缀。确认使用权与工程隔离后将两项确认改为 `true`。示例假定三个相邻四分音符、每拍 0.5 秒。请根据当前组的实际数据替换所有数值。

- 用从 1 开始的 `firstNote` 到 `lastNote` 指定同组目标，0.4–30 秒窗口须包含前后邻字。填写 1–8 个不同的绝对值 `candidates`。用 `allowed` 限定音分微调、已有音素的偏移和力度、`loudness` 或 `automations`。只改组内 `automationRange`（blick）内部的点，锁定边界、PIT 和 gender。调整发声度须设 `voicingIssueConfirmed: true`。`expectedRetakes` 逐项检查 `noteIndex`、`takeCount` 和 `trackedTakeIds`，无法核验当前 Take、种子或歌手。
- 用 `npm run try-phrase -- --config phrase.json` 预览修改与恢复。加 `--trial` 后基线与每个候选各渲染一次。候选数 N > 2 时必填 `renderBudget`，范围为 N+1 至 9。完整一轮含盲听导出需 `1 + 3N + ceil(N/2)` 次写入。每次试写与恢复各占一条撤销记录。每次试写前授权剩余时间须大于 `timeoutMs + 60000` 毫秒。
- 恢复后查看逐候选事件 `candidateEvaluated`、目标与邻字的 `evidence` 和 `blindTests`（每批原版加一至两个候选）。可选 `feedback` 使用带指纹的 `reference`、`referenceStartSeconds`、`metric`、`target`、`tolerance`，可设 `stopOnTarget`。`dryBaseline` 仅用于目标段，须有 `timbreGuard`。用 `maxRmsDeltaDb` 检查 `holdouts`。`recommendation` 仅供参考。
- 用 `--trial --checkpoint <voice-take-export-id>` 保存断点，标识须涵盖声库版本、Take 和渲染设置。原命令加 `--resume` 会复核同会话基线及文件指纹。仅已确认恢复的缓存候选可重评。写入结果未知时禁止重放。
- 新试唱会使旧提交资格失效。仅可在同会话、同副本中对本轮新试唱且 `commitEligible: true` 的候选执行一次 `npm run try-phrase -- --config phrase.json --commit --baseline <baselineId> --candidate <candidateId>`。

### 多参数试唱

运行 `npm run tune -- --config <文件>` 先预览。要共同调整同一组内的多个 Voice 参数，设置 `target.kind` 为 `groupVoice`，保留轨道索引、轨道名和组索引，省略 `parameter` 和 `controls`。在顶层 `variables` 列出 2–16 个含 `name`、`min`、`max`、`step` 的对象。参数名与范围取自宿主，初始值从当前组读取。使用 `strategy: "response"` 时，规划器根据独立试探测得的有符号误差变化求解联合步长。省略时按单步网格探索。

`--apply` 启用写入。每次试探通过一条 `set_group_voice` 提交整组参数。前两次基准测量计入 `maxTrials`，最终复测单独计数。可用 `holdouts` 指定保留段，每段提供候选的 `startSeconds`、`endSeconds` 和参考的 `referenceStartSeconds`。冻结选择后检查保留段的各项目标和音色上限。未通过时恢复原值，指定 `--restore` 时通过也恢复。

### 校准音素起点

先调用 `analyze_sung_diction`。为同一片段的 `forcedAlignment.calibration` 提供首次结果中的 `sourceFingerprint`、`timelineFingerprint`、`startFrame`、`endFrameExclusive`、`channel`、`modelFingerprint` 和 `vocabularyFingerprint`。人工标注使用 `provenance: "human"`。按时间提交 3–32 个 `anchors`，每个包含 `noteIndex`、`phonemeIndex`、`symbol`、`modelPhone`、原预测帧 `expectedOnsetFileFrame` 和人工起点帧 `onsetFileFrame`。文件帧从零开始。原预测保留，另见 `calibratedOnset` 与留一验证 `leaveOneOut`。受控实验使用 `controlledTest`，不计作人工标注。

### 提取主声部候选

给 `sv_command export_listening_test` 设置 `mode: "separateLead"`，传入叠唱人声 `mixture`、同时间轴的单声部引导干声 `guide`、起止秒数、`outputDirectory` 和 `rightsConfirmed: true`。两个输入都需要绝对路径及 `expectedFileFingerprint`。先预览，再执行以导出 `lead` 和 `residual`。两者共用安全增益，合并可还原衰减后的混音。查看 `coverage` 和 `recombined`。同音叠唱、齿音和偏离中央的主唱可能串入另一轨。引导干声影响筛选结果，用它回测时保持 `referenceKind: "layered"`，只用于复核。

复测导出文件时使用返回的 `startSeconds`、`endSeconds` 和 `fileStartSeconds`。原请求区间保留在 `requestedWindow`。
