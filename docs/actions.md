# Action reference

[English](actions.md) | [简体中文](actions_cn.md)

The 0.11.0 source build exposes 92 actions through six MCP tools, with 33 queries,
50 commands and 9 UI actions. Ask `sv_describe` with an `action` name for its current schema.

| Tool | Runs |
|---|---|
| `sv_status` | Set `operation` to `bridge`, `host` (edit limits), `ping`, `reload`, `diagnostics`, `receipt` (with `traceId`) or `stopWrites` (blocks project writes and local exports until MCP restart). |
| `sv_describe` | List actions or supply `action` for a schema. Inspect a `contextId` for its mode, target and guard coverage. |
| `sv_query` | Read with top-level `fields` for root keys and `noteFields` for note columns. `noteIndex` stays visible. |
| `sv_command` | Manage projects, edit content or export files. Set top-level `preview: true` to preflight without writing or opening Undo. Applying runs preflight again. |
| `sv_ui` | UI actions. |
| `sv_review` | `operation: "status"` for the optional side panel. |

Conventions:

- Track, Group, note, Pitch Control and transaction-step indices are
  **1-based**.
- Note and Automation positions are Group-local **blicks** (705,600,000 per
  quarter note) unless a field name says `absolute`.
- Playback and `*Seconds` fields are seconds.

**Connection recovery.** Check `sv_status` with `operation: "bridge"` for `readyForHostReads`, `readyForWrites`, `readyForOfflineAnalysis` and `connection.nextAction`. A build mismatch can still allow local WAV analysis. On a busy channel, use `waitForReadyMs` (0–10000) before retrying a read. After explicit `reload`, verify readiness and refresh contexts. For an uncertain write, check `operation: "receipt"` with `traceId` and reread the target. Never replay it automatically. Inspect pending render outputs separately.

## Catalog

Two labels mark actions that are not fully verified:

- **Disabled.** The runtime blocks six actions and isolated reference cloning
  due to native crash risk. Their schemas remain available for diagnostics.
- **Experimental.** The action still needs its own real-host acceptance.

After an interrupted `apply_group_tuning`, check `sv_status` with `operation: "diagnostics"` and the original `traceId`. If available, `lastHostBoundary` identifies the last stage entered, including the 1-based curve index. The outcome remains unknown. Inspect the project before another write.

### Read (`sv_query`)

| Action | Purpose |
|---|---|
| `get_project_state` | Pass `{}` to read the active project immediately. |
| `wait_project_ready` | Pass `{filePath?, timeoutMs?}` to wait for readiness, optionally for a specific file. The default wait is 15 seconds. |
| `get_project_info` | Project file, timing, playback, host and current editor location. |
| `get_script_data` | List public `synthv-agent-bridge.*` keys or get one value (up to 16 KiB of JSON). Internal Retake IDs stay private. |
| `list_tracks` | A page of Track summaries with Group and note counts and mixer state. |
| `list_note_groups` | Page library Groups and counts, plus `scale` on 2.3.0+. With `includeReferences`, keep the Group page fixed while paging placements via `referenceOffset` and `referenceLimit`. |
| `get_track_notes` | Group and note pages for one Track, with attributes, offsets and, on 2.3.0+, Group `scale`. |
| `review_transcription` | After conversion or import, inspect `trackIndex`, `groupIndex`, `firstNote` through `lastNote` (1–512 notes). Locate overlaps, gaps and empty lyrics by project time. Set `minDurationMs`, `maxLeapSemitones` or `pitchRange: [low, high]` for further checks. No transcription or correction is performed. |
| `plan_harmony_part` | Read the same span with `name` and either `semitones` or one absolute MIDI pitch per note in `pitches`. Optional `pitchRange` rejects outliers. Preserve lyrics, project timing and rests. Preview and apply the returned `addTrack`, then read the new main Group with `get_track_notes` and `contextMode: "writeIntent"`. Attach its `contextId` to `addNotes`, preview and apply. Two Undo records. `requireEmptyTrack` rejects an occupied or shifted target. No source Voice or tuning is copied. |
| `get_group_voice` | Group Voice parameters, Vocal Modes and experimental Unison fields. |
| `get_note_phoneme_data` | User and computed phonemes, phoneset overrides and per-phoneme attributes. |
| `get_phrase_context` | Read notes, Voice, Automation and diagnostics. Top-level `include` also accepts `coordinates`, `pitchControls`, `automationDefinitions` and `computationState`. Set `args.useArrangementSelection: true` to target the only selected vocal group even when the piano roll is focused elsewhere. |
| `get_computed_group_data` | Computed phonemes, rap attributes and optional pitch samples. |
| `get_note_retakes` | Read `takeCount`, `defaultTakeId` (0) and `trackedTakeIds`. The Bridge tracks only its own generated IDs. The active Take and synthesis seed remain unverified. |
| `get_pitch_controls` | Smart Pitch points and curves. |
| `get_automation` | A parameter's definition, interpolation and a summary or closed range of points. |
| `sample_automation` | Curve values at given positions, native or linear. |
| `get_track_mixer` | Gain, pan, mute, solo and, on 2.3.0+, read-only `fx` (compressor, EQ, reverb, room). |
| `get_time_axis` | Tempo and time-signature marks. |
| `convert_time` | Convert between seconds, quarter notes and blicks, with optional grid rounding. |
| `convert_pitch` | Convert MIDI pitch and frequency and identify black keys. |
| `detect_vocal_pitch` | Measure monophonic F0, voicing, dynamics and supported periodic modulation. Set `pitch` range, hop, level and periodicity thresholds. Request `page: {}` for clip-relative frames. Unsupported estimates are null. |
| `resolve_vocal_timeline` | Map selected notes, explicit indices or an offline `score` through the project tempo map and Group offset to video seconds and integer `source` frames. |
| `analyze_sung_diction` | Supply `lead` and optional `reference`. Estimate voicing and frication on a 2–5 ms grid with one neighbor each side. Use `responseMode: "full"` for intervals and evidence. Page with `offset` and `limit`. |
| `plan_diction_trial` | Supply `analysisId`, `writeScope` and explicit phoneme deltas. Inspect the baseline, individual and combined changes including original values and neighboring notes. |
| `analyze_vocal_acoustics` | Measure authorized local WAV `source` and optional `reference` at `hopMs` 5 or 10 (default). Inspect F0, bands, HNR, CPP and reliability. Page with `offset` and `limit` (0–64). Pin each `expectedFileFingerprint` after page one. |
| `compare_vocal_layers` | Align available `layers` by `fileStartSeconds` using `synth`, `dry`, `doubles`, `doubleLeft`, `doubleRight`, `lowOctave`, `effects`, `accompaniment` or `mix`. Optional `windows` add band overlap, onset and pitch deltas, mid/side energy, phase, mono fold loss and short-term LUFS. |
| `compare_vocal_performance` | Supply `reference` and `candidate` with independent absolute WAV paths and time windows. Choose `timeline`, `lag` or `elastic` alignment. Deltas are candidate minus reference. Check paired coverage before interpreting pitch errors, transposition and correlations. |
| `analyze_correlations` | Compare 2–8 equally spaced, equal-length `series` with `name` and `values`. Pearson and Spearman support null observations. A positive lag in samples means the second series is later. |
| `analyze_parameter_sensitivity` | Supply `parameter` and `experiment`. For `experiment.kind` of `measurements` or `renders`, compare `baseline` and `variants` using `value` with `metrics` or `clip` respectively. Renders require `experiment.rightsConfirmed: true`. Use `fitResponse` or `predictResponse` for a local model. |
| `plan_vocal_iteration` | Provide one control's bounds, resolution, maximum step and signed probe step. Supply the baseline first, then up to 31 more measured values. Each trial contains one signed residual (measurement minus target) per goal. Returns normalized scores, the best trial and a next value or a stop reason. |
| `analyze_audio_window` | Analyze an absolute local WAV path with `rightsConfirmed: true` and project seconds `[startSeconds, endSeconds)`. Set `fileStartSeconds` for a partial render. Return a SHA-256 fingerprint, levels, spectral peaks and up to 8 snapshots. Request `spectrum: {offset: 0, limit: 128}` for averaged dBFS bins. Follow `nextOffset` and pin `expectedFileFingerprint` on each page. |
| `inspect_score_file` | Preview a local MusicXML or MIDI file without touching SynthV and return its SHA-256 guard. |

### Project files

Both state queries return `{ready, reason?, projectId?, fileName, dirty, native?}`.
When `ready` is true, use the latest `projectId` as `args.expectedProjectId` for
all six `sv_command` actions below. Preview with top-level `preview: true`.
Optional `args.timeoutMs` sets the readback wait (default 15 seconds).

Open, Save As and trial copies require an absolute local `.svp` path in
`args.filePath`. Open, New, Close and trial copies require `dirty: false`.

| Action | Effect in SynthV |
|---|---|
| `open_project` | Open the existing file at `filePath`. |
| `new_project` | Switch to a blank project. |
| `close_project` | Leave a blank project open. On macOS this uses New because there is no Close menu item. |
| `save_project` | Save the current project in place. It must already have a filename. |
| `save_project_as` | Save to a new `filePath`, including any unsaved changes. Never overwrite an existing file. |
| `create_trial_project` | Start from a saved, unchanged project. Use SynthV’s Save As with a new `filePath` and stay in the copy. |

**No Undo or automatic retry.** After a switch or timeout, reread the active
project and obtain fresh edit contexts. The driver never confirms a discard or overwrite prompt.

On macOS, `open_project` sends the document directly to the selected Studio
process. No Finder or Open dialog is involved. AX verifies window state and
controls the Save As panel for new files and trial copies. Windows
UIA has simulation coverage only. Optional Linux AT-SPI supports only
`inspect`, `new`, `close` and `save`. For multiple instances, give each a separate
IPC directory and set `SYNTHV_AGENT_PROJECT_PID` in each server environment to
the corresponding SynthV process ID.

### Edit (`sv_command`)

| Action | Purpose |
|---|---|
| `add_notes` | Add notes. Defaults to `grouping=ensureNonMain`, which puts notes for a Track's main Group into a new Note Group. SynthV 2.3.0 rejects `grouping=target` on a main Group. Set `restBefore: true` on a note after an intentional gap. |
| `edit_notes` | Change onset, duration, pitch, lyrics, phonemes, detune, language, type, rap accent or attributes. |
| `transform_notes` | Apply one explicit offset or scale to onset, duration or pitch across guarded notes. |
| `humanize_notes` | Apply seeded, bounded timing variation. |
| `fit_lyrics` | Assign syllables and optional phonemes to guarded notes. |
| `set_note_phoneme_properties` | Edit phoneme sequence, language, phoneset, syllable split and per-phoneme timing or strength. |
| `run_diction_trial` | Audition one candidate in a confirmed isolated project. Preview first. Execution verifies a fresh baseline, probes, renders, restores and measures the pair. |
| `run_phrase_trial` | [Audition 1–8 variants](#single-phrase-trials) in an isolated copy, restore and export blind comparisons. Commit a choice separately. |
| `export_listening_test` | Pass 2–3 labeled and pinned `sources`, a shared window and `outputDirectory`. Save matched WAVs and an index. Set `blind: true` to shuffle and save a separate reveal file. |
| `render_audio` | Supply the exact active `projectFile`, existing `outputDirectory`, `rightsConfirmed: true`, `startSeconds`, `endSeconds` and 1–8 `suffixes` such as `["Lead","MixDown"]`. Preview checks the visible panel. Apply sets a new prefix and exports every checked output. Only the specified WAVs are awaited and verified. The time range bounds verification. Use the returned paths and hashes for slicing. |
| `export_audio_window` | Supply the same window and rights confirmation plus 1–8 `sources` with `filePath`, `expectedFileFingerprint` and optional `fileStartSeconds`. Up to 30 s or 2 million frames per file, whichever is shorter. Preview first. Saves verified lossless clips in a new directory beside the first WAV. No playback or project Undo. |
| `import_monophonic_score` | Import up to 512 notes from one inspected, rights-confirmed lane. The file hash must still match. |
| `generate_note_retake` | Generate a duration, pitch or timbre Take. |
| `activate_note_retake` | Activate the default Take or a Bridge Take. The host cannot confirm the active Take, so `activationVerified` is false and `mustChange` is unsupported. |
| `add_pitch_controls` | Add Smart Pitch points or curves. |
| `edit_pitch_controls` | Edit guarded Smart Pitch objects. |
| `set_automation_points` | Add or update points, optionally clearing all or a range first. On 2.3.0+ `interpolationMethod` sets `linear`, `cosine` or `cubic`. |
| `simplify_automation` | Remove insignificant points in a range. |
| `apply_expression_preset` | Vibrato needs notes and `strength`. Other presets replace the closed interval with two endpoints. Supply `beginPosition`, `endPosition`, `startValue` and `endValue`. |
| `apply_group_tuning` | Change Voice, Vocal Modes, notes, phonemes and several curves of one Group in one Undo record. |
| `set_group_voice` | Change Group Voice parameters and Vocal Modes. |
| `copy_group_voice` | **Experimental.** Merge the Voice parameters and Vocal Mode axes stored on a source Group into a target Group. Target-only values are kept and defaults are not reset. The singer itself is not copied; choose it in SynthV. |
| `update_group` | Rename a Note Group, set its `scale` on 2.3.0+, or change a reference's mute, offsets, range or Voice. |
| `create_note_group` | Create a library Note Group, optionally with notes. |
| `add_group_reference` | Place a library Note Group on a Track. |
| `clone_group_reference` | Make a linked reference on another Track. The isolated variant is **disabled**. |
| `clone_note_group` | **Disabled.** Deep-clone a Note Group into the library. |
| `add_track` | Create a Track. |
| `update_track` | Rename, recolor or change Render Panel inclusion. |
| `clone_track` | **Disabled.** Clone a Track's main Vocal context. |
| `clone_track_shell` | **Disabled.** Clone a Track's main Vocal context into an empty Track. |
| `create_harmony_track` | **Disabled.** Clone, transpose and range-fit a harmony Track. |
| `set_track_mixer` | Change gain, pan, mute and solo. |
| `set_time_axis` | Add, replace or remove tempo and time-signature marks. |
| `script_data` | Store namespaced Bridge metadata (`synthv-agent-bridge.*` keys) on SynthV objects. |

### Delete (`sv_command`)

| Action | Purpose |
|---|---|
| `delete_notes` | Delete guarded notes. |
| `delete_pitch_controls` | Delete guarded Smart Pitch objects. |
| `clear_automation` | Clear a whole curve or a closed range. |
| `delete_note_retake` | Delete a non-default Take the Bridge generated. |
| `delete_group_reference` | Remove a non-main reference. |
| `delete_note_group` | Delete a library Note Group and every reference to it. |
| `delete_track` | Delete a Track other than the last one. |

### UI (`sv_ui`)

| Action | Purpose |
|---|---|
| `get_selection` | Read selected Groups, notes, Smart Pitch controls and Automation points. Use `summary` for counts and `sinceRevision` with optional `waitMs` to follow changes. |
| `set_selection` | Replace, add, remove or clear selection, then report what SynthV selected. |
| `get_editor_view` | Visible time and value ranges and pixel scales. |
| `set_editor_view` | Move or zoom the piano roll or arrangement, then report the result. |
| `snap_position` | Snap a position to the current grid. |
| `convert_editor_coordinates` | Convert between time/value and x/y. |
| `playback` | Read state, play, pause, stop, seek or loop. `audition` loops a window until stopped or restored. `restore` uses its `auditionId` once for the previous status and playhead only. |
| `host_clipboard` | Read or write text on the host clipboard. |
| `show_dialog` | Show a message, input, confirmation or custom-form dialog. |

### Transaction (`sv_command`)

| Action | Purpose |
|---|---|
| `apply_transaction` | **Disabled.** Up to 32 writes in one Undo record. |
| `rollback_transaction` | **Disabled.** Apply a stored reverse plan. |

## Contexts and guards

Content edits need proof that the target has not changed since it was read.

- Read with `sv_query` and `contextMode: "writeIntent"`. The result carries a
  `contextId` that stores locators and fingerprints in the MCP server's
  memory.
- Pass that `contextId` to `sv_command`. The server fills in Group and
  reference UUIDs, Track, Automation and time-axis fingerprints, and note or
  Smart Pitch guards. A note edit needs only `noteIndex` and `changes`.
- For `copy_group_voice`, `add_group_reference` and `clone_group_reference`, use
  `args.sourceContextId` and `args.destinationContextId` to identify both ends.
- A `contextId` is bound to its target kind and scope. Using it for another
  target, or next to a conflicting explicit locator or guard, fails with
  `CONTEXT_SCOPE_MISMATCH`. A `readOnly` Context never authorizes a write.
- SynthV still checks every complete fingerprint before it opens an Undo
  record.
- When SynthV restarts or the Bridge reloads, the server clears every Context
  and Guard Token. A write then fails with `SYNTHV_SESSION_CHANGED`. A fresh
  read works immediately and reports `sessionReset`.

Compact reads return short **Guard Tokens** instead of long fingerprints. Pass a
note's `guardToken` to `set_note_phoneme_properties`, or a curve's token as
`expectedGuardToken` to `set_automation_points`. Tokens live only in the
current MCP process. `UNKNOWN_GUARD_TOKEN` means read again.

A note fingerprint covers:

- its Group UUID and note index;
- onset, duration and pitch;
- detune, lyrics and phonemes;
- language, musical type, pitch mode and rap accent;
- Retake count and note attributes.

An old plan therefore cannot overwrite a note the user changed.

## Writing safely

1. Read only the object you will change.
   - For a phrase, use `get_phrase_context`.
   - For Voice or Vocal Modes, use `get_group_voice` with no locator to target
     the current piano-roll Group.
2. Build one small, reviewable change.
3. Send it with the `contextId` from that read, using the smallest action that
   does the job:
   - `apply_group_tuning` for one pass over a Group's Voice, notes and curves;
   - `edit_notes`, `set_automation_points` and the like for a single kind of
     change.
4. On any `STALE_*` result, read again rather than guessing.

**Shared Note Groups.** A Note Group's content is shared by every reference to
it. Writes to a Group with more than one reference fail by default. To change
every linked occurrence on purpose, pass:

- `sharedGroupPolicy: "allowAllReferences"`;
- the fresh `expectedReferenceCount`.

**Curve fusion.** For `apply_group_tuning`, use `clearMode: "range"` and `fusion` on every automation. Set `fusion.mode` to `replace`, `add` (deltas) or `blend` (incoming `weight` 0–1). Supply increasing Group-local points. Use `rangeBegin`/`rangeEnd` or, with full curve guards, derive bounds from `fusion.projectSeconds` (`start`, `end`) or `fusion.noteIndex`. A `phonemeIndex` also needs the note and caller-estimated bounds.

Preview with `writeIntent` and top-level `preview: true`. Inspect `impact.references` and `impact.curveReports` for scope and clamping. Optional `fadeIn`/`fadeOut` use blicks. `clamp`, `maxRatePerSecond` and `maxError` constrain the result. Refresh `writeIntent` and resend the identical batch with `args.fusionRevision` from the latest `impact.fusionRevision`. Review sampled `maxOutsideDelta` after execution. A stale preview requires a new preview.

**Batches.** `edit_notes` and `delete_notes` accept up to 512 items, but SynthV
is fragile with large batches, so keep each call to about 60 notes.

**Reusing one Context.** One `writeIntent` read can feed several disjoint
batches as long as every targeted note is unchanged. Read again in two cases:

- after a note in that Context has been changed;
- after `add_notes` or `delete_notes` shifts later indices.

Both cases fail before writing, so reusing a Context too long costs a rejected
call, never a wrong edit.

**Undo.** A content edit uses one SynthV Undo record. Project file commands and local WAV exports use none. If a failure reports `undoRequired: true`, use
**Edit → Undo** once in SynthV before reading again or retrying.

## Paging and compact responses

**Default bounds.** Collection reads are paged by default and return
continuation metadata. An unscoped read larger than about 20,000 characters
fails with narrowing guidance instead of flooding the Agent's context.

**Automation.** Reads return a point-free summary unless you request a closed
range.

**Track notes.** `get_track_notes` drops the duplicate blick and quarter-note
position fields. Groups of 24 or more notes come back as `{columns, rows}`;
pass `dense: "never"` for plain objects.

**Field filters.** `sv_query.fields` filters only top-level result keys. A
filter that matches nothing returns a `projectionWarning` listing the keys that
exist.

**Phrase reads.** `get_phrase_context` is the preferred read before phrase
tuning:

- **What it returns.** It finds the current piano-roll Group by itself and
  prefers selected notes. Its `include` option picks from `notes`, `voice`,
  `automation`, `analysis`, `recommendations`, `pitchAnalysis`, `selection`
  and `diagnostics`; the default is `notes`, `voice` and `analysis`.
- **Curve discovery.** Add `automation` and `automationDefinitions` to `include`. Set `args.automationParameters` to up to 32 exact IDs or `"all"` for 10 built-ins plus candidate and visible Vocal Modes. `args.vocalModeCandidates: ["Airy"]` probes `vocalMode_Airy`. The combined limit is 32. Check `automationDiscovery`, per-curve `status`, `curveState` and `groupBase`. Mode discovery is partial. Group axes and dynamic curves have separate ranges.
- **Diagnostics.** They flag overlaps, large pitch jumps, sustained notes,
  breath-sized gaps and dense short notes without editing anything.
- **Ranges.** `ranges` accepts up to 32 absolute ranges that share one `notes`
  array.
- **Range matching.** The default `rangeMatch: "overlap"` keeps a long note
  that crosses a range start. `"onset"` is faster but reports
  `mayExcludeEarlierSustains: true`.
- **Paging.** Unscoped pages return a `page.cursorToken`. Pass it back as
  `cursorToken`. SynthV rejects a token whose boundary note changed with
  `STALE_RANGE_CURSOR`.

**Phoneme reads.** `get_note_phoneme_data` filters by `noteIndices` or a
`startSeconds`/`endSeconds` range. Pass `includeComputedPhonemes: false` when
you only need guards or user overrides; it skips the whole-Group computation.

**Compact mode.** `get_note_phoneme_data`, `get_automation`,
`sample_automation`, `set_note_phoneme_properties` and `set_automation_points`
accept `responseMode: "compact"`. Compact writes return counts and replacement
Guard Tokens instead of full notes or curves.

## Host-specific behavior

- **Ranges come from the host.** Automation values are validated against the
  live `getDefinition().range`, which differs by SynthV version and parameter.
  For example, `tension` is ±2 on SynthV 2.3.0. Phoneme position and activity
  are `0..1` and strength is `-1..1`.
- **Phoneme writes are tested first.** They are verified on a detached copy
  before the Undo record, then again on the real note. A voice or host that
  quantizes or ignores a value fails with `HOST_POSTCONDITION_FAILED`.
- **Pitch auto mode.** Some hosts, including SynthV 2.3.0, expose
  `Note:getPitchAutoMode()` but not the setter. A real change fails with
  `UNSUPPORTED_HOST_CAPABILITY` before Undo; a value that already matches is
  skipped.
- **Note languages.** `languageOverride` accepts `mandarin`, `japanese`,
  `english`, `cantonese`, `korean` and `spanish`. On SynthV 2.3.0+ it also
  accepts `french`, `german`, `italian` and `portuguese`.
- **Phoneset overrides.** `phonesetOverride` maps to SynthV 2.3.0's `phoneset`
  attribute (the X-SAMPA switch).
- **Note Group scale.** `scale` must use a root from `SV:scaleNotes()` (sharps
  only, such as `C#`) and a type from `SV:scaleTypes()` (such as `Major`,
  `NaturalMinor` or `Dorian`).
- **Time axis.** `set_time_axis` replaces a mark by removing it and adding it
  again, then verifies the result.
- **Track colors.** Track writes accept `#RRGGBB` or SynthV's native
  `AARRGGBB`. The Bridge stores `#RRGGBB` as opaque `ffRRGGBB` and verifies it.
  Reads return the raw value plus `displayColorArgb` and `displayColorRgb`.

For the full mapping of SynthV's scripting API to these actions, see the
[API coverage matrix](sv2-api-coverage-v3.md). Error codes are listed in
[errors-v3.md](errors-v3.md).

## Local acoustic evidence

Use authorized local WAVs with `rightsConfirmed: true`. Window times are in seconds.

- `analyze_vocal_acoustics` accepts up to 16 `segments` with `startSeconds`, `endSeconds` and `role`. Use `steady` once at most, `release`, `tail` or `phoneme` (requires 1-based `noteIndex` and `phonemeIndex`). Each file uses its own steady RMS or overall window RMS. For boundary estimates supply up to 16 ordered, non-overlapping `syllables` with `noteIndex` and `phones`.
- For paired analysis set both `source` and `reference` to `kind: "solo"` with `expectedFileFingerprint` and equal sample rates. Set `offset: 0`, `limit: 0` and omit segments and syllables. Supply `pairedFeedback` with `referenceStartSeconds`, `candidateKind: "drySolo"`, `minPairs` ≥ 3 and `minVoicedCoverage` in (0, 1]. Use source-minus-reference `deltas` only when `comparison.paired.canUseForFeedback` is true.
- `compare_vocal_layers` accepts 1–12 `windows` of at least 10 ms each, totaling at most 30 s counting overlaps. Supply `startSeconds`, `endSeconds` and optional `label` or `phoneme`. Seven-band `maskingFraction` estimates simultaneous energy overlap. Intelligibility needs separate review.
- For `analyze_parameter_sensitivity`, set `parameter` and `experiment.kind: "fitResponse"`. Supply one `scope`, `metric`, `tolerance` and 2–128 `samples` with `value`, `measured` and `quality: "yes"`. With `interactionParameter`, include `interactionValue` on a complete grid. Training and independent in-range `holdout` errors must meet tolerance for reuse. For `predictResponse` pass the unchanged `model`, matching scope, confirmed quality and in-range values. Cross-project reuse requires matching voice evidence and strata with `singerIdentity: "userConfirmed"` on both sides.

## Silent tuning

Copy [tune.example.json](tune.example.json) and supply absolute local paths.
Use the project path from `get_project_info`. Set `rightsConfirmed` to true
only for authorized inputs and exports. Stop playback, open Render, select WAV
outputs and set the same destination. The suffix is the part between the new
prefix plus underscore and `.wav`. Keep the panel and project unchanged.

- `npm run tune -- --config plan.json` checks the reference, target and driver.
  Add `--apply` to run. Add `--restore` with it to return to the original value.
  Undo history and rendered WAVs remain. A reapplied winner can require one extra
  confirmation render beyond `maxTrials`.
- Choose one control. `noteDetune` applies a common offset in cents to the listed
  notes, preserving their differences. For absolute `gain` in dB keep only the
  track name and index and turn off gain bypass. For `groupVoice` replace
  `noteIndices` with an existing numeric `parameter`. Indices start at 1.
- Select numeric summary metrics from `compare_vocal_performance` such as
  `pitchOffsetCents`, `pitchMaeCents` or `rmsDeltaDb`. Check paired voicing.
  A target of zero for a signed delta means matching the reference. Set your
  own bounds, steps, goals, tolerances and optional weights.
- `auto` tries the native helper (macOS requires Command Line Tools at build
  time and Accessibility permission at runtime). If unavailable during preview,
  `desktop` mode emits a `renderPending` JSON line. An operator or desktop
  agent must export with the requested folder and prefix before timeout.
  Use `native` to require automatic dispatch. A lost reply never triggers a retry.
  If project state or write outcome is uncertain, inspect SynthV before resuming.

### Diction and listening

1. Use authorized local WAVs and pass `rightsConfirmed: true`. Give the project time of file zero as `fileStartSeconds` or use the pre-trim `sourceStartSeconds` plus `trimFrames`. Set video zero independently with `pvZeroProjectSeconds`. Offline analysis accepts a `score` with `blicksPerQuarter`, `tempos[{position,bpm}]` and `notes[{noteIndex,onset,duration,phones,phonemeAttributes}]`. Pin each `expectedFileFingerprint` across pages.
2. Request `quality: true`, `matchScope` and a known `referenceKind` on `compare_vocal_performance`. Inspect raw and filtered results. Only `yes` in `quality.canUseFor` supports automatic use of that goal. Set `languageProfile: "mandarin"` for Mandarin. Boundaries are relative to note onset. Unknown nasal onsets remain null. Inspect `reviewRegions` first.
3. Each diction variable names `noteIndex`, `phonemeIndex` and `symbol`. Give `deltaMs` for `leftOffset` or `delta` for `strength`. Recovery requires original values. For joint numeric search use `plan_vocal_iteration` with `variables`, `constraints`, `trialBudget` and `holdoutRanges`. Measure `nextValues` and append the observations. Repeat the baseline to estimate variance.
4. Analyze a full dry render in a separately saved experiment project. Read a fresh `get_phrase_context` with `writeIntent`. Pass `contextId` and `preview` at the tool root. Arguments include `planId`, `candidateIndex`, `projectFile`, `originalProjectFile`, `isolatedProjectConfirmed: true`, `outputDirectory`, `suffix` and rights confirmation. Each probe uses two renders and separate Undo records for editing and restoring. Continue only after `restored: true`. Inspect conflicts manually. Use `sv_status` with the `traceId` for the last 100 local output receipts in this server.
5. Supply an enclosing `phrase` for gain matching below 400 ms. The index includes estimated true peaks and playback hints. After listening, recheck the target and original values. Preview and submit only the chosen `noteEdits` via `apply_group_tuning`. Confirm singer identity and perceived timbre by ear.

### Local alignment and timbre protection

For optional [HubertFA](https://github.com/wolfgitpr/HubertFA) v5 inference, put a trusted model’s `model.onnx`, `config.json`, `vocab.json` and `VERSION` together. In that folder run `npm install --ignore-scripts --no-audit --prefix . onnxruntime-node@1.31.1`. Set the launcher's `SYNTHV_AGENT_ALIGNMENT_HOME` to that absolute folder. The server loads the CPU model only on request. Acoustic analysis works without it. Model weights and the optional runtime are managed separately.

- For this [Mandarin model](https://github.com/Isogelun/Singing-Synthesis/releases/tag/20251124), try `"forcedAlignment":{"language":"zh","aliases":{"ng":"_ng","-n":"_n","aa":"A","iz":"i0"}}` in `analyze_sung_diction`. Map remaining symbols to one or more model labels. Choose a 1-based `channel` for stereo. Include 0.25–15 seconds in total with padding and neighbors.
- `alignedPhones` gives note-relative `onsetMs`, original WAV `onsetFileFrame`, model support `onsetRangeMs` and abstention `reason`. Human annotation error is uncalibrated. Inspect `phoneReview` after an audition alongside independent acoustic events in `measured`.
- Ask `compare_vocal_performance` for `expression: true` to see centered contours, timing, slides, vibrato, support and review regions. Use `expression.metrics` names such as `exprPitchShapeMaeCents`, `exprDynamicsShapeMaeDb`, `exprSlideSpeedDeltaCentsPerSecond` and `exprVibratoRateDeltaHz` as tuning goals. Offset, MAE and RMS pitch goals use trusted residuals after the declared `transposeSemitones`. Raw measurements remain available.
- When pitch needs review, `expression.reviewWindows` locates up to three continuous spans of at least 200 ms on both tracks. Their centered contours describe selected frames only. Keep them out of scoring and check the voice and alignment.
- Set `timbreBaseline` to the candidate singer’s original dry take with the same timeline window and `expectedFileFingerprint`. In a tuning plan, `timbreGuard` uses `maxDistanceDb`, `maxP90Db` and `minCoverage` to limit overall and local spectral drift relative to the first render. A violation stops exploration. Reapplied winners must reproduce their improvement and pass the guard again. Spectral distance cannot establish singer identity or listener preference.

### Acoustic feedback

For acoustic goals set `candidateKind: "drySolo"`, `referenceKind: "solo"`, `matchScope: "sameLyrics"` and `alignment: "timeline"` at the top level for `tune` or inside `feedback` for `try-phrase`. Use equal-duration aligned windows, a top-level `timbreGuard` and native verification of effects bypass. Desktop rendering is unsupported. Require at least three pairs or frames and positive coverage via `minPairs` and `minVoicedCoverage` or `minUsableFrames` and `minUsableCoverage`, respectively.

Metrics include `hnrDeltaDb`, `cppDeltaDb`, `aperiodicityDelta`, `tiltDeltaDbPerOctave` and `h1MinusH2DeltaDb`. Conflicts, low coverage or review flags block automatic use. After reapplying an acoustic winner, `tune` remeasures it and attempts guarded restoration if outside tolerance.

### Single phrase trials

For MCP, use the [example object](phrase.example.json) as `args.plan` after configuring the paths, confirmations and candidates below. The native panel exports full selected tracks. The time window limits verification and listening. Keep the project idle throughout.

1. Read `get_phrase_context` with `contextMode: "writeIntent"`, `include: ["notes", "automation", "pitchControls"]`, the same Group and time range, `rangeMatch: "overlap"` and `preferSelectedNotes: false`. Set `automationParameters` to `loudness`, `pitchDelta`, `gender` and every edited lane. Existing phoneme `activity` and `position` and the `vibratoEnv` curve are also available when explicitly allowed.
2. Call `sv_command` with `action: "run_phrase_trial"`, top-level `contextId`, `preview: true` and `args: {plan}`. Check the impacts, budget and panel settings. Repeat with `preview: false` and `args: {plan, previewId}`. Only the latest preview in the same session is valid, once. A target-restricted write policy cannot authorize full exports.
3. Listen to `blindTests` before opening each `revealFile`. Keeping the baseline requires no command. To retain one eligible version in the copy, refresh the phrase Context and use `args: {plan, commit: {baselineId, candidateId}}`. Previewing this commit leaves the choice available. Applying consumes all choices and creates one Undo record. Saving the copy is separate.

If interrupted, check `restored`, `residual`, and `sv_status` with `operation: "receipt"` and `traceId`. Inspect the trial copy and files before continuing. Never replay an uncertain edit or run Undo in a different session.

Copy [the example](phrase.example.json) to `phrase.json`. Set absolute paths to the original and an independent experiment. Open the experiment, stop playback and set the render directory and dry vocal suffix. Set both confirmations to `true` after checking rights and isolation. The example assumes three quarter notes at 120 BPM. Replace the example values with measurements from your group.

- Select 1-based `firstNote` through `lastNote` in one group. Include neighbors in a 0.4–30 s window. Supply 1–8 distinct absolute `candidates`. Limit edits with `allowed` to detune, existing phoneme offsets and strength, `loudness` or `automations`. Only interior points in group-local `automationRange` (blicks) change. Boundaries, PIT and gender stay fixed. Voicing requires `voicingIssueConfirmed: true`. Each `expectedRetakes` entry checks `noteIndex`, `takeCount` and `trackedTakeIds`. The active Take, seed and singer cannot be verified.
- Preview edits and inverses with `npm run try-phrase -- --config phrase.json`. Add `--trial` for one baseline render plus one per candidate. For N > 2 set `renderBudget` to N+1 through 9. A full run uses `1 + 3N + ceil(N/2)` writes including blind exports. Each probe and restoration creates one Undo record. Before each probe authorization must have more than `timeoutMs + 60000` ms left.
- After restoration inspect `candidateEvaluated`, target and neighbor `evidence` and `blindTests` (baseline plus one or two candidates). Optional `feedback` uses a fingerprinted `reference`, `referenceStartSeconds`, `metric`, `target`, `tolerance` and optional `stopOnTarget`. A `dryBaseline` applies only to the target and requires `timbreGuard`. Check `holdouts` against `maxRmsDeltaDb`. The `recommendation` is advisory.
- Use `--trial --checkpoint <voice-take-export-id>` with an ID covering voice version, Take and render settings. Repeat with `--resume` to recheck the same-session baseline and file fingerprints. Only confirmed restorations qualify for cached rescoring. Never replay an uncertain write.
- A new trial invalidates prior approval. Only a fresh candidate with `commitEligible: true` can be accepted once in the same session and copy via `npm run try-phrase -- --config phrase.json --commit --baseline <baselineId> --candidate <candidateId>`.

### Joint Voice trials

Preview with `npm run tune -- --config <file>`. To change multiple Voice parameters in one group, set `target.kind` to `groupVoice`, keep the track index, track name and group index, and omit `parameter` and `controls`. Supply 2–16 top-level `variables` with `name`, `min`, `max` and `step` from the host. The loop reads initial values from the group. With `strategy: "response"` the planner uses measured changes in signed residuals to estimate a joint move. The default explores one grid step at a time.

`--apply` submits one guarded `set_group_voice` per edit. Both baseline measurements count toward `maxTrials`. Confirmation runs separately. Optional `holdouts` pair each candidate window (`startSeconds`, `endSeconds`) with the same duration at `referenceStartSeconds`. After selection the loop checks the goals and timbre limits on those windows. Failure restores the original values. Use `--restore` to restore them after success too.

### Calibrate phone onsets

Run `analyze_sung_diction` first. For the same window, copy `sourceFingerprint`, `timelineFingerprint`, `startFrame`, `endFrameExclusive`, `channel`, `modelFingerprint` and `vocabularyFingerprint` into `forcedAlignment.calibration`. For independent labels use `provenance: "human"` and 3–32 chronological `anchors`. Each anchor supplies `noteIndex`, `phonemeIndex`, `symbol`, `modelPhone`, the predicted `expectedOnsetFileFrame` and the labelled `onsetFileFrame`. File frames are zero-based. Compare the original with `calibratedOnset` and inspect `leaveOneOut`. Use `controlledTest` for simulated labels.

### Estimate the lead in a vocal stack

Use `sv_command export_listening_test` with `mode: "separateLead"`, a layered `mixture`, a synchronized solo `guide`, the timeline window, `outputDirectory` and `rightsConfirmed: true`. Pin both absolute file paths with `expectedFileFingerprint`. Preview before writing the complementary `lead` and `residual` tracks. They share a peak-safe gain. Inspect `coverage` and `recombined`. Shared pitches, unvoiced sounds and off-center vocals can leak across tracks. The guide affects selection. Keep comparisons to that guide under review with `referenceKind: "layered"`.

Use the returned `startSeconds`, `endSeconds` and `fileStartSeconds` for readback. The original interval is in `requestedWindow`.
