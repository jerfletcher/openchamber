import type { AcpAgentConfig, AcpSessionRecord } from '../acp-runtime.js';

export type DynamicRecord = Record<string, unknown>;

export interface AcpOverlayContext {
  dataDir: string;
  getDefaultModelId: (agentId: string) => string;
  emitEvent: (payload: DynamicRecord, directory?: string) => void;
  getSession: (sessionId: string) => DynamicRecord | undefined;
  listOwnedSessions: () => DynamicRecord[];
  isTurnActive: (sessionId: string) => boolean;
  saveSessionStore: () => void;
}

export interface AcpHistoryProvider {
  ownsSessionId: (sessionId: string) => boolean;
  sessionIdForExternalId: (externalId: string) => string;
  externalIdFromSessionId: (sessionId: string) => string | null;
  listHistoricalSessions: (ctx: AcpOverlayContext, directory?: string | null) => DynamicRecord[];
  loadHistoricalSession: (sessionId: string, ctx: AcpOverlayContext) => DynamicRecord | null;
  refreshSessionIfChanged?: (session: DynamicRecord, ctx: AcpOverlayContext) => void;
  syncSessionTitle?: (session: DynamicRecord, ctx: AcpOverlayContext) => string | null;
  recordDeletion?: (sessionId: string, ctx: AcpOverlayContext) => void;
  isDeleted?: (sessionId: string) => boolean;
}

export interface AcpModelNormalization {
  normalizeModelId?: (rawModelId: string, variant?: string | null) => string;
  resolveOpenAiCompatModel?: (requestedModel: string) => string;
  inferModelLimits?: (modelId: string) => { context: number; output: number } | null;
  extractSessionMeta?: (sessionResult: DynamicRecord) => Record<string, unknown> | undefined;
  defaultFallbackModelId?: string;
}

export interface AcpSubagentResolver {
  extractChildExternalId?: (update: DynamicRecord, outputText: string) => string | undefined;
  findUnlinkedChildExternalId?: (
    parentSession: DynamicRecord,
    toolPart: DynamicRecord,
    ctx: AcpOverlayContext,
  ) => string | undefined;
  createChildSessionFields?: (externalId: string, toolPart: DynamicRecord) => DynamicRecord;
  startLiveTail?: (childSessionId: string, parentSessionId: string, directory: string, ctx: AcpOverlayContext) => void;
  stopLiveTail?: (childSessionId: string, opts: { finalDrain?: boolean; outcome?: 'succeeded' | 'failed' }) => void;
  stopChildTailsForParent?: (parentSessionId: string, outcome?: 'succeeded' | 'failed') => void;
  isChildRunning?: (session: DynamicRecord, ctx: AcpOverlayContext) => boolean;
  close?: () => void;
}

export interface AcpToolNormalizer {
  normalizeToolName: (rawName: string, rawKind?: string) => string;
  normalizeToolInput?: (toolName: string, rawInput: DynamicRecord) => DynamicRecord;
  isSubagentTool?: (toolName: string) => boolean;
}

export interface AcpSessionKnowledgeAdapter {
  sync: (
    sessionId: string,
    directory: string,
    opts?: { responseStyleInstruction?: string | null; nextAgent?: string },
  ) => Promise<{ synced: boolean; skipped?: string }>;
  collectSummary?: (sessionId: string, directory: string) => Promise<{
    notes: Array<{ id: string; body: string }>;
    plans: Array<{ id: string; title: string }>;
    memory: { global: number; project: number };
  }>;
  setPin?: (
    sessionId: string,
    directory: string,
    kind: 'note' | 'plan',
    id: string,
    pinned: boolean,
  ) => Promise<{ notes: string[]; plans: string[] } | null>;
}

export interface AcpAgentRuntimePolicy {
  pooling: 'per-session' | 'per-cwd';
  supportsMidTurnSteer: boolean;
  warmUpModelsOnStart: boolean;
  extensionRequestMethods?: string[];
}

export interface AcpProviderOverlay {
  readonly id: string;
  readonly agentIds: readonly string[];
  readonly sessionPrefix: string;
  readonly defaultAgentConfig?: AcpAgentConfig;
  readonly policy: AcpAgentRuntimePolicy;
  readonly history?: AcpHistoryProvider;
  readonly models?: AcpModelNormalization;
  readonly subagents?: AcpSubagentResolver;
  readonly tools?: AcpToolNormalizer;
  readonly knowledge?: AcpSessionKnowledgeAdapter;
  normalizeExtensionNotification?: (method: string, params: unknown) => DynamicRecord | null;
  hydrateSession?: (session: DynamicRecord, acpSession: AcpSessionRecord) => void;
}

export class AcpOverlayRegistry {
  private readonly overlays = new Map<string, AcpProviderOverlay>();
  private readonly agentIndex = new Map<string, AcpProviderOverlay>();

  register(overlay: AcpProviderOverlay): void {
    const existing = this.overlays.get(overlay.id);
    if (existing) {
      for (const agentId of existing.agentIds) {
        if (this.agentIndex.get(agentId) === existing) {
          this.agentIndex.delete(agentId);
        }
      }
    }
    this.overlays.set(overlay.id, overlay);
    for (const agentId of overlay.agentIds) {
      this.agentIndex.set(agentId, overlay);
    }
  }

  forAgent(agentId: string | null | undefined): AcpProviderOverlay | undefined {
    if (!agentId) return undefined;
    return this.agentIndex.get(agentId);
  }

  forSessionId(sessionId: string | null | undefined): AcpProviderOverlay | undefined {
    if (!sessionId) return undefined;
    for (const overlay of this.overlays.values()) {
      if (overlay.sessionPrefix && sessionId.startsWith(overlay.sessionPrefix)) {
        return overlay;
      }
    }
    for (const overlay of this.overlays.values()) {
      if (overlay.history?.ownsSessionId(sessionId)) {
        return overlay;
      }
    }
    return undefined;
  }

  list(): AcpProviderOverlay[] {
    return Array.from(this.overlays.values());
  }

  clear(): void {
    this.overlays.clear();
    this.agentIndex.clear();
  }
}
