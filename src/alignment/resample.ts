/** Windowed sinc at the lower Nyquist limit. Reuse phases instead of running
 * trig functions per output sample. Coordinates remain tied to input frame 0. */
export function resampleMono(
  input: Float64Array,
  inputHz: number,
  outputHz: number,
) {
  if (inputHz === outputHz) return Float32Array.from(input);
  const scale = inputHz / outputHz,
    cutoff = Math.min(1, 1 / scale);
  const radius = Math.ceil(12 / cutoff),
    phases = 512;
  const output = new Float32Array(Math.round(input.length / scale));
  const table = new Map<number, Float64Array>();
  for (let i = 0; i < output.length; i++) {
    const x = i * scale,
      start = Math.floor(x);
    const phase = Math.round((x - start) * phases);
    let weights = table.get(phase);
    if (!weights) {
      weights = new Float64Array(radius * 2);
      let sum = 0;
      for (let j = 0; j < weights.length; j++) {
        const d = j - radius + 1 - phase / phases;
        const angle = Math.PI * cutoff * d;
        const w =
          (angle === 0 ? 1 : Math.sin(angle) / angle) *
          (1 + Math.cos((Math.PI * d) / radius));
        weights[j] = w;
        sum += w;
      }
      for (let j = 0; j < weights.length; j++) weights[j] = weights[j]! / sum;
      table.set(phase, weights);
    }
    let value = 0;
    const from = start - radius + 1;
    const stop = Math.min(weights.length, input.length - from);
    for (let j = Math.max(0, -from); j < stop; j++)
      value += input[from + j]! * weights[j]!;
    output[i] = value;
  }
  return output;
}
