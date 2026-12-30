# 动作参考

[English](actions.md) | [简体中文](actions_cn.md)

MCP 服务器只注册 6 个工具，下面所有 SynthV 动作都通过其中之一调用，没有一个是
独立的 MCP 工具。需要某个动作的参数结构时，用 `sv_describe` 加 `action` 名称
获取当前版本，不要把结构抄进提示词。

| 工具 | 执行内容 |
|---|---|
| `sv_status` | 用 `operation` 指定 `bridge`、`host`（含编辑范围）、`ping`、`reload`、`diagnostics`、`receipt`（带 `traceId`）或 `stopWrites`（停止工程写入至 MCP 重启）。 |
| `sv_describe` | 列出动作，或用 `action` 获取参数结构。传入 `contextId` 查看模式、目标和守卫范围。 |
| `sv_query` | 顶层 `fields` 选取结果字段，`noteFields` 选取音符列，始终保留 `noteIndex`。 |
| `sv_command` | 编辑或删除。顶层 `preview: true` 只预检，不写入、不产生撤销记录。正式提交会重新预检。 |
| `sv_ui` | 界面动作。 |
| `sv_review` | `operation: "status"`，读取可选侧栏的状态。 |

约定：

- 轨道、音符组、音符、Smart Pitch 控制和事务步骤的索引都**从 1 开始**。
- 音符和自动化的位置是音符组内的 **blick**（每个四分音符 705,600,000），字段名
  带 `absolute` 的除外。
- 播放位置和 `*Seconds` 字段以秒为单位。

## 动作目录

有两种标记表示动作尚未完全验证：

- **已禁用。** 出于原生崩溃风险，运行时拒绝六个动作和引用克隆的隔离模式，保留参数结构供诊断。
- **实验性。** 动作尚待专项真机验收。

### 读取（`sv_query`）

| 动作 | 用途 |
|---|---|
| `get_project_info` | 工程文件、计时、播放、宿主和当前编辑器位置。 |
| `get_script_data` | 分页列出 `synthv-agent-bridge.*` 公开键或读取单个值（JSON 上限 16 KiB）。内部 Retake 标识不对外开放。 |
| `list_tracks` | 分页列出轨道摘要，包括音符组数、音符数和混音器状态。 |
| `list_note_groups` | 分页列出库音符组和引用数，2.3.0+ 还会返回 `scale`。启用 `includeReferences` 后，保持音符组页不变，用 `referenceOffset` 和 `referenceLimit` 翻阅引用位置。 |
| `get_track_notes` | 某条轨道的音符组和音符分页，含属性、偏移，2.3.0+ 还有音符组 `scale`。 |
| `get_group_voice` | 音符组的歌声参数、唱法和实验性的齐唱（Unison）字段。 |
| `get_note_phoneme_data` | 用户指定和计算得出的音素、音素集覆盖，以及单个音素的属性。 |
| `get_phrase_context` | 读取乐句音符、歌声、自动化和诊断。顶层 `include` 还支持 `coordinates`、`pitchControls`、`automationDefinitions` 和 `computationState`。指定 `args.useArrangementSelection: true` 可定位编排区唯一选中的歌声组，即使钢琴卷帘停在别处。 |
| `get_computed_group_data` | 计算得出的音素、说唱属性和可选的音高采样。 |
| `get_note_retakes` | 重唱（Take）数量和 Bridge 记录的 Take ID。 |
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
| `compare_vocal_layers` | 在同一窗口比较 `layers` 中的合成、干声、叠唱、空间、伴奏或混音。报告可测延迟、频带重叠和缺失分轨。 |
| `compare_vocal_performance` | 用 `reference` 和 `candidate` 分别指定含绝对路径和起止时间的片段。选择 `timeline` 原时间轴、`lag` 固定延迟或 `elastic` 局部对齐。差值方向为候选减参考。先检查有效配对数，再看移调前后误差、音高与力度相关性。 |
| `analyze_correlations` | 传 2–8 组等长、同间隔 `series`，每组含 `name` 和 `values`。支持 Pearson 和 Spearman。正的 `lag` 表示第二组较晚，单位为采样步。缺失值用 `null`。 |
| `analyze_parameter_sensitivity` | 指定单一 `parameter` 和 `experiment`。比较 `baseline` 与 `variants`。每次传参数 `value`，并根据 `kind` 传 `measurements` 的 `metrics` 或 `renders` 的 `clip`。后者需在实验内设 `rightsConfirmed: true`。保持其他条件一致。 |
| `plan_vocal_iteration` | 给出单参数上下界、分辨率、单步上限和带方向的试探步长。先传基准，再传最多 31 次实测值。每个目标传一个带符号的残差（测量值减目标值）。返回归一化误差、最佳试验值、下一步或停止原因。 |
| `analyze_audio_window` | 传本地 WAV 绝对路径、`rightsConfirmed: true` 和工程秒数区间 `[startSeconds, endSeconds)`。局部渲染用 `fileStartSeconds` 标注文件起点。返回 SHA-256 指纹、电平、频谱主峰和最多 8 个时间窗摘要。用 `spectrum: {offset: 0, limit: 128}` 读取平均频谱的 dBFS 频点，按 `nextOffset` 翻页并传回 `expectedFileFingerprint`。 |
| `inspect_score_file` | 不改动 SynthV 地预览本地 MusicXML 或 MIDI 文件，并返回其 SHA-256 守卫。 |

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

写入前必须证明目标自读取以来没有被改动过。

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

**批量大小。** `edit_notes` 和 `delete_notes` 每次最多接受 512 项，但 SynthV 在
大批量时不稳定，建议每次控制在 60 个音符左右。

**复用 Context。** 只要涉及的音符都没有变化，一次 `writeIntent` 读取可以供多个
互不重叠的批次使用。以下两种情况需要重新读取：

- 这个 Context 中的某个音符已经被修改过；
- `add_notes` 或 `delete_notes` 让后面的索引发生了移动。

这两种情况都会在写入前失败，所以 Context 复用过头只会多一次被拒绝的调用，不会
改错东西。

**撤销。** 实际工程修改使用一条 SynthV 撤销记录。本地 WAV 导出不创建工程撤销记录。如果失败结果报告 `undoRequired: true`，先在 SynthV 中执行一次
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

### 单乐句联合试调

复制[示例](phrase.example.json)为 `phrase.json`，填入原工程和独立副本的绝对路径。打开副本，停止播放，设置渲染目录和干声后缀。确认使用权与工程隔离后将两项确认改为 `true`。示例假定三个相邻四分音符、每拍 0.5 秒。请根据当前组的实际数据替换所有数值。

- `firstNote` 到 `lastNote` 指定同一组内的目标音符，编号从 1 开始。在 0.4 至 30 秒的窗口内留出前后邻字。两版均按绝对值填写，`allowed` 限定可改字段。支持音分微调、已有音素的起始偏移（秒）与力度、局部线性响度曲线。曲线点使用组内 blick，替换目标区间内部的点，保留边界采样值。
- `npm run try-phrase -- --config phrase.json` 预检修改和恢复。加 `--trial` 后，原版与两版候选分别渲染。两次试写和两次恢复各用一个撤销记录。含导出需要 8 次写入额度。查看 `evidence` 的目标和邻字测量，`insufficient` 表示证据不足。先用 `blind.manifestFile` 盲听，再用 `blind.revealFile` 核对标签。
- 试调完成时已经恢复原版。保留原版或都不选时无需操作。决定采用一版时，在同一会话、同一副本下运行 `npm run try-phrase -- --config phrase.json --commit --baseline <baselineId> --candidate <candidateId>`，仅提交一次。若写入结果未知，先用 `sv_status` 的 `receipt` 和返回的 `traceId` 查询，再重读工程。`diagnostics` 的 `support` 级别可附同一追踪号的阶段、耗时、错误码和回执。最近 100 条工程写入回执按会话和构建隔离。

### 多参数试唱

运行 `npm run tune -- --config <文件>` 先预览。要共同调整同一组内的多个 Voice 参数，设置 `target.kind` 为 `groupVoice`，保留轨道索引、轨道名和组索引，省略 `parameter` 和 `controls`。在顶层 `variables` 列出 2–16 个含 `name`、`min`、`max`、`step` 的对象。参数名与范围取自宿主，初始值从当前组读取。使用 `strategy: "response"` 时，规划器根据独立试探测得的有符号误差变化求解联合步长。省略时按单步网格探索。

`--apply` 启用写入。每次试探通过一条 `set_group_voice` 提交整组参数。前两次基准测量计入 `maxTrials`，最终复测单独计数。可用 `holdouts` 指定保留段，每段提供候选的 `startSeconds`、`endSeconds` 和参考的 `referenceStartSeconds`。冻结选择后检查保留段的各项目标和音色上限。未通过时恢复原值，指定 `--restore` 时通过也恢复。

### 校准音素起点

先调用 `analyze_sung_diction`。为同一片段的 `forcedAlignment.calibration` 提供首次结果中的 `sourceFingerprint`、`timelineFingerprint`、`startFrame`、`endFrameExclusive`、`channel`、`modelFingerprint` 和 `vocabularyFingerprint`。人工标注使用 `provenance: "human"`。按时间提交 3–32 个 `anchors`，每个包含 `noteIndex`、`phonemeIndex`、`symbol`、`modelPhone`、原预测帧 `expectedOnsetFileFrame` 和人工起点帧 `onsetFileFrame`。文件帧从零开始。原预测保留，另见 `calibratedOnset` 与留一验证 `leaveOneOut`。受控实验使用 `controlledTest`，不计作人工标注。

### 提取主声部候选

给 `sv_command export_listening_test` 设置 `mode: "separateLead"`，传入叠唱人声 `mixture`、同时间轴的单声部引导干声 `guide`、起止秒数、`outputDirectory` 和 `rightsConfirmed: true`。两个输入都需要绝对路径及 `expectedFileFingerprint`。先预览，再执行以导出 `lead` 和 `residual`。两者共用安全增益，合并可还原衰减后的混音。查看 `coverage` 和 `recombined`。同音叠唱、齿音和偏离中央的主唱可能串入另一轨。引导干声影响筛选结果，用它回测时保持 `referenceKind: "layered"`，只用于复核。

复测导出文件时使用返回的 `startSeconds`、`endSeconds` 和 `fileStartSeconds`。原请求区间保留在 `requestedWindow`。
