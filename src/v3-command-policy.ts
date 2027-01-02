import type { V3ContextTargetKind } from "./v3-context-store.js";
import { queryProjectionActionNames } from "./v3-query-projector.js";
import type { BridgeAction } from "./protocol.js";

export type V3CommandCategory =
  | "edit"
  | "delete"
  | "transaction"
  | "ui"
  | "runtime"
  | "review";
export type V3TargetAggregate =
  | "ProjectLifecycle"
  | "LocalAudioFiles"
  | "GroupContent"
  | "GroupReference"
  | "TrackShell"
  | "ProjectTimeline"
  | "UIState"
  | "Metadata"
  | "Transaction"
  | "RuntimeState"
  | "ReviewState";
export type V3OwnershipPolicy =
  | "projectLifecycle"
  | "newLocalFiles"
  | "sharedGroupContent"
  | "referenceLocal"
  | "trackShell"
  | "projectTimeline"
  | "uiState"
  | "objectMetadata"
  | "transactionBoundary"
  | "runtimeState"
  | "reviewState";
export type V3CloneIntent = "linked" | "isolated" | "shell";
export type V3ExpectedEffectPolicy =
  | "allowAlreadySatisfied"
  | "observableStateOnly"
  | "notApplicable";
export type V3PostconditionStrategy =
  | "projectReadback"
  | "trialReadback"
  | "renderReadback"
  | "fileReadback"
  | "hostReadback"
  | "observedUiState"
  | "transactionSummary"
  | "sessionTokenChange"
  | "reviewStateSnapshot";
export type V3TransactionEligibility =
  | "eligible"
  | "notEligible"
  | "controller";

interface ContextExpansionPolicy {
  readonly groupLocator?: boolean;
  readonly libraryLocator?: boolean;
  readonly trackGuard?: boolean;
  readonly trackLocator?: boolean;
  readonly referenceGuard?: boolean;
  readonly automationGuard?: boolean;
  readonly retakeGuard?: boolean;
  readonly noteArrayField?: string;
  readonly pitchArrayField?: string;
  readonly sharedGroupContent?: boolean;
  readonly requiredGuard?:
    | "trackFingerprint"
    | "referenceFingerprint"
    | "expectedFingerprint";
}

export interface V3CommandPolicy {
  readonly category: V3CommandCategory;
  readonly targetAggregates: readonly V3TargetAggregate[];
  readonly contextKinds: readonly V3ContextTargetKind[];
  readonly ownershipPolicies: readonly V3OwnershipPolicy[];
  readonly cloneIntents?: readonly V3CloneIntent[];
  readonly expectedEffectPolicy: V3ExpectedEffectPolicy;
  readonly postconditionStrategy: V3PostconditionStrategy;
  readonly transactionEligibility: V3TransactionEligibility;
  readonly contextExpansion?: ContextExpansionPolicy;
}

type OneOrMany<T> = T | readonly T[];

type PolicyOverrides = Partial<
  Pick<
    V3CommandPolicy,
    | "expectedEffectPolicy"
    | "postconditionStrategy"
    | "transactionEligibility"
    | "contextExpansion"
    | "cloneIntents"
  >
>;

function projectCommand(
  targetAggregate: OneOrMany<V3TargetAggregate>,
  contextKinds: readonly V3ContextTargetKind[],
  ownershipPolicy: OneOrMany<V3OwnershipPolicy>,
  overrides: PolicyOverrides = {},
): V3CommandPolicy {
  return {
    category: "edit",
    targetAggregates:
      typeof targetAggregate === "string" ? [targetAggregate] : targetAggregate,
    contextKinds,
    ownershipPolicies:
      typeof ownershipPolicy === "string" ? [ownershipPolicy] : ownershipPolicy,
    expectedEffectPolicy: "allowAlreadySatisfied",
    postconditionStrategy: "hostReadback",
    transactionEligibility: "notEligible",
    ...overrides,
  };
}

function deleteCommand(
  targetAggregate: OneOrMany<V3TargetAggregate>,
  contextKinds: readonly V3ContextTargetKind[],
  ownershipPolicy: OneOrMany<V3OwnershipPolicy>,
  overrides: PolicyOverrides = {},
): V3CommandPolicy {
  return {
    ...projectCommand(
      targetAggregate,
      contextKinds,
      ownershipPolicy,
      overrides,
    ),
    category: "delete",
  };
}

function uiCommand(
  contextKinds: readonly V3ContextTargetKind[] = [],
): V3CommandPolicy {
  return {
    category: "ui",
    targetAggregates: ["UIState"],
    contextKinds,
    ownershipPolicies: ["uiState"],
    expectedEffectPolicy: "notApplicable",
    postconditionStrategy: "observedUiState",
    transactionEligibility: "notEligible",
  };
}

const GROUP_CONTEXT = ["group", "automation"] as const;
const REFERENCE_CONTEXT = ["group", "reference"] as const;
const TRACK_CONTEXT = ["track"] as const;
const TIME_AXIS_CONTEXT = ["timeAxis"] as const;
const LIBRARY_GROUP_CONTEXT = ["libraryGroup"] as const;
const VOCAL_GROUP_CONTEXT = ["group"] as const;

const METADATA_TARGETS = new Map<
  string,
  {
    readonly kinds: readonly V3ContextTargetKind[];
    readonly guard:
      | "trackFingerprint"
      | "referenceFingerprint"
      | "groupUuid"
      | "noteIndex"
      | "pitchControlIndex"
      | "automation"
      | "expectedFingerprint";
  }
>([
  ["track", { kinds: TRACK_CONTEXT, guard: "trackFingerprint" }],
  ["mixer", { kinds: TRACK_CONTEXT, guard: "trackFingerprint" }],
  ["reference", { kinds: REFERENCE_CONTEXT, guard: "referenceFingerprint" }],
  ["group", { kinds: VOCAL_GROUP_CONTEXT, guard: "groupUuid" }],
  ["note", { kinds: VOCAL_GROUP_CONTEXT, guard: "noteIndex" }],
  ["retakes", { kinds: VOCAL_GROUP_CONTEXT, guard: "noteIndex" }],
  ["pitchControl", { kinds: VOCAL_GROUP_CONTEXT, guard: "pitchControlIndex" }],
  ["automation", { kinds: GROUP_CONTEXT, guard: "automation" }],
  ["timeAxis", { kinds: TIME_AXIS_CONTEXT, guard: "expectedFingerprint" }],
]);

export function metadataTargetFor(objectType: unknown) {
  return typeof objectType === "string"
    ? METADATA_TARGETS.get(objectType)
    : undefined;
}

const GROUP_CONTENT: PolicyOverrides = {
  transactionEligibility: "eligible",
  contextExpansion: { groupLocator: true, sharedGroupContent: true },
};
const GROUP_CONTENT_NOT_TRANSACTIONAL: PolicyOverrides = {
  contextExpansion: { groupLocator: true, sharedGroupContent: true },
};
const TRACK_SHELL: PolicyOverrides = {
  transactionEligibility: "eligible",
  contextExpansion: { trackGuard: true },
};
const TRACK_WRITE: PolicyOverrides = {
  ...TRACK_SHELL,
  contextExpansion: { trackGuard: true, requiredGuard: "trackFingerprint" },
};
const GROUP_REFERENCE: PolicyOverrides = {
  transactionEligibility: "eligible",
  contextExpansion: {
    groupLocator: true,
    referenceGuard: true,
    requiredGuard: "referenceFingerprint",
  },
};

// Role names describe the caller's intent. The host uses different prefixes
// when attaching a library Group and when copying an existing Reference.
const SOURCE_REFERENCE = {
  kind: "group",
  fields: {
    trackIndex: "sourceTrackIndex",
    groupIndex: "sourceGroupIndex",
    groupUuid: "sourceGroupUuid",
    referenceFingerprint: "sourceReferenceFingerprint",
  },
} as const;

type ContextRole =
  | {
      readonly kind: "track";
      readonly fields: Record<"trackIndex" | "trackFingerprint", string>;
    }
  | {
      readonly kind: "libraryGroup";
      readonly fields: Record<
        "libraryIndex" | "groupUuid" | "expectedFingerprint",
        string
      >;
    }
  | {
      readonly kind: "group";
      readonly fields: Record<
        "trackIndex" | "groupIndex" | "groupUuid" | "referenceFingerprint",
        string
      >;
    };

const CONTEXT_ROLES = new Map<
  string,
  {
    readonly source: ContextRole;
    readonly destination: ContextRole;
  }
>([
  [
    "copy_group_voice",
    {
      source: SOURCE_REFERENCE,
      destination: {
        kind: "group",
        fields: {
          trackIndex: "trackIndex",
          groupIndex: "groupIndex",
          groupUuid: "groupUuid",
          referenceFingerprint: "referenceFingerprint",
        },
      },
    },
  ],
  [
    "clone_group_reference",
    {
      source: SOURCE_REFERENCE,
      destination: {
        kind: "track",
        fields: {
          trackIndex: "targetTrackIndex",
          trackFingerprint: "targetTrackFingerprint",
        },
      },
    },
  ],
  [
    "add_group_reference",
    {
      source: {
        kind: "libraryGroup",
        fields: {
          libraryIndex: "targetLibraryIndex",
          groupUuid: "targetGroupUuid",
          expectedFingerprint: "targetFingerprint",
        },
      },
      destination: {
        kind: "track",
        fields: {
          trackIndex: "trackIndex",
          trackFingerprint: "trackFingerprint",
        },
      },
    },
  ],
]);

export function contextRolesForAction(action: string) {
  return CONTEXT_ROLES.get(action);
}

export function isProjectStateQuery(action: string): boolean {
  return action === "get_project_state" || action === "wait_project_ready";
}

const lifecycle = projectCommand(
  ["ProjectLifecycle", "UIState"],
  [],
  ["projectLifecycle", "uiState"],
  { expectedEffectPolicy: "notApplicable", postconditionStrategy: "projectReadback" },
);

const isolatedTrial: V3CommandPolicy = {
  category: "edit",
  targetAggregates: ["GroupContent", "LocalAudioFiles", "UIState"],
  contextKinds: GROUP_CONTEXT,
  ownershipPolicies: ["sharedGroupContent", "newLocalFiles", "uiState"],
  expectedEffectPolicy: "notApplicable",
  postconditionStrategy: "trialReadback",
  transactionEligibility: "notEligible",
};

const COMMAND_POLICIES: Readonly<Record<string, V3CommandPolicy>> = {
  open_project: lifecycle,
  new_project: lifecycle,
  save_project: lifecycle,
  save_project_as: lifecycle,
  close_project: lifecycle,
  create_trial_project: lifecycle,
  run_diction_trial: isolatedTrial,
  run_phrase_trial: isolatedTrial,
  export_listening_test: {
    category: "edit",
    targetAggregates: ["LocalAudioFiles"],
    contextKinds: [],
    ownershipPolicies: ["newLocalFiles"],
    expectedEffectPolicy: "notApplicable",
    postconditionStrategy: "fileReadback",
    transactionEligibility: "notEligible",
  },
  render_audio: {
    category: "edit",
    targetAggregates: ["LocalAudioFiles", "UIState"],
    contextKinds: [],
    ownershipPolicies: ["newLocalFiles", "uiState"],
    expectedEffectPolicy: "notApplicable",
    postconditionStrategy: "renderReadback",
    transactionEligibility: "notEligible",
  },
  export_audio_window: {
    category: "edit",
    targetAggregates: ["LocalAudioFiles"],
    contextKinds: [],
    ownershipPolicies: ["newLocalFiles"],
    expectedEffectPolicy: "notApplicable",
    postconditionStrategy: "fileReadback",
    transactionEligibility: "notEligible",
  },
  set_time_axis: projectCommand(
    "ProjectTimeline",
    TIME_AXIS_CONTEXT,
    "projectTimeline",
    {
      transactionEligibility: "eligible",
      contextExpansion: { requiredGuard: "expectedFingerprint" },
    },
  ),
  create_note_group: projectCommand("GroupContent", [], "sharedGroupContent", {
    transactionEligibility: "eligible",
  }),
  clone_note_group: projectCommand(
    "GroupContent",
    ["group", "automation", "libraryGroup"],
    "sharedGroupContent",
    { transactionEligibility: "eligible" },
  ),
  delete_note_group: deleteCommand(
    "GroupContent",
    LIBRARY_GROUP_CONTEXT,
    "sharedGroupContent",
    {
      transactionEligibility: "eligible",
      contextExpansion: {
        libraryLocator: true,
        sharedGroupContent: true,
        requiredGuard: "expectedFingerprint",
      },
    },
  ),
  add_group_reference: projectCommand(
    "GroupReference",
    ["track", "libraryGroup"],
    "referenceLocal",
    {
      transactionEligibility: "eligible",
      contextExpansion: { trackGuard: true },
    },
  ),
  clone_group_reference: projectCommand(
    ["GroupContent", "GroupReference"],
    ["track", "group", "automation"],
    ["sharedGroupContent", "referenceLocal"],
    {
      cloneIntents: ["linked", "isolated"],
      transactionEligibility: "eligible",
    },
  ),
  add_track: projectCommand("TrackShell", [], "trackShell", {
    transactionEligibility: "eligible",
  }),
  update_track: projectCommand(
    "TrackShell",
    TRACK_CONTEXT,
    "trackShell",
    TRACK_WRITE,
  ),
  clone_track: projectCommand(
    ["GroupContent", "GroupReference", "TrackShell"],
    TRACK_CONTEXT,
    ["sharedGroupContent", "referenceLocal", "trackShell"],
    { ...TRACK_SHELL, cloneIntents: ["isolated"] },
  ),
  clone_track_shell: projectCommand("TrackShell", TRACK_CONTEXT, "trackShell", {
    ...TRACK_SHELL,
    cloneIntents: ["shell"],
  }),
  delete_track: deleteCommand(
    "TrackShell",
    TRACK_CONTEXT,
    "trackShell",
    TRACK_WRITE,
  ),
  update_group: projectCommand(
    ["GroupContent", "GroupReference"],
    REFERENCE_CONTEXT,
    ["sharedGroupContent", "referenceLocal"],
    {
      ...GROUP_REFERENCE,
      contextExpansion: {
        ...GROUP_REFERENCE.contextExpansion,
        sharedGroupContent: true,
      },
    },
  ),
  set_group_voice: projectCommand(
    "GroupReference",
    VOCAL_GROUP_CONTEXT,
    "referenceLocal",
    GROUP_REFERENCE,
  ),
  copy_group_voice: projectCommand(
    "GroupReference",
    VOCAL_GROUP_CONTEXT,
    "referenceLocal",
    GROUP_REFERENCE,
  ),
  apply_group_tuning: projectCommand(
    ["GroupContent", "GroupReference"],
    GROUP_CONTEXT,
    ["sharedGroupContent", "referenceLocal"],
    {
      ...GROUP_CONTENT,
      contextExpansion: {
        groupLocator: true,
        // expandTuning binds the reference only for Voice edits.
        noteArrayField: "noteEdits",
        sharedGroupContent: true,
      },
    },
  ),
  delete_group_reference: deleteCommand(
    "GroupReference",
    REFERENCE_CONTEXT,
    "referenceLocal",
    GROUP_REFERENCE,
  ),
  import_monophonic_score: projectCommand(
    "GroupContent",
    VOCAL_GROUP_CONTEXT,
    "sharedGroupContent",
    GROUP_CONTENT_NOT_TRANSACTIONAL,
  ),
  add_notes: projectCommand(
    "GroupContent",
    VOCAL_GROUP_CONTEXT,
    "sharedGroupContent",
    GROUP_CONTENT,
  ),
  edit_notes: projectCommand(
    "GroupContent",
    VOCAL_GROUP_CONTEXT,
    "sharedGroupContent",
    {
      ...GROUP_CONTENT,
      contextExpansion: {
        groupLocator: true,
        noteArrayField: "edits",
        sharedGroupContent: true,
      },
    },
  ),
  transform_notes: projectCommand(
    "GroupContent",
    VOCAL_GROUP_CONTEXT,
    "sharedGroupContent",
    {
      ...GROUP_CONTENT,
      contextExpansion: {
        groupLocator: true,
        noteArrayField: "notes",
        sharedGroupContent: true,
      },
    },
  ),
  set_note_phoneme_properties: projectCommand(
    "GroupContent",
    VOCAL_GROUP_CONTEXT,
    "sharedGroupContent",
    {
      ...GROUP_CONTENT,
      contextExpansion: {
        groupLocator: true,
        noteArrayField: "edits",
        sharedGroupContent: true,
      },
    },
  ),
  delete_notes: deleteCommand(
    "GroupContent",
    VOCAL_GROUP_CONTEXT,
    "sharedGroupContent",
    {
      ...GROUP_CONTENT,
      contextExpansion: {
        groupLocator: true,
        noteArrayField: "notes",
        sharedGroupContent: true,
      },
    },
  ),
  generate_note_retake: projectCommand(
    "GroupContent",
    VOCAL_GROUP_CONTEXT,
    "sharedGroupContent",
    {
      ...GROUP_CONTENT,
      contextExpansion: {
        groupLocator: true,
        retakeGuard: true,
        sharedGroupContent: true,
      },
    },
  ),
  activate_note_retake: projectCommand(
    "GroupContent",
    VOCAL_GROUP_CONTEXT,
    "sharedGroupContent",
    {
      expectedEffectPolicy: "observableStateOnly",
      ...GROUP_CONTENT,
      contextExpansion: {
        groupLocator: true,
        retakeGuard: true,
        sharedGroupContent: true,
      },
    },
  ),
  delete_note_retake: deleteCommand(
    "GroupContent",
    VOCAL_GROUP_CONTEXT,
    "sharedGroupContent",
    {
      ...GROUP_CONTENT,
      contextExpansion: {
        groupLocator: true,
        retakeGuard: true,
        sharedGroupContent: true,
      },
    },
  ),
  add_pitch_controls: projectCommand(
    "GroupContent",
    VOCAL_GROUP_CONTEXT,
    "sharedGroupContent",
    GROUP_CONTENT,
  ),
  edit_pitch_controls: projectCommand(
    "GroupContent",
    VOCAL_GROUP_CONTEXT,
    "sharedGroupContent",
    {
      ...GROUP_CONTENT,
      contextExpansion: {
        groupLocator: true,
        pitchArrayField: "edits",
        sharedGroupContent: true,
      },
    },
  ),
  delete_pitch_controls: deleteCommand(
    "GroupContent",
    VOCAL_GROUP_CONTEXT,
    "sharedGroupContent",
    {
      ...GROUP_CONTENT,
      contextExpansion: {
        groupLocator: true,
        pitchArrayField: "pitchControls",
        sharedGroupContent: true,
      },
    },
  ),
  simplify_automation: projectCommand(
    "GroupContent",
    GROUP_CONTEXT,
    "sharedGroupContent",
    {
      ...GROUP_CONTENT,
      contextExpansion: {
        groupLocator: true,
        automationGuard: true,
        sharedGroupContent: true,
      },
    },
  ),
  set_automation_points: projectCommand(
    "GroupContent",
    GROUP_CONTEXT,
    "sharedGroupContent",
    {
      ...GROUP_CONTENT,
      contextExpansion: {
        groupLocator: true,
        automationGuard: true,
        sharedGroupContent: true,
      },
    },
  ),
  clear_automation: deleteCommand(
    "GroupContent",
    GROUP_CONTEXT,
    "sharedGroupContent",
    {
      ...GROUP_CONTENT,
      contextExpansion: {
        groupLocator: true,
        automationGuard: true,
        sharedGroupContent: true,
      },
    },
  ),
  script_data: projectCommand(
    "Metadata",
    ["track", "group", "reference", "automation", "timeAxis"],
    "objectMetadata",
    { contextExpansion: { sharedGroupContent: true } },
  ),
  set_track_mixer: projectCommand(
    "TrackShell",
    TRACK_CONTEXT,
    "trackShell",
    TRACK_WRITE,
  ),
  create_harmony_track: projectCommand(
    "TrackShell",
    TRACK_CONTEXT,
    "trackShell",
    {
      transactionEligibility: "eligible",
    },
  ),
  humanize_notes: projectCommand(
    "GroupContent",
    VOCAL_GROUP_CONTEXT,
    "sharedGroupContent",
    {
      ...GROUP_CONTENT,
      contextExpansion: {
        groupLocator: true,
        noteArrayField: "notes",
        sharedGroupContent: true,
      },
    },
  ),
  apply_expression_preset: projectCommand(
    "GroupContent",
    GROUP_CONTEXT,
    "sharedGroupContent",
    {
      ...GROUP_CONTENT,
      contextExpansion: {
        groupLocator: true,
        noteArrayField: "notes",
        sharedGroupContent: true,
      },
    },
  ),
  fit_lyrics: projectCommand(
    "GroupContent",
    VOCAL_GROUP_CONTEXT,
    "sharedGroupContent",
    {
      ...GROUP_CONTENT,
      contextExpansion: {
        groupLocator: true,
        noteArrayField: "notes",
        sharedGroupContent: true,
      },
    },
  ),
  apply_transaction: {
    category: "transaction",
    targetAggregates: ["Transaction"],
    contextKinds: [],
    ownershipPolicies: ["transactionBoundary"],
    expectedEffectPolicy: "allowAlreadySatisfied",
    postconditionStrategy: "transactionSummary",
    transactionEligibility: "controller",
  },
  rollback_transaction: {
    category: "transaction",
    targetAggregates: ["Transaction"],
    contextKinds: [],
    ownershipPolicies: ["transactionBoundary"],
    expectedEffectPolicy: "allowAlreadySatisfied",
    postconditionStrategy: "transactionSummary",
    transactionEligibility: "controller",
  },
  reload_bridge: {
    category: "runtime",
    targetAggregates: ["RuntimeState"],
    contextKinds: [],
    ownershipPolicies: ["runtimeState"],
    expectedEffectPolicy: "notApplicable",
    postconditionStrategy: "sessionTokenChange",
    transactionEligibility: "notEligible",
  },
  host_clipboard: uiCommand(),
  show_dialog: uiCommand(),
  get_selection: uiCommand(),
  set_selection: uiCommand(GROUP_CONTEXT),
  get_editor_view: uiCommand(),
  set_editor_view: uiCommand(),
  snap_position: uiCommand(),
  convert_editor_coordinates: uiCommand(),
  playback: uiCommand(),
};

const QUERY_CONTEXT_KINDS: Readonly<
  Record<string, readonly V3ContextTargetKind[]>
> = {
  get_track_mixer: TRACK_CONTEXT,
  get_track_notes: TRACK_CONTEXT,
  get_group_voice: GROUP_CONTEXT,
  get_note_phoneme_data: GROUP_CONTEXT,
  get_phrase_context: GROUP_CONTEXT,
  get_computed_group_data: GROUP_CONTEXT,
  get_note_retakes: GROUP_CONTEXT,
  get_pitch_controls: GROUP_CONTEXT,
  get_automation: GROUP_CONTEXT,
  sample_automation: GROUP_CONTEXT,
};

const QUERY_CONTEXT_EXPANSIONS: Readonly<
  Record<string, ContextExpansionPolicy>
> = {
  get_track_mixer: { trackLocator: true },
  get_track_notes: { trackLocator: true },
  get_group_voice: { groupLocator: true },
  get_note_phoneme_data: { groupLocator: true },
  get_phrase_context: { groupLocator: true },
  get_computed_group_data: { groupLocator: true },
  get_note_retakes: { groupLocator: true },
  get_pitch_controls: { groupLocator: true },
  get_automation: { groupLocator: true },
  sample_automation: { groupLocator: true },
};

const INFRASTRUCTURE_ACTIONS = new Set([
  "bridge_status",
  "get_host_info",
  "ping",
  "reload_bridge",
  "sidebar_status",
]);

const TRUSTED_READ_ACTIONS = new Set([
  ...queryProjectionActionNames(),
  "bridge_status",
  "get_host_info",
  "ping",
  "sidebar_status",
]);

export function commandPolicyActionNames(): readonly string[] {
  return Object.keys(COMMAND_POLICIES);
}

export function transactionEligibleActionNames(): readonly BridgeAction[] {
  return Object.entries(COMMAND_POLICIES)
    .filter(([, policy]) => policy.transactionEligibility === "eligible")
    .map(([action]) => action as BridgeAction);
}

export function commandPolicyFor(action: string): V3CommandPolicy {
  const policy = optionalCommandPolicy(action);
  if (policy === undefined) {
    throw new Error(`No v3 command policy for ${action}`);
  }
  return policy;
}

export function optionalCommandPolicy(
  action: string,
): V3CommandPolicy | undefined {
  return Object.hasOwn(COMMAND_POLICIES, action)
    ? COMMAND_POLICIES[action]
    : undefined;
}

export function contextKindsForAction(
  action: string,
): readonly V3ContextTargetKind[] {
  return (
    COMMAND_POLICIES[action]?.contextKinds ?? QUERY_CONTEXT_KINDS[action] ?? []
  );
}

export function contextExpansionForAction(
  action: string,
): ContextExpansionPolicy | undefined {
  return (
    COMMAND_POLICIES[action]?.contextExpansion ??
    QUERY_CONTEXT_EXPANSIONS[action]
  );
}

export function isV3InfrastructureAction(action: string): boolean {
  return INFRASTRUCTURE_ACTIONS.has(action);
}

export function assertV3CommandPolicyCatalog(
  definitions: Iterable<readonly [string, unknown]>,
): void {
  const actionNames = new Set<string>();
  for (const [action] of definitions) {
    actionNames.add(action);
    if (
      COMMAND_POLICIES[action] === undefined &&
      !TRUSTED_READ_ACTIONS.has(action)
    ) {
      throw new Error(`No v3 command policy for ${action}`);
    }
  }
  for (const action of commandPolicyActionNames()) {
    if (!actionNames.has(action)) {
      throw new Error(`V3 command policy has no live action: ${action}`);
    }
  }
  for (const action of TRUSTED_READ_ACTIONS) {
    if (!actionNames.has(action)) {
      throw new Error(
        `Trusted v3 read classification has no live action: ${action}`,
      );
    }
  }
}
