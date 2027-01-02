import { registerAcoustics } from "./acoustics.js";
import { ActionRegistry } from "../action-registry.js";
import type { FileIpcClient } from "../ipc/file-ipc-client.js";
import type { SidebarStatusMonitor } from "../sidebar-status-monitor.js";
import type { GuardTokenStore } from "../guard-token-store.js";
import { assertV3CommandPolicyCatalog } from "../v3-command-policy.js";
import { registerRuntime } from "./runtime.js";
import { registerTimeline } from "./timeline.js";
import { registerScore } from "./score.js";
import { registerTracks } from "./tracks.js";
import { registerGroups } from "./groups.js";
import { registerEditor } from "./editor.js";
import { registerNotes } from "./notes.js";
import { registerParts } from "./parts.js";
import { registerPhrase } from "./phrase.js";
import { registerPhraseTrial } from "./phrase-trial.js";
import { registerTuning } from "./tuning.js";
import { registerAutomation } from "./automation.js";
import { registerVocalAnalysis } from "./vocal-analysis.js";
import { registerIteration } from "./iteration.js";
import { registerProject } from "./project.js";
import { registerDiction } from "./diction.js";
import { registerListening } from "./listening.js";
import { registerAudio } from "./audio.js";

interface Services {
  client: FileIpcClient;
  sidebar: SidebarStatusMonitor;
  guardTokens: GuardTokenStore;
}

export interface ActionDependencies extends Services {
  actions: ActionRegistry;
}

export function createActionDefinitions(services: Services) {
  const dependencies = { ...services, actions: new ActionRegistry() };
  registerRuntime(dependencies);
  registerTimeline(dependencies);
  registerScore(dependencies);
  registerTracks(dependencies);
  registerGroups(dependencies);
  registerEditor(dependencies);
  registerNotes(dependencies);
  registerParts(dependencies);
  registerPhrase(dependencies);
  registerPhraseTrial(dependencies);
  registerTuning(dependencies);
  registerAutomation(dependencies);
  registerAudio(dependencies);
  registerAcoustics(dependencies);
  registerListening(dependencies);
  registerDiction(dependencies);
  registerIteration(dependencies);
  registerProject(dependencies);
  registerVocalAnalysis(dependencies);
  const definitions = dependencies.actions.definitions;
  assertV3CommandPolicyCatalog(definitions);
  return definitions;
}
