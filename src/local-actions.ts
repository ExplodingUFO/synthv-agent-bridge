/**
 * Internal MCP actions executed by the Node process instead of the SynthV Lua
 * bridge. The action names never cross file IPC. A local handler may still
 * use existing Bridge reads to verify a native host operation.
 */
export const LOCAL_ACTIONS = [
  "get_project_state",
  "wait_project_ready",
  "open_project",
  "new_project",
  "save_project",
  "save_project_as",
  "close_project",
  "create_trial_project",
  "analyze_audio_window",
  "detect_vocal_pitch",
  "compare_vocal_performance",
  "analyze_correlations",
  "analyze_parameter_sensitivity",
  "plan_vocal_iteration",
  "plan_harmony_part",
  "review_transcription",
  "resolve_vocal_timeline",
  "analyze_vocal_acoustics",
  "analyze_sung_diction",
  "plan_diction_trial",
  "compare_vocal_layers",
  "export_listening_test",
  "run_diction_trial",
  "run_phrase_trial",
  "export_audio_window",
  "render_audio",
  "inspect_score_file",
  "import_monophonic_score",
] as const;

export type LocalAction = (typeof LOCAL_ACTIONS)[number];
