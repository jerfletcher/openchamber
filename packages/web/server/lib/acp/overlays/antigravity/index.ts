import type { AcpProviderOverlay, AcpOverlayContext, AcpHistoryProvider, AcpSubagentResolver, AcpToolNormalizer, AcpModelNormalization, DynamicRecord } from '../../core/acp-overlay.js';
import { DEFAULT_ACP_AGENTS } from '../../acp-runtime.js';
import { syncSessionTitleFromDb, listHistoricalSessions, loadHistoricalSession, isHistoricalGeminiId } from './history-provider.js';
import { extractSubagentConversationId, findUnlinkedSubagentConversationId, normalizeSubagentInput } from './subagent-resolver.js';
import { normalizeToolName, normalizeToolInput, isSubagentTool } from './tool-normalizer.js';
import { normalizeModelId, resolveOpenAiCompatModel, inferModelLimits, extractSessionMeta, ANTIGRAVITY_DEFAULT_MODEL_ID } from './model-normalization.js';
import { SubagentTailer } from './subagent-tailer.js';
import { GeminiDbAccess } from './db.js';

export interface AntigravityOverlayHost {
  getGeminiDb: () => unknown | null;
  getDefaultModelId: (agentId: string) => string;
  applyAutoTitle: (session: DynamicRecord | null, title: string, directory?: string) => boolean;
  sanitizeSession: (session: DynamicRecord | null) => DynamicRecord | null;
  isDeleted: (sessionId: string) => boolean;
  recordDeletion: (sessionId: string) => void;
  loadTranscriptMessages: (convId: string, sessionId: string) => DynamicRecord[];
  sessions: Map<string, DynamicRecord>;
}

function isAntigravitySessionId(sessionId: string): boolean {
  return sessionId.startsWith('ses_agy_');
}

export function createAntigravityOverlay(host: AntigravityOverlayHost): AcpProviderOverlay {
  const tailer = new SubagentTailer();
  const history: AcpHistoryProvider = {
    ownsSessionId: (sessionId: string) => isAntigravitySessionId(sessionId) || isHistoricalGeminiId(sessionId, host as never),
    sessionIdForExternalId: (externalId: string) => externalId.startsWith('ses_agy_') ? externalId : `ses_agy_${externalId}`,
    externalIdFromSessionId: (sessionId: string) => isAntigravitySessionId(sessionId) ? sessionId.replace(/^ses_agy_/, '') : null,
    listHistoricalSessions: (_ctx: AcpOverlayContext, _directory?: string | null) => listHistoricalSessions(host as never),
    loadHistoricalSession: (sessionId: string, _ctx: AcpOverlayContext) => loadHistoricalSession(sessionId, host as never),
    refreshSessionIfChanged: (_session, _ctx) => undefined,
    syncSessionTitle: (session: DynamicRecord, _ctx: AcpOverlayContext) => {
      if (syncSessionTitleFromDb(session, host as never)) return typeof session.title === 'string' ? session.title : null;
      return null;
    },
    recordDeletion: (sessionId: string, _ctx: AcpOverlayContext) => { host.recordDeletion(sessionId); },
    isDeleted: (sessionId: string) => host.isDeleted(sessionId),
  };
  const subagents: AcpSubagentResolver = {
    extractChildExternalId: (update: DynamicRecord, outputText: string) => extractSubagentConversationId(update, outputText),
    findUnlinkedChildExternalId: (parentSession: DynamicRecord, toolPart: DynamicRecord, _ctx: AcpOverlayContext) => findUnlinkedSubagentConversationId({ getGeminiDb: host.getGeminiDb }, parentSession, toolPart),
    createChildSessionFields: (externalId: string, _toolPart: DynamicRecord) => ({
      id: `ses_agy_${externalId}`,
      geminiConvId: externalId,
      agent: 'antigravity',
      isHistoricalGemini: true,
      isHistoricalSession: true,
    }),
    startLiveTail: (childSessionId: string, parentSessionId: string, directory: string, ctx: AcpOverlayContext) => tailer.startLiveTail(childSessionId, parentSessionId, directory, ctx),
    stopLiveTail: (childSessionId: string, opts?: { finalDrain?: boolean; outcome?: 'succeeded' | 'failed' }) => tailer.stopLiveTail(childSessionId, opts),
    stopChildTailsForParent: (parentSessionId: string, outcome?: 'succeeded' | 'failed') => tailer.stopChildTailsForParent(parentSessionId, outcome),
    isChildRunning: (session: DynamicRecord, _ctx: AcpOverlayContext) => typeof session.id === 'string' && tailer.isTailing(session.id),
    close: () => tailer.close(),
  };
  const tools: AcpToolNormalizer = {
    normalizeToolName: (rawName: string, rawKind?: string) => normalizeToolName(rawName, rawKind),
    normalizeToolInput: (toolName: string, rawInput: DynamicRecord) => normalizeToolInput(toolName, rawInput),
    isSubagentTool: (toolName: string) => isSubagentTool(toolName),
  };
  const models: AcpModelNormalization = {
    normalizeModelId: (rawModelId: string, variant?: string | null) => normalizeModelId(rawModelId, variant),
    resolveOpenAiCompatModel: (requestedModel: string) => resolveOpenAiCompatModel(requestedModel),
    inferModelLimits: (modelId: string) => inferModelLimits(modelId),
    extractSessionMeta: (sessionResult: DynamicRecord) => extractSessionMeta(sessionResult as Record<string, unknown>),
    defaultFallbackModelId: ANTIGRAVITY_DEFAULT_MODEL_ID,
  };
  const agentConfig = (DEFAULT_ACP_AGENTS as unknown as Array<Record<string, unknown>>).find((c) => c.id === 'antigravity') as never;
  return {
    id: 'antigravity',
    agentIds: ['antigravity'],
    sessionPrefix: 'ses_agy_',
    defaultAgentConfig: agentConfig,
    policy: { pooling: 'per-cwd', supportsMidTurnSteer: true, warmUpModelsOnStart: false },
    history,
    models,
    subagents,
    tools,
  };
}

export function createAntigravityOverlayWithDb(host: Omit<AntigravityOverlayHost, 'getGeminiDb'> & { geminiDb?: () => unknown | null }): AcpProviderOverlay {
  const dbAccess = new GeminiDbAccess(host.geminiDb as never);
  return createAntigravityOverlay({ ...host, getGeminiDb: () => dbAccess.getGeminiDb() });
}

export { normalizeSubagentInput };
