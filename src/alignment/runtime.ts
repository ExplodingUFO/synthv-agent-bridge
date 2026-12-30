import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { availableParallelism } from "node:os";
import path from "node:path";
import { z } from "zod";
import { BridgeError } from "../errors.js";
import { resampleMono } from "./resample.js";
import type { PhoneScores } from "./decode.js";

// The optional CPU backend is installed outside the bridge and is trusted by
// its launcher. Neither code nor model paths can be supplied in an MCP request.
interface Tensor {
  data: Float32Array;
  dims: readonly number[];
}
interface Session {
  run(
    feeds: { waveform: Tensor },
    names: string[],
  ): Promise<Record<string, Tensor>>;
  release(): Promise<void>;
}
interface Backend {
  Tensor: new (type: "float32", values: Float32Array, dims: number[]) => Tensor;
  InferenceSession: {
    create(file: string, settings: Record<string, unknown>): Promise<Session>;
  };
}

const config = z.object({
  mel_spec_config: z.object({
    sample_rate: z.number().int().min(8000).max(96000),
    hop_size: z.number().int().positive().max(4096),
  }),
});
const labels = z.object({
  vocab: z.record(z.string(), z.number().int().nonnegative()),
  vocab_size: z.number().int().min(2).max(4096),
  language_prefix: z.boolean(),
});
const assets = ["model.onnx", "config.json", "vocab.json", "VERSION"];
async function identity(root: string) {
  return JSON.stringify([
    root,
    ...(await Promise.all(
      assets.map(async (name, i) => {
        const f = await stat(path.join(root, name), { bigint: true });
        if (!f.isFile() || !f.size || f.size > (i ? 2 ** 20 : 2 ** 30))
          throw new Error("Invalid model asset");
        return [f.dev, f.ino, f.size, f.mtimeNs, f.ctimeNs].map(String);
      }),
    )),
  ]);
}

async function openModel(root: string, key: string) {
  const load = (name: string) => readFile(path.join(root, name), "utf8");
  if ((await load("VERSION")).trim() !== "5")
    throw new Error("Expected HFA v5");
  const configuration = await load("config.json"),
    inventory = await load("vocab.json");
  const { sample_rate: rate, hop_size: hop } = config.parse(
    JSON.parse(configuration),
  ).mel_spec_config;
  const vocab = labels.parse(JSON.parse(inventory));
  if (
    vocab.vocab[""] !== 0 ||
    Object.values(vocab.vocab).some((id) => id >= vocab.vocab_size)
  )
    throw new Error("Invalid vocabulary");
  const ort = createRequire(import.meta.url)(
    path.join(root, "node_modules", "onnxruntime-node"),
  ) as Backend;
  const file = path.join(root, "model.onnx");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  const modelFingerprint = hash.digest("hex");
  const vocabularyFingerprint = createHash("sha256")
    .update(JSON.stringify([configuration, inventory]))
    .digest("hex");
  const session = await ort.InferenceSession.create(file, {
    executionProviders: ["cpu"],
    intraOpNumThreads: Math.min(4, availableParallelism()),
    interOpNumThreads: 1,
    executionMode: "sequential",
    enableCpuMemArena: false,
    logSeverityLevel: 3,
  });
  try {
    if (key !== (await identity(root))) throw new Error("Model changed");
    return {
      ort,
      session,
      key,
      vocab,
      rate,
      hop,
      modelFingerprint,
      vocabularyFingerprint,
    };
  } catch (error) {
    await session.release();
    throw error;
  }
}
type Model = Awaited<ReturnType<typeof openModel>>;
let model: Model | undefined;
let cached: { key: string; scores: PhoneScores } | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
let busy = false;
async function release() {
  const old = model;
  model = undefined;
  cached = undefined;
  await old?.session.release();
}

async function infer(
  current: Model,
  samples: Float64Array,
  sampleRate: number,
): Promise<PhoneScores> {
  const { ort, session, rate, hop, vocab } = current;
  const audio = resampleMono(samples, sampleRate, rate);
  const frames = Math.floor(audio.length / hop);
  if (frames < 1 || frames > 4096)
    throw new BridgeError(
      "Split the phrase into shorter voiced windows.",
      "ALIGNMENT_UNRESOLVED",
    );
  const waveform = new ort.Tensor("float32", audio, [1, audio.length]);
  const { ph_frame_logits: logits, ph_edge_logits: edges } = await session.run(
    { waveform },
    ["ph_frame_logits", "ph_edge_logits"],
  );
  const width = edges?.dims[1];
  if (
    !logits ||
    !edges ||
    !width ||
    width < frames ||
    width > frames + 2 ||
    edges.dims[0] !== 1 ||
    logits.dims[0] !== 1 ||
    logits.dims[1] !== vocab.vocab_size ||
    logits.dims[2] !== width ||
    !(logits.data instanceof Float32Array) ||
    !(edges.data instanceof Float32Array) ||
    logits.data.length !== width * vocab.vocab_size ||
    edges.data.length !== width
  )
    throw new Error("Incompatible acoustic outputs");
  const emission = new Float32Array(vocab.vocab_size * frames);
  for (let i = 0; i < vocab.vocab_size; i++)
    emission.set(
      logits.data.subarray(i * width, i * width + frames),
      i * frames,
    );
  return {
    frames,
    classes: vocab.vocab_size,
    emission,
    edge: edges.data.slice(0, frames),
  };
}

/** Keep one session and exactly one verified window of scores, never audio.
 * Avoid overlapping large model loads. Normal signal analysis never loads ORT. */
export async function acousticScores(
  samples: Float64Array,
  sampleRate: number,
  windowKey: string,
) {
  const root = process.env.SYNTHV_AGENT_ALIGNMENT_HOME;
  if (!root || !path.isAbsolute(root))
    throw new BridgeError(
      "Configure an absolute SYNTHV_AGENT_ALIGNMENT_HOME for local HFA inference.",
      "ALIGNER_UNAVAILABLE",
    );
  if (busy)
    throw new BridgeError(
      "The local aligner is busy. Retry after this phrase.",
      "ALIGNER_BUSY",
    );
  busy = true;
  clearTimeout(timer);
  try {
    const key = await identity(root);
    if (model?.key !== key) {
      await release();
      model = await openModel(root, key);
    }
    const { vocab, rate, hop, modelFingerprint, vocabularyFingerprint } = model;
    const hit = cached?.key === windowKey;
    if (!cached || !hit) {
      const scores = await infer(model, samples, sampleRate);
      if ((await identity(root)) !== key)
        throw new BridgeError(
          "Alignment model changed during inference.",
          "SOURCE_MISMATCH",
        );
      cached = { key: windowKey, scores };
    }
    return {
      scores: cached.scores,
      vocab,
      rate,
      hop,
      modelFingerprint,
      vocabularyFingerprint,
      cacheHit: hit,
    };
  } catch (error) {
    if (error instanceof BridgeError) throw error;
    throw new BridgeError(
      "Check the trusted alignment directory, HFA v5 assets and local CPU runtime.",
      "ALIGNER_UNAVAILABLE",
    );
  } finally {
    busy = false;
    if (model)
      timer = setTimeout(() => {
        void release().catch(() => {});
      }, 90000).unref();
  }
}
