import { isAbsolute } from "node:path";
import type { ActionDependencies } from "./index.js";
import {
  analysisRequest,
  timelineRequest,
  planRequest,
  trialRequest,
} from "../diction/contract.js";
import { sessionChangedError } from "../errors.js";
import { ensure, readPhrase } from "../diction/phrase.js";
import { EvidenceStore, planTrial, type DictionPlan } from "../diction/plan.js";
import type { AnalysisState } from "../diction/analysis.js";

const annotations = { readOnlyHint: true, openWorldHint: false };
export function registerDiction({
  actions,
  client,
}: Pick<ActionDependencies, "actions" | "client">) {
  const analyses = new EvidenceStore<AnalysisState>();
  const plans = new EvidenceStore<DictionPlan>();
  const current = async (state: AnalysisState) => {
    const session = state.phrase.live?.session;
    if (
      session &&
      session !== (await client.getStatus()).status?.sessionToken
    ) {
      analyses.clear();
      plans.clear();
      throw sessionChangedError();
    }
  };
  actions.define(
    "resolve_vocal_timeline",
    {
      title: "Locate live or supplied notes in a verified WAV",
      description:
        "Read selected notes or explicit trackIndex, groupIndex and noteIndices. Or pass a bounded offline score. Map group/project blicks to project and video seconds and half-open WAV frames. State and file hashes identify the exact inputs.",
      annotations,
      inputSchema: timelineRequest,
    },
    async (input) => {
      const { readSection } = await import("../diction/analysis.js");
      const phrase = await readPhrase(client, input);
      const { manifest, timeline } = await readSection(
        phrase,
        input.source,
        input.pvZeroProjectSeconds,
      );
      return { ...timeline, source: manifest, selected: phrase.selected };
    },
  );
  actions.define(
    "analyze_sung_diction",
    {
      title: "Measure performed articulation and adjacent syllables",
      description:
        "Align a local lead WAV to the current selection, explicit notes or an offline score. Estimate attacks, releases, sustained voicing and overlaps. Optional reference quality. Boundaries are evidence with uncertainty, never write offsets. Returns a session analysisId for plan_diction_trial.",
      annotations,
      inputSchema: analysisRequest,
    },
    async (input) => {
      const { analyzePhrase } = await import("../diction/analysis.js");
      const phrase = await readPhrase(client, input);
      const { response, state } = await analyzePhrase(phrase, input);
      const home = process.env.SYNTHV_AGENT_ALIGNMENT_HOME;
      return {
        ...response,
        alignmentStatus: {
          hfa: state.aligned
            ? "verified"
            : home && isAbsolute(home)
              ? "configuredUnverified"
              : "unconfigured",
          requestedLanguage: input.forcedAlignment?.language ?? null,
          supportedLanguages: "unknown",
          fallback:
            "PCM energy, friction and periodicity with score and phone priors",
          fallbackProfiles: ["generic", "mandarin"],
          uncertainty:
            "See boundaries.rangeMs in full mode, relative to note onset.",
        },
        analysisId: analyses.add(state),
      };
    },
  );
  actions.define(
    "plan_diction_trial",
    {
      title: "Plan minimal reversible phoneme probes",
      description:
        "Use an analysisId, explicit target indices and caller-supplied leftOffset deltas in ms or strength deltas. Compare the baseline, single changes and a joint change within budget. No editing or rendering. After listening, submit only chosen noteEdits with a fresh writeIntent to apply_group_tuning.",
      annotations,
      inputSchema: planRequest,
    },
    async (input) => {
      const evidence = analyses.get(input.analysisId);
      await current(evidence);
      const plan = planTrial(evidence, input);
      return { planId: plans.add(plan), ...plan.summary };
    },
  );
  actions.define(
    "run_diction_trial",
    {
      title: "Audition and restore one isolated phoneme candidate",
      description:
        "Use a fresh get_phrase_context writeIntent and analyze the experiment copy's own unprocessed full-track WAV. Supply distinct original and isolated project paths, exact panel suffix and planId. Preview checks the host without exporting. Apply verifies a baseline, edits only listed phonemes, renders and restores with a second guarded Undo record. Review the WAV pair with export_listening_test.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: false,
        idempotentHint: false,
      },
      inputSchema: trialRequest,
    },
    async (input, options) => {
      ensure(
        options?.trial,
        "Use sv_command with a fresh writeIntent Context.",
        "CONTEXT_REQUIRED",
      );
      const { runTrial } = await import("../diction/trial.js");
      const plan = plans.get(input.planId);
      await current(plan.state);
      return runTrial(client, plan, input, options.trial, options.preview);
    },
  );
}
