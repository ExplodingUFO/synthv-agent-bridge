import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

const usage =
  "node scripts/try-phrase.mjs --config plan.json [--trial [--checkpoint <voice-take-export-id> [--resume]] | --original | --commit --baseline <baselineId> --candidate <candidateId>]";

async function main() {
  const { values, tokens } = parseArgs({
    tokens: true,
    options: {
      config: { type: "string" },
      trial: { type: "boolean" },
      checkpoint: { type: "string" },
      resume: { type: "boolean" },
      original: { type: "boolean" },
      commit: { type: "boolean" },
      baseline: { type: "string" },
      candidate: { type: "string" },
      help: { type: "boolean" },
    },
  });
  if (new Set(tokens.map((token) => token.name)).size !== tokens.length)
    throw new Error(usage);
  if (values.help) return console.log(usage);
  if (
    (values.resume && !values.checkpoint) ||
    (values.checkpoint !== undefined &&
      (!values.trial || !values.checkpoint.trim())) ||
    !values.config?.toLowerCase().endsWith(".json") ||
    [values.trial, values.original, values.commit].filter(Boolean).length > 1 ||
    (values.commit
      ? ![values.baseline, values.candidate].every((id) =>
          /^[a-f0-9]{64}$/u.test(id ?? ""),
        )
      : values.baseline !== undefined || values.candidate !== undefined)
  )
    throw new Error(usage);

  const { phraseTrialSchema, runPhraseTrial, projectIdentity, checkedPayload } =
    await import("../dist/src/loop/phrase-trial.js");
  const config = await realpath(values.config);
  if (!config.toLowerCase().endsWith(".json") || !(await stat(config)).isFile())
    throw new Error(usage);
  const plan = phraseTrialSchema.parse(
    JSON.parse(await readFile(config, "utf8")),
  );
  const expectedIdentity = await projectIdentity(plan);
  const emit = (row) => console.log(JSON.stringify(row));
  if (values.original)
    return emit({ event: "result", outcome: "original", projectWrites: 0 });

  const { openClient, parseToolPayload } = await import("./stdio-client.mjs");
  const { withLease } = await import("../dist/src/audio/render.js");
  const { loadConfig } = await import("../dist/src/config.js");
  const { client } = await openClient(false);
  const stop = new AbortController();
  const cancel = () => stop.abort();
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  let failed = false;
  try {
    const call = async (name, args, timeout = 60000) => {
      // Let an in-flight native export settle. Aborting its transport would
      // leave the outcome unknown and prevent a guarded restore.
      const cancellable = [
        "compare_vocal_performance",
        "analyze_vocal_acoustics",
        "export_listening_test",
      ].includes(args.action);
      const result = await client.callTool(
        { name, arguments: args },
        undefined,
        {
          timeout,
          ...(cancellable ? { signal: stop.signal } : {}),
        },
      );
      const { payload, isError } = parseToolPayload(result, name);
      return checkedPayload(payload, isError);
    };
    const mode = values.commit ? "commit" : values.trial ? "trial" : "preview";
    const execute = () =>
      runPhraseTrial(plan, call, {
        mode,
        baselineId: values.baseline,
        candidateId: values.candidate,
        signal: stop.signal,
        emit,
        expectedIdentity,
        confirmationDirectory: join(homedir(), ".synthv-phrase-confirmations"),
        ...(values.checkpoint && {
          checkpoint: { evidence: values.checkpoint, resume: !!values.resume },
        }),
      });
    const result =
      mode === "preview"
        ? await execute()
        : await withLease(loadConfig().paths.lockFile + ".tuning", execute);
    emit({ event: "result", ...result });
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
    await client.close().catch((error) => {
      if (!failed) throw error;
    });
  }
}
main().catch((error) => {
  if (error.code === "PHRASE_TRIAL_FAILED") {
    console.error(
      JSON.stringify({
        event: "failure",
        code: error.code,
        message: error.message,
        ...error.report,
      }),
    );
  } else {
    // Never echo JSON snippets, local paths or arbitrary host error messages.
    const message =
      error.message === usage
        ? usage
        : error.name === "ZodError" || error instanceof SyntaxError
          ? "Invalid configuration or unexpected host response."
          : error.code === "TUNING_STATE_CHANGED"
            ? error.message
            : "Phrase trial stopped.";
    console.error(error.code ?? "PHRASE_TRIAL_ERROR", message);
  }
  process.exitCode = 1;
});
