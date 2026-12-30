/**
 * Internal MCP actions executed by the Node process instead of the SynthV Lua
 * bridge. They still appear through the compact v3 action catalog, but must
 * never be sent over the file-IPC protocol.
 */
export const LOCAL_ACTIONS = [
  "analyze_audio_window",
  "detect_vocal_pitch",
  "compare_vocal_performance",
  "analyze_correlations",
  "analyze_parameter_sensitivity",
  "plan_vocal_iteration",
  "resolve_vocal_timeline",
  "analyze_vocal_acoustics",
  "analyze_sung_diction",
  "plan_diction_trial",
  "compare_vocal_layers",
  "export_listening_test",
  "run_diction_trial",
  "export_audio_window",
  "render_audio",
  "inspect_score_file",
  "import_monophonic_score",
] as const;

export type LocalAction = (typeof LOCAL_ACTIONS)[number];
