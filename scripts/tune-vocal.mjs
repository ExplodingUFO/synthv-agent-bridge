import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { loopSchema } from "../dist/src/loop/contract.js";
import { runLoop } from "../dist/src/loop/engine.js";
import { withLease } from "../dist/src/audio/render.js";
import { loadConfig } from "../dist/src/config.js";
import { BridgeError } from "../dist/src/errors.js";
import { openClient, parseToolPayload } from "./stdio-client.mjs";

async function main() {
  const { values } = parseArgs({
    options: {
      config: { type: "string" },
      apply: { type: "boolean" },
      restore: { type: "boolean" },
    },
  });
  if (!values.config || (values.restore && !values.apply))
    throw new Error("Use --config <plan.json> [--apply [--restore]]");
  const plan = loopSchema.parse(
    JSON.parse(await readFile(values.config, "utf8")),
  );
  const { client } = await openClient(false);
  const stop = new AbortController();
  const cancel = () => stop.abort();
  process.on("SIGINT", cancel);
  process.on("SIGTERM", cancel);
  const emit = (row) => console.log(JSON.stringify(row));
  const call = async (name, args, timeout = 60000) => {
    const result = await client.callTool({ name, arguments: args }, undefined, {
      timeout,
      ...(args.action === "render_audio" ? { signal: stop.signal } : {}),
    });
    const { isError, payload } = parseToolPayload(result, name);
    if (isError || payload.error)
      throw new BridgeError(
        payload.error?.message || "MCP request failed.",
        payload.error?.code ?? "MCP_ERROR",
        payload,
      );
    return payload;
  };
  try {
    const execute = () =>
      runLoop(plan, call, {
        apply: values.apply === true,
        restore: values.restore === true,
        signal: stop.signal,
        emit,
      });
    const result = values.apply
      ? await withLease(loadConfig().paths.lockFile + ".tuning", execute)
      : await execute();
    emit({ event: "result", ...result });
  } finally {
    process.off("SIGINT", cancel);
    process.off("SIGTERM", cancel);
    await client.close();
  }
}
main().catch((error) => {
  const messages =
    error instanceof AggregateError ? [error, ...error.errors] : [error];
  for (const cause of messages)
    console.error(cause.code ?? "TUNING_ERROR", cause.message);
  process.exitCode = 1;
});
