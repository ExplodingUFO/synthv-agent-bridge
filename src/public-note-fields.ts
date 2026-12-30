// Only schema names may cross the diagnostic boundary. Never infer that a
// key is safe from its spelling or from its presence in a host response.
const PUBLIC_NOTE_FIELDS = new Set([
  "noteIndex", "onset", "duration", "endPosition", "pitch", "lyrics",
  "phonemes", "detune", "attributes", "absoluteOnset", "absoluteEnd",
  "absolutePitch", "onsetQuarters", "durationQuarters", "absoluteOnsetSeconds",
  "absoluteEndSeconds", "absoluteDurationSeconds", "languageOverride",
  "musicalType", "pitchAutoMode", "rapAccent", "retakeCount", "selected",
  "phonemeSequence", "phonesetOverride", "evenSyllableDuration",
  "phonemeAttributes", "computedPhonemes", "computedAttributes",
]);

export function isPublicNoteField(value: unknown): value is string {
  return typeof value === "string" && PUBLIC_NOTE_FIELDS.has(value);
}
