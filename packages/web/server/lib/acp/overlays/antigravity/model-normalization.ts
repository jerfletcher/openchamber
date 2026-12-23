export const ANTIGRAVITY_DEFAULT_MODEL_ID = 'gemini-4-neon-high';

export function normalizeModelId(rawModelId: string, _variant?: string | null): string {
  // Passthrough: variant is carried separately by the runtime, model id is verbatim.
  return rawModelId;
}

export function resolveOpenAiCompatModel(requestedModel: string): string {
  return requestedModel;
}

export function inferModelLimits(modelId: string): { context: number; output: number } | null {
  if (/^gemini-/i.test(modelId) || /antigravity/i.test(modelId)) {
    return { context: 1000000, output: 64000 };
  }
  return null;
}

export function extractSessionMeta(_sessionResult: Record<string, unknown>): Record<string, unknown> | undefined {
  return undefined;
}
