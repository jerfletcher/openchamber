import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import EventEmitter from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import {
  AcpRuntime,
  DEFAULT_ACP_AGENTS,
  type AcpAgentConfig,
  type AcpPendingPermissionRecord,
  type AcpPendingQuestionRecord,
  type AcpRuntimeOptions,
} from './acp-runtime.js';
import type { JsonValue } from '../event-stream/contracts.js';
import {
  BACKUP_SIZE_THRESHOLD_BYTES,
  SAVE_DEBOUNCE_MS,
  loadDeletedHistoricalIds,
  loadSessionsFromDisk,
  makeBackupPath,
  normalizeAcpVariant,
  registerDirtyBridge,
  sanitizeSession,
  saveDeletedHistoricalIds,
  serializeSessionForDisk,
  serializeSessionsPayload,
  unregisterDirtyBridge,
} from './core/acp-persistence.js';
import { buildPromptBlocks, buildPromptPayload, type AcpBridgeNotice } from './core/acp-prompt.js';
import { formatUnifiedDiff } from './core/acp-tool-events.js';
import {
  cancelPermissions as relayCancelPermissions,
  cancelQuestions as relayCancelQuestions,
  findPendingQuestionEntry as relayFindPendingQuestionEntry,
  getPendingForm as relayGetPendingForm,
  handlePermissionRequest as relayHandlePermissionRequest,
  handlePermissionSettled as relayHandlePermissionSettled,
  handleQuestionRequest as relayHandleQuestionRequest,
  handleQuestionSettled as relayHandleQuestionSettled,
  listPendingForms as relayListPendingForms,
  listPendingPermissions as relayListPendingPermissions,
  listPendingQuestions as relayListPendingQuestions,
  respondToPermission as relayRespondToPermission,
  respondToQuestion as relayRespondToQuestion,
  type InteractionRelayHost,
  type PendingPermissionEntry,
  type PendingQuestionEntry,
} from './core/acp-interaction-relay.js';
import {
  abortTurn as runnerAbortTurn,
  canSteerMidTurn as runnerCanSteerMidTurn,
  deliverAndExecuteTurn as runnerDeliverAndExecuteTurn,
  executeTurn as runnerExecuteTurn,
  startTurn as runnerStartTurn,
  supersedeActiveTurn as runnerSupersedeActiveTurn,
  type PendingTurnEntry,
  type TurnAbortController,
  type TurnRunnerHost,
} from './core/acp-turn-runner.js';

export {
  buildPromptBlocks,
  buildPromptPayload,
  formatUnifiedDiff,
  serializeSessionForDisk,
  type AcpBridgeNotice,
};

export interface AcpBridgeEventHub {
  injectEvent?: (event: { payload: JsonValue; directory: string; spaceId: string | null }) => void;
}

export interface AcpSessionBridgeOptions extends AcpRuntimeOptions {
  runtime?: AcpRuntime;
  dataDir?: string;
  eventHub?: AcpBridgeEventHub | null;
  broadcastUiEvent?: ((payload: unknown) => void) | null;
  getGeminiDb?: () => DatabaseSync | null;
  warmUpModels?: boolean;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Bridge session objects carry dynamic OpenChamber/ACP wire shapes.
type DynamicRecord = Record<string, any>;

// Overlay-bound helpers (M3 lifts these into overlays/antigravity/)
function normalizeSubagentInput(input: DynamicRecord): DynamicRecord {
  const prompt = input.Prompt ?? input.prompt;
  const description = input.Role ?? input.description;
  const subagentType = input.TypeName ?? input.subagent_type;
  const agent = subagentType ?? input.agent;
  return {
    ...input,
    ...(prompt !== undefined ? { prompt } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(subagentType !== undefined ? { subagent_type: subagentType } : {}),
    ...(agent !== undefined ? { agent } : {}),
  };
}

function extractSubagentConversationId(update: DynamicRecord, outputText: string): string | undefined {
  const direct = update?.rawOutput && typeof update.rawOutput === 'object'
    ? (update.rawOutput as DynamicRecord).conversationId
    : undefined;
  if (typeof direct === 'string' && direct.trim()) {
    return direct.trim();
  }
  if (outputText) {
    const idx = outputText.indexOf('{');
    if (idx !== -1) {
      try {
        const parsed = JSON.parse(outputText.slice(idx)) as DynamicRecord;
        if (typeof parsed?.conversationId === 'string' && parsed.conversationId.trim()) {
          return parsed.conversationId.trim();
        }
      } catch {
        // Ignore non-JSON outputText
      }
    }
    const match = outputText.match(/"conversationId"\s*:\s*"([^"]+)"/);
    if (match && match[1] && match[1].trim()) {
      return match[1].trim();
    }
  }
  return undefined;
}

function parseTimestampMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      return Number.isFinite(n) ? n : null;
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

type SubagentTailPartSnapshot = {
  type: 'reasoning' | 'text' | 'tool';
  text?: string;
  ordinal?: number;
  status?: string;
  output?: string;
};

type SubagentTailState = {
  childSessionId: string;
  parentSessionId: string;
  convId: string;
  transcriptPath: string;
  directory: string;
  watcher: fs.FSWatcher | null;
  timer: ReturnType<typeof setInterval> | null;
  debounceTimer: ReturnType<typeof setTimeout> | null;
  startedEmitted: boolean;
  activeAssistantMsgId: string | null;
  emittedMsgIds: Set<string>;
  emittedParts: Map<string, SubagentTailPartSnapshot>;
};

export class AcpSessionBridge extends EventEmitter {
  runtime: AcpRuntime;
  dataDir: string;
  storageFile: string;
  deletedHistoricalFile: string;
  deletedHistoricalIds: Set<string>;
  sessions: Map<string, DynamicRecord>;
  activeTurns: Map<string, TurnAbortController>;
  pendingTurns: Map<string, PendingTurnEntry[]>;
  pendingPermissions: Map<string, PendingPermissionEntry>;
  pendingQuestions: Map<string, PendingQuestionEntry>;
  eventHub: AcpBridgeEventHub | null;
  uiBroadcaster: ((payload: unknown) => void) | null;
  _eventSeq: number;
  _msgSeq: number;
  _geminiDb?: DatabaseSync | null;
  _customGetGeminiDb?: (() => DatabaseSync | null) | undefined;
  _saveTimer: ReturnType<typeof setTimeout> | null;
  _saveDirty: boolean;
  _saveInFlight: Promise<void> | null;
  _saveSeq: number;
  _checkedLegacyBackup: boolean;
  _saveDebounceMs: number;
  _transcriptStats: Map<string, { mtimeMs: number; size: number }>;
  _subagentTails: Map<string, SubagentTailState>;

  private readonly _interactionHost: InteractionRelayHost;
  private readonly _turnHost: TurnRunnerHost;

  constructor(options: AcpSessionBridgeOptions = {}) {
    super();
    this.runtime = options.runtime || new AcpRuntime(options);
    this.dataDir = options.dataDir || path.join(process.env.HOME || os.homedir(), '.config', 'openchamber');
    this.storageFile = path.join(this.dataDir, 'acp-sessions.json');
    this.deletedHistoricalFile = path.join(this.dataDir, 'deleted-gemini-sessions.json');
    this.deletedHistoricalIds = new Set();
    this.sessions = new Map();
    this.activeTurns = new Map();
    this.pendingTurns = new Map();
    this.pendingPermissions = new Map();
    this.pendingQuestions = new Map();
    this.eventHub = options.eventHub || null;
    this.uiBroadcaster = typeof options.broadcastUiEvent === 'function' ? options.broadcastUiEvent : null;
    this._customGetGeminiDb = typeof options.getGeminiDb === 'function' ? options.getGeminiDb : undefined;
    this._eventSeq = 0;
    this._msgSeq = 0;
    this._saveTimer = null;
    this._saveDirty = false;
    this._saveInFlight = null;
    this._saveSeq = 0;
    this._checkedLegacyBackup = false;
    this._saveDebounceMs = SAVE_DEBOUNCE_MS;
    this._transcriptStats = new Map();
    this._subagentTails = new Map();

    this._interactionHost = {
      runtime: this.runtime,
      sessions: this.sessions,
      pendingPermissions: this.pendingPermissions,
      pendingQuestions: this.pendingQuestions,
      findSessionByAcpId: (acpSessionId) => this.findSessionByAcpId(acpSessionId),
      broadcastUiEvent: (payload) => this.broadcastUiEvent(payload),
      emitEvent: (payload, directory) => this.emitEvent(payload, directory),
    };

    this._turnHost = {
      runtime: this.runtime,
      sessions: this.sessions,
      activeTurns: this.activeTurns,
      pendingTurns: this.pendingTurns,
      nextMsgSeq: () => ++this._msgSeq,
      getAgentConfig: (agentOrProviderId) => this.getAgentConfig(agentOrProviderId),
      getDefaultModelId: (agentId) => this._getDefaultModelId(agentId),
      getSession: (sessionId) => this.getSession(sessionId),
      createSession: (opts) => this.createSession(opts),
      saveToDisk: () => this.saveToDisk(),
      emitEvent: (payload, directory) => this.emitEvent(payload, directory),
      emitNotice: (payload) => { this.emit('notice', payload); },
      cancelPermissions: (sessionID) => this.cancelPermissions(sessionID),
      cancelQuestions: (sessionID) => this.cancelQuestions(sessionID),
      syncAcpSessionState: (session, acpSession, directory) => this._syncAcpSessionState(session, acpSession, directory),
      applyAcpChunk: (session, chunk, directory) => this._applyAcpChunk(session, chunk, directory),
      applyRuntimeModelAndVariant: (acpSessionId, baseModelId, variant, session, directory) =>
        this._applyRuntimeModelAndVariant(acpSessionId, baseModelId, variant, session, directory),
      normalizeSubagentInput: (input) => normalizeSubagentInput(input),
      extractSubagentConversationId: (update, outputText) => extractSubagentConversationId(update, outputText),
      findUnlinkedSubagentConversationId: (session, toolPart) => this._findUnlinkedSubagentConversationId(session, toolPart),
      startSubagentTail: (childSessionId, parentSessionId, directory) => this._startSubagentTail(childSessionId, parentSessionId, directory),
      stopSubagentTail: (childSessionId, opts) => this._stopSubagentTail(childSessionId, opts),
      stopChildTailsForParent: (parentSessionId, outcome) => this._stopChildTailsForParent(parentSessionId, outcome),
      syncSessionTitleFromOverlay: (session, directory) => this._syncSessionTitleFromGeminiDb(session, directory),
    supportsMidTurnSteer: (session) => {
      const overlay = this._antigravityOverlay as any;
      if (overlay?.policy && session?.agent === 'antigravity') return Boolean(overlay.policy.supportsMidTurnSteer);
      return session?.agent === 'antigravity';
    },
    normalizeToolName: (rawName, kind) => {
      const overlay = this._antigravityOverlay as any;
      if (overlay?.tools?.normalizeToolName) return overlay.tools.normalizeToolName(rawName, kind);
      return rawName === 'invoke_subagent' ? 'subagent' : rawName;
    },
    mapChildSessionId: (externalId) => {
      const overlay = this._antigravityOverlay as any;
      if (overlay?.history?.sessionIdForExternalId) return overlay.history.sessionIdForExternalId(externalId);
      return externalId.startsWith('ses_agy_') ? externalId : `ses_agy_${externalId}`;
    },
    createChildSessionFields: (externalId, toolPart) => {
      const overlay = this._antigravityOverlay as any;
      if (overlay?.subagents?.createChildSessionFields) return overlay.subagents.createChildSessionFields(externalId, toolPart);
      return { id: `ses_agy_${externalId}`, geminiConvId: externalId, agent: toolPart?.state?.input?.subagent_type || 'antigravity', title: toolPart?.state?.input?.description || 'Subagent', isHistoricalGemini: true, isHistoricalSession: true };
    },
    resumeSessionId: (session) => (typeof session?.geminiConvId === 'string' && session.geminiConvId) ? session.geminiConvId : (session?.acpSessionId || null),
    fallbackAgentId: () => 'antigravity',
    };

    this.loadFromDisk();
    this.loadDeletedHistorical();
    void this._initAntigravityOverlay();

    if (typeof this.runtime.on === 'function') {
      this.runtime.on('permission_request', (request: AcpPendingPermissionRecord) => this.handlePermissionRequest(request));
      this.runtime.on('permission_settled', (settled: { requestId: string; sessionId: string; outcome: DynamicRecord }) => this.handlePermissionSettled(settled));
      this.runtime.on('question_request', (request: AcpPendingQuestionRecord) => this.handleQuestionRequest(request));
      this.runtime.on('question_settled', (settled: { requestId: string; sessionId: string; outcome: DynamicRecord }) => this.handleQuestionSettled(settled));
      this.runtime.on('session_title', (update: { sessionId?: string; title?: string }) => this.handleSessionTitle(update));
      this.runtime.on('agent_models_updated', (update: { agentId?: string; models?: unknown[]; defaultModel?: string }) => {
        this.emitEvent({
          type: 'openchamber:acp-catalog-updated',
          properties: {
            agentId: update?.agentId || 'antigravity',
            models: Array.isArray(update?.models) ? update.models : [],
            defaultModel: update?.defaultModel || null,
          },
        }, 'global');
      });
    }

    const isTestEnv = Boolean(process.env.BUN_TEST || process.env.VITEST || process.env.NODE_ENV === 'test');
    void isTestEnv;
  }

  private _antigravityOverlay: unknown = null;
  private _overlayInitPromise: Promise<void> | null = null;

  private async _initAntigravityOverlay(): Promise<void> {
    if (this._overlayInitPromise) return this._overlayInitPromise;
    if (!process.env.OPENCHAMBER_ACP_OVERLAYS || !process.env.OPENCHAMBER_ACP_OVERLAYS.toLowerCase().includes('antigravity')) return;
    this._overlayInitPromise = (async () => {
      try {
        const mod = await import('./overlays/index.js');
        const host = {
          getGeminiDb: () => this._getGeminiDb(),
          getDefaultModelId: (agentId: string) => this._getDefaultModelId(agentId),
          applyAutoTitle: (session: any, title: string, directory?: string) => this._applyAutoTitle(session, title, directory),
          sanitizeSession: (session: any) => this._sanitizeSession(session),
          isDeleted: (sessionId: string) => this.deletedHistoricalIds.has(sessionId),
          recordDeletion: (sessionId: string) => { this.deletedHistoricalIds.add(sessionId); this.saveDeletedHistorical(); },
          loadTranscriptMessages: (convId: string, sessionId: string) => this.loadTranscriptMessages(convId, sessionId),
          sessions: this.sessions,
        };
        const registry = await mod.buildOverlayRegistry(host as never);
        const overlay = registry.forAgent('antigravity');
        if (overlay) this._antigravityOverlay = overlay;
      } catch (e) {
        console.warn('[acp-bridge] Failed to load Antigravity overlay:', e instanceof Error ? e.message : String(e));
      }
    })();
    return this._overlayInitPromise;
  }

  private _overlayCtx(): any {
    return {
      dataDir: this.dataDir,
      getDefaultModelId: (agentId: string) => this._getDefaultModelId(agentId),
      emitEvent: (payload: any, directory?: string) => this.emitEvent(payload, directory),
      getSession: (sessionId: string) => this.sessions.get(sessionId),
      listOwnedSessions: () => Array.from(this.sessions.values()),
      isTurnActive: (sessionId: string) => this.activeTurns.has(sessionId),
      saveSessionStore: () => this.saveToDisk(),
    };
  }

  _getDefaultModelId(agentId: string = 'antigravity'): string {
    const cfg = this.getAgentConfig(agentId);
    return cfg?.defaultModel || cfg?.models?.[0]?.id || '';
  }

  _applyAutoTitle(session: DynamicRecord | null, rawTitle: unknown, directory?: string): boolean {
    if (!session || session.customTitle === true) return false;
    const nextTitle = typeof rawTitle === 'string' ? rawTitle.trim() : '';
    if (!nextTitle || session.title === nextTitle) return false;
    session.title = nextTitle;
    if (!session.isHistoricalGemini) {
      this.saveToDisk();
    }
    const resolvedDir = directory || session.location?.directory || 'global';
    this.emitEvent({
      type: 'session.renamed',
      data: { sessionID: session.id, title: nextTitle },
      properties: { sessionID: session.id, title: nextTitle },
    }, resolvedDir);
    return true;
  }

  handleSessionTitle(update: { sessionId?: string; title?: string } = {}): void {
    const acpSessionId = typeof update?.sessionId === 'string' ? update.sessionId : '';
    const title = typeof update?.title === 'string' ? update.title : '';
    if (!acpSessionId || !title.trim()) return;
    const session = this.findSessionByAcpId(acpSessionId);
    if (!session) return;
    this._applyAutoTitle(session, title, session.location?.directory || 'global');
  }

  _syncSessionTitleFromGeminiDb(session: DynamicRecord | null, directory?: string): boolean {
    if (this._antigravityOverlay && (this._antigravityOverlay as any).history?.syncSessionTitle) { const r = (this._antigravityOverlay as any).history.syncSessionTitle(session, this._overlayCtx()); return Boolean(r); }
    if (!session || session.customTitle === true) return false;
    if (session.agent && session.agent !== 'antigravity') return false;
    const candidateConvIds: string[] = [];
    const acpConvId = typeof session.acpSessionId === 'string' ? session.acpSessionId.trim() : '';
    const geminiConvId = typeof session.geminiConvId === 'string' ? session.geminiConvId.trim() : '';
    if (acpConvId) candidateConvIds.push(acpConvId);
    if (geminiConvId && geminiConvId !== acpConvId) candidateConvIds.push(geminiConvId);
    if (candidateConvIds.length === 0) return false;

    const db = this._getGeminiDb();
    if (!db) return false;
    try {
      const stmt = db.prepare(`
        SELECT title
        FROM conversation_summaries
        WHERE conversation_id = ?
      `);
      for (const convId of candidateConvIds) {
        const row = stmt.get(convId) as { title?: string | null } | undefined;
        const dbTitle = typeof row?.title === 'string' ? row.title.trim() : '';
        if (dbTitle) {
          return this._applyAutoTitle(session, dbTitle, directory);
        }
      }
      return false;
    } catch (e) {
      console.warn('[acp-bridge] Error syncing session title from Gemini DB:', e instanceof Error ? e.message : String(e));
      return false;
    }
  }

  setUiBroadcaster(broadcast: ((payload: unknown) => void) | null): void {
    this.uiBroadcaster = typeof broadcast === 'function' ? broadcast : null;
  }

  broadcastUiEvent(payload: unknown): boolean {
    if (!this.uiBroadcaster) return false;
    try {
      this.uiBroadcaster(payload);
      return true;
    } catch (err) {
      console.warn('[acp-bridge] Failed to broadcast the permission event:', err instanceof Error ? err.message : err);
      return false;
    }
  }

  findSessionByAcpId(acpSessionId: string): DynamicRecord | null {
    for (const session of this.sessions.values()) {
      if (session.acpSessionId === acpSessionId) return session;
    }
    return null;
  }

  handlePermissionRequest(request: AcpPendingPermissionRecord): void {
    relayHandlePermissionRequest(this._interactionHost, request);
  }

  handlePermissionSettled(settled: { requestId: string; sessionId: string; outcome: DynamicRecord }): void {
    relayHandlePermissionSettled(this._interactionHost, settled);
  }

  listPendingPermissions(sessionID: string) {
    return relayListPendingPermissions(this._interactionHost, sessionID);
  }

  respondToPermission(sessionID: string, requestId: string, optionId: string | null | undefined) {
    return relayRespondToPermission(this._interactionHost, sessionID, requestId, optionId);
  }

  cancelPermissions(sessionID: string): number {
    return relayCancelPermissions(this._interactionHost, sessionID);
  }

  _findPendingQuestionEntry(requestOrFormId: string) {
    return relayFindPendingQuestionEntry(this._interactionHost, requestOrFormId);
  }

  handleQuestionRequest(request: AcpPendingQuestionRecord): void {
    relayHandleQuestionRequest(this._interactionHost, request);
  }

  handleQuestionSettled(settled: { requestId: string; sessionId: string; outcome: DynamicRecord }): void {
    relayHandleQuestionSettled(this._interactionHost, settled);
  }

  listPendingForms(sessionID?: string, directory?: string | null): DynamicRecord[] {
    return relayListPendingForms(this._interactionHost, sessionID, directory);
  }

  getPendingForm(sessionID: string, formID: string): DynamicRecord | null {
    return relayGetPendingForm(this._interactionHost, sessionID, formID);
  }

  listPendingQuestions(sessionID: string) {
    return relayListPendingQuestions(this._interactionHost, sessionID);
  }

  respondToQuestion(
    sessionID: string,
    requestOrFormId: string,
    answer: Record<string, unknown> | null | undefined,
  ) {
    return relayRespondToQuestion(this._interactionHost, sessionID, requestOrFormId, answer);
  }

  cancelQuestions(sessionID: string): number {
    return relayCancelQuestions(this._interactionHost, sessionID);
  }

  setEventHub(hub: AcpBridgeEventHub | null): void {
    this.eventHub = hub;
  }

  _allAgentConfigs(): AcpAgentConfig[] {
    if (typeof this.runtime?.getRegisteredAgents === 'function') {
      return this.runtime.getRegisteredAgents();
    }
    return DEFAULT_ACP_AGENTS;
  }

  getAgentConfig(agentOrProviderId: unknown): AcpAgentConfig | null {
    if (typeof agentOrProviderId !== 'string' || !agentOrProviderId) return null;
    return this._allAgentConfigs().find((a) => a.id === agentOrProviderId || a.providerId === agentOrProviderId) || null;
  }

  isAcpAgent(agentId: unknown): boolean {
    return Boolean(agentId && this.getAgentConfig(agentId));
  }

  isAcpProvider(providerId: unknown): boolean {
    return Boolean(providerId && this.getAgentConfig(providerId));
  }

  resolveAcpAgent({ agent, providerID, engine, agents }: { agent?: unknown; providerID?: unknown; engine?: unknown; agents?: unknown } = {}): AcpAgentConfig | null {
    if (agent && this.isAcpAgent(agent)) return this.getAgentConfig(agent);
    if (providerID && this.isAcpProvider(providerID)) return this.getAgentConfig(providerID);
    if (Array.isArray(agents)) {
      for (const entry of agents) {
        const name = typeof entry === 'string' ? entry : (entry as DynamicRecord | null)?.name || (entry as DynamicRecord | null)?.id;
        if (name && this.isAcpAgent(name)) return this.getAgentConfig(name);
      }
    }
    if (engine === 'acp') {
      return this.getAgentConfig('antigravity') || this._allAgentConfigs()[0] || null;
    }
    return null;
  }

  getCatalogAugmentation() {
    const available = typeof this.runtime?.getAvailableAgents === 'function'
      ? this.runtime.getAvailableAgents()
      : DEFAULT_ACP_AGENTS;
    const agents: Array<DynamicRecord & { id: string }> = [];
    const providers: Array<DynamicRecord & { id: string }> = [];
    const models: Array<DynamicRecord & { id: string; variants?: unknown[] }> = [];
    for (const cfg of available) {
      if (!Array.isArray(cfg.models) || cfg.models.length === 0) continue;
      const providerID = cfg.providerId || cfg.id;
      const defaultModelId = cfg.defaultModel || cfg.models[0]?.id;
      agents.push({
        id: cfg.id,
        name: cfg.id,
        description: cfg.description || cfg.name,
        mode: 'primary',
        model: defaultModelId ? { providerID, modelID: defaultModelId } : undefined,
        hidden: false,
        permissions: [],
        request: { settings: {}, headers: {}, body: {} },
      });
      providers.push({
        id: providerID,
        name: cfg.providerName || cfg.name || cfg.id,
        activation: 'enabled',
      });
      for (const m of cfg.models) {
        const variants = Array.isArray(m.variants)
          ? m.variants.map((v) => ({ id: v, settings: { reasoningEffort: v } }))
          : [];
        models.push({
          id: `${providerID}/${m.id}`,
          modelID: m.id,
          providerID,
          name: m.name || m.id,
          enabled: true,
          variants,
          limit: {
            context: m.context || 200000,
            input: m.context || 200000,
            output: m.output || 16000,
          },
          modalities: { input: ['text', 'image'] },
        });
      }
    }
    return { agents, providers, models };
  }

  loadDeletedHistorical(): void {
    this.deletedHistoricalIds = loadDeletedHistoricalIds(this.deletedHistoricalFile);
  }

  saveDeletedHistorical(): void {
    saveDeletedHistoricalIds(this.dataDir, this.deletedHistoricalFile, this.deletedHistoricalIds);
  }

  _getGeminiDb(): DatabaseSync | null {
    if (this._customGetGeminiDb) return this._customGetGeminiDb();
    if (this._geminiDb !== undefined) return this._geminiDb;
    const geminiDbPath = path.join(process.env.HOME || os.homedir(), '.gemini', 'antigravity-cli', 'conversation_summaries.db');
    if (!fs.existsSync(geminiDbPath)) {
      this._geminiDb = null;
      return null;
    }
    try {
      this._geminiDb = new DatabaseSync(geminiDbPath, { readOnly: true });
    } catch (e) {
      console.warn('[acp-bridge] Error opening conversation_summaries.db:', e instanceof Error ? e.message : String(e));
      this._geminiDb = null;
    }
    return this._geminiDb;
  }

  _findUnlinkedSubagentConversationId(session: DynamicRecord, toolPart: DynamicRecord): string | undefined {
    if (this._antigravityOverlay && (this._antigravityOverlay as any).subagents) return (this._antigravityOverlay as any).subagents.findUnlinkedChildExternalId(session, toolPart, this._overlayCtx());
    const parentConvId =
      (typeof session?.geminiConvId === 'string' && session.geminiConvId.trim())
      || (typeof session?.acpSessionId === 'string' && session.acpSessionId.trim())
      || '';
    if (!parentConvId) return undefined;

    const db = this._getGeminiDb();
    if (!db) return undefined;

    const alreadyLinked = new Set<string>();
    const messages = Array.isArray(session.messages) ? session.messages : [];
    for (const msg of messages) {
      const content = Array.isArray(msg?.content) ? msg.content : [];
      for (const part of content) {
        if (part?.type !== 'tool') continue;
        const isSubagentPart = part.tool === 'subagent' || part.name === 'subagent';
        if (!isSubagentPart) continue;
        const linkedSessionId = part.state?.metadata?.sessionID;
        if (typeof linkedSessionId === 'string' && linkedSessionId.trim()) {
          alreadyLinked.add(linkedSessionId.trim().replace(/^ses_agy_/, ''));
        }
      }
    }

    try {
      const rows = db.prepare(`
        SELECT conversation_id, last_modified_time
        FROM conversation_summaries
        WHERE parent_conversation_id = ?
        ORDER BY last_modified_time DESC
      `).all(parentConvId) as Array<{
        conversation_id?: string | null;
        last_modified_time?: string | number | null;
      }>;

      const unlinked: Array<{ conversationId: string; lastModMs: number | null }> = [];
      for (const row of rows) {
        const convId = typeof row.conversation_id === 'string' ? row.conversation_id.trim() : '';
        if (!convId || alreadyLinked.has(convId)) continue;
        unlinked.push({
          conversationId: convId,
          lastModMs: parseTimestampMs(row.last_modified_time),
        });
      }
      if (unlinked.length === 0) return undefined;

      const createdMs = typeof toolPart?.time?.created === 'number' ? toolPart.time.created : 0;
      const thresholdMs = createdMs - 5000;
      const recentMatch = unlinked.find(
        (entry) => entry.lastModMs !== null && entry.lastModMs >= thresholdMs,
      );
      return (recentMatch ?? unlinked[0])?.conversationId;
    } catch (e) {
      console.warn('[acp-bridge] Error looking up subagent conversation_id from DB:', e instanceof Error ? e.message : String(e));
      return undefined;
    }
  }

  getGeminiHistorySessions(): DynamicRecord[] {
    if (this._antigravityOverlay && (this._antigravityOverlay as any).history) return (this._antigravityOverlay as any).history.listHistoricalSessions(this._overlayCtx());
    const db = this._getGeminiDb();
    if (!db) return [];
    try {
      const rows = db.prepare(`
        SELECT conversation_id, title, preview, last_modified_time, workspace_uris, step_count, parent_conversation_id, nesting_depth
        FROM conversation_summaries
        WHERE step_count > 0
        ORDER BY last_modified_time DESC
      `).all() as Array<{
        conversation_id?: string | null;
        title?: string | null;
        preview?: string | null;
        last_modified_time?: string | number | null;
        workspace_uris?: string | null;
        step_count?: number | null;
        parent_conversation_id?: string | null;
        nesting_depth?: number | null;
      }>;

      const availableConvIds = new Set<string>();
      for (const row of rows) {
        const convId = String(row.conversation_id || '');
        if (!convId) continue;
        const sessionId = `ses_agy_${convId}`;
        if (this.deletedHistoricalIds.has(sessionId) || this.deletedHistoricalIds.has(convId)) {
          continue;
        }
        availableConvIds.add(convId);
      }

      const geminiConvToSessionId = new Map<string, string>();
      const geminiConvToSession = new Map<string, DynamicRecord>();
      for (const session of this.sessions.values()) {
        if (typeof session?.id !== 'string' || !session.id) continue;
        const gConvId = typeof session?.geminiConvId === 'string' ? session.geminiConvId.trim() : '';
        if (gConvId) {
          geminiConvToSessionId.set(gConvId, session.id);
          geminiConvToSession.set(gConvId, session);
        }
        const acpConvId = typeof session?.acpSessionId === 'string' ? session.acpSessionId.trim() : '';
        if (acpConvId) {
          geminiConvToSessionId.set(acpConvId, session.id);
          geminiConvToSession.set(acpConvId, session);
        }
      }

      const results: DynamicRecord[] = [];
      for (const row of rows) {
        const convId = String(row.conversation_id || '');
        if (!convId || !availableConvIds.has(convId)) continue;
        const sessionId = `ses_agy_${convId}`;
        const ownedSession = this.sessions.get(sessionId) ?? geminiConvToSession.get(convId);
        if (ownedSession) {
          const dbTitle = typeof row.title === 'string' ? row.title.trim() : '';
          if (dbTitle && (!ownedSession.agent || ownedSession.agent === 'antigravity')) {
            this._applyAutoTitle(ownedSession, dbTitle);
          }
          continue;
        }

        const parentConvId = typeof row.parent_conversation_id === 'string' ? row.parent_conversation_id.trim() : '';
        const nestingDepth = Number(row.nesting_depth ?? 0);
        const isSubagent = Boolean(parentConvId) || nestingDepth > 0;
        const resolvedParentId = parentConvId
          ? (geminiConvToSessionId.get(parentConvId) ?? `ses_agy_${parentConvId}`)
          : '';
        if (isSubagent) {
          const hasParent = Boolean(parentConvId) && (
            availableConvIds.has(parentConvId)
            || geminiConvToSessionId.has(parentConvId)
            || this.sessions.has(resolvedParentId)
          );
          if (!hasParent) {
            continue;
          }
        }

        let directory: string | null = null;
        try {
          const uris = row.workspace_uris ? JSON.parse(String(row.workspace_uris)) : null;
          if (Array.isArray(uris) && typeof uris[0] === 'string' && uris[0]) {
            directory = uris[0].replace(/^file:\/\//, '');
          }
        } catch { /* ignore */ }

        const lastMod = row.last_modified_time ? new Date(String(row.last_modified_time)).getTime() : Date.now();
        const title = row.title || row.preview || 'Antigravity Session';

        results.push({
          id: sessionId,
          ...(resolvedParentId ? { parentID: resolvedParentId } : {}),
          title,
          location: { directory: directory || (process.env.HOME || os.homedir()) },
          agent: 'antigravity',
          model: { id: this._getDefaultModelId('antigravity'), providerID: 'antigravity' },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: lastMod, updated: lastMod, idle: lastMod, viewed: lastMod },
          geminiConvId: convId,
          isHistoricalGemini: true, isHistoricalSession: true,
        });
      }
      return results;
    } catch (e) {
      console.warn('[acp-bridge] Error listing historical Gemini sessions:', e instanceof Error ? e.message : String(e));
      return [];
    }
  }

  _getTranscriptPath(convId: string): string | null {
    const cleanConvId = (convId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!cleanConvId) return null;
    return path.join(process.env.HOME || os.homedir(), '.gemini', 'antigravity-cli', 'brain', cleanConvId, '.system_generated', 'logs', 'transcript.jsonl');
  }

  loadTranscriptMessages(convId: string, sessionId: string): DynamicRecord[] {
    const cleanConvId = (convId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const transcriptPath = this._getTranscriptPath(cleanConvId);
    if (!transcriptPath || !fs.existsSync(transcriptPath)) return [];

    try {
      const raw = fs.readFileSync(transcriptPath, 'utf8');
      const lines = raw.split('\n');
      const messages: DynamicRecord[] = [];
      let currentAssistantMsg: DynamicRecord | null = null;
      const pendingTools: DynamicRecord[] = [];

      const extractUserPrompt = (text: unknown): string => {
        if (typeof text !== 'string' || !text) return '';
        const match = text.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/);
        if (match && typeof match[1] === 'string') return match[1].trim();
        let clean = text.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '');
        clean = clean.replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '');
        clean = clean.replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g, '');
        return clean.trim();
      };

      for (const line of lines) {
        if (!line.trim()) continue;
        let item: DynamicRecord;
        try { item = JSON.parse(line) as DynamicRecord; } catch { continue; }
        const ts = item.created_at ? new Date(String(item.created_at)).getTime() : Date.now();

        if (item.type === 'USER_INPUT') {
          currentAssistantMsg = null;
          pendingTools.length = 0;
          const promptText = extractUserPrompt(item.content);
          if (!promptText) continue;
          messages.push({
            id: `msg_user_${item.step_index}`,
            sessionID: sessionId,
            type: 'user',
            role: 'user',
            text: promptText,
            content: [{ type: 'text', text: promptText }],
            time: { created: ts }
          });
        } else if (item.source === 'MODEL') {
          if (!currentAssistantMsg) {
            currentAssistantMsg = {
              id: `msg_asst_${item.step_index}`,
              sessionID: sessionId,
              type: 'assistant',
              role: 'assistant',
              agent: 'antigravity',
              model: { id: this._getDefaultModelId('antigravity'), providerID: 'antigravity' },
              cost: 0,
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              content: [],
              time: { created: ts, completed: ts }
            };
            messages.push(currentAssistantMsg);
          }
          currentAssistantMsg.time.completed = ts;

          if (item.thinking) {
            currentAssistantMsg.content.push({
              type: 'reasoning',
              text: item.thinking,
              time: { created: ts, completed: ts }
            });
          }

          if (Array.isArray(item.tool_calls) && item.tool_calls.length > 0) {
            for (let i = 0; i < item.tool_calls.length; i++) {
              const tc = item.tool_calls[i] as DynamicRecord;
              const callID = `call_${item.step_index}_${i}`;
              const isSubagent = tc.name === 'invoke_subagent' || tc.name === 'subagent';
              const toolName = isSubagent ? 'subagent' : (tc.name || 'tool');
              const rawArgs = (tc.args && typeof tc.args === 'object' ? tc.args : {}) as DynamicRecord;
              const toolInput = isSubagent ? normalizeSubagentInput(rawArgs) : rawArgs;
              const toolPart: DynamicRecord = {
                type: 'tool',
                id: callID,
                callID,
                sessionID: sessionId,
                messageID: currentAssistantMsg.id,
                name: toolName,
                tool: toolName,
                args: toolInput,
                executed: true,
                time: { created: ts, ran: ts, completed: ts },
                state: {
                  status: 'completed',
                  input: toolInput,
                  output: '',
                  content: [{ type: 'text', text: '' }],
                  time: { start: ts, end: ts },
                }
              };
              currentAssistantMsg.content.push(toolPart);
              pendingTools.push(toolPart);
            }
          } else if (item.content && typeof item.content === 'string') {
            if (pendingTools.length > 0 && item.type === 'GENERIC') {
              const toolPart = pendingTools.shift();
              if (toolPart) {
                toolPart.state.output = item.content;
                toolPart.state.content = [{ type: 'text', text: item.content }];
                toolPart.time.completed = ts;
                toolPart.state.time = { start: toolPart.state.time?.start ?? toolPart.time.created ?? ts, end: ts };
                if (toolPart.name === 'subagent') {
                  const conversationId = extractSubagentConversationId({}, item.content);
                  if (conversationId) {
                    toolPart.state.metadata = {
                      ...(toolPart.state.metadata || {}),
                      sessionID: conversationId.startsWith('ses_agy_') ? conversationId : `ses_agy_${conversationId}`,
                    };
                  }
                }
              }
            } else if (!item.content.startsWith('Created At:') && !item.content.includes('Tool is running as a background task')) {
              currentAssistantMsg.content.push({ type: 'text', text: item.content });
            }
          }
        }
      }
      return messages;
    } catch (e) {
      console.warn(`[acp-bridge] Error loading transcript for ${cleanConvId}:`, e instanceof Error ? e.message : String(e));
      return [];
    }
  }

  loadHistoricalSession(sessionId: string): DynamicRecord | null {
    if (this._antigravityOverlay && (this._antigravityOverlay as any).history) return (this._antigravityOverlay as any).history.loadHistoricalSession(sessionId, this._overlayCtx());
    const rawConvId = sessionId.replace(/^ses_agy_/, '');
    const convId = rawConvId.replace(/[^a-zA-Z0-9_-]/g, '');
    if (!convId) return null;
    const db = this._getGeminiDb();
    if (!db) return null;

    try {
      const row = db.prepare(`
        SELECT conversation_id, title, preview, last_modified_time, workspace_uris
        FROM conversation_summaries
        WHERE conversation_id = ?
      `).get(convId) as {
        conversation_id?: string | null;
        title?: string | null;
        preview?: string | null;
        last_modified_time?: string | number | null;
        workspace_uris?: string | null;
      } | undefined;

      if (!row) return null;

      let directory: string | null = null;
      try {
        const uris = row.workspace_uris ? JSON.parse(String(row.workspace_uris)) : null;
        if (Array.isArray(uris) && typeof uris[0] === 'string' && uris[0]) {
          directory = uris[0].replace(/^file:\/\//, '');
        }
      } catch { /* ignore */ }

      const lastMod = row.last_modified_time ? new Date(String(row.last_modified_time)).getTime() : Date.now();
      const title = row.title || row.preview || 'Antigravity Session';
      const messages = this.loadTranscriptMessages(convId, sessionId);
      const resolvedDir = directory || (process.env.HOME || os.homedir());

      const session: DynamicRecord = {
        id: sessionId,
        title,
        directory: resolvedDir,
        location: { directory: resolvedDir },
        agent: 'antigravity',
        model: { id: this._getDefaultModelId('antigravity'), providerID: 'antigravity' },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        time: { created: lastMod, updated: lastMod, idle: lastMod, viewed: lastMod },
        geminiConvId: convId,
        isHistoricalGemini: true, isHistoricalSession: true,
        messages,
      };

      this._sanitizeSession(session);
      this.sessions.set(sessionId, session);
      return session;
    } catch (e) {
      console.warn(`[acp-bridge] Error loading historical session ${sessionId}:`, e instanceof Error ? e.message : String(e));
      return null;
    }
  }

  isHistoricalGeminiId(sessionId: unknown): boolean {
    if (this._antigravityOverlay && (this._antigravityOverlay as any).history) return (this._antigravityOverlay as any).history.ownsSessionId(sessionId as string);
    if (typeof sessionId !== 'string') return false;
    const convId = sessionId.replace(/^ses_agy_/, '');
    const db = this._getGeminiDb();
    if (!db) return false;
    try {
      const row = db.prepare('SELECT 1 FROM conversation_summaries WHERE conversation_id = ?').get(convId);
      return Boolean(row);
    } catch {
      return false;
    }
  }

  _sanitizeSession(session: DynamicRecord | null): DynamicRecord | null {
    return sanitizeSession(session, (agentId) => this._getDefaultModelId(agentId), 'antigravity');
  }

  loadFromDisk(): void {
    loadSessionsFromDisk(this.storageFile, this.sessions, (agentId) => this._getDefaultModelId(agentId), 'antigravity');
  }

  _serializeSessionsPayload(): string {
    return serializeSessionsPayload(this.sessions);
  }

  _makeBackupPath(): string {
    return makeBackupPath(this.storageFile);
  }

  saveToDisk(): void {
    this._saveDirty = true;
    registerDirtyBridge(this);
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      void this._flushToDiskAsync();
    }, this._saveDebounceMs);
    if (typeof this._saveTimer.unref === 'function') {
      this._saveTimer.unref();
    }
  }

  async flushToDisk(): Promise<void> {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    if (this._saveInFlight) {
      await this._saveInFlight;
    }
    if (this._saveDirty) {
      await this._flushToDiskAsync();
    }
  }

  async _flushToDiskAsync(): Promise<void> {
    if (this._saveInFlight) {
      await this._saveInFlight;
      if (!this._saveDirty) return;
    }
    const run = async () => {
      while (this._saveDirty) {
        this._saveDirty = false;
        const payload = this._serializeSessionsPayload();
        const tmpFile = `${this.storageFile}.${process.pid}.${++this._saveSeq}.tmp`;
        try {
          await fs.promises.mkdir(this.dataDir, { recursive: true });
          if (!this._checkedLegacyBackup) {
            this._checkedLegacyBackup = true;
            try {
              const st = await fs.promises.stat(this.storageFile);
              const nextBytes = Buffer.byteLength(payload, 'utf8');
              if (st.size >= BACKUP_SIZE_THRESHOLD_BYTES && nextBytes < st.size / 2) {
                const bakPath = this._makeBackupPath();
                await fs.promises.copyFile(this.storageFile, bakPath);
                console.info(
                  `[acp-bridge] Backed up legacy sessions file (${(st.size / (1024 * 1024)).toFixed(1)} MB) to ${bakPath} before compacting to ${(nextBytes / (1024 * 1024)).toFixed(1)} MB`,
                );
              }
            } catch {
              // Storage file may not exist yet
            }
          }
          await fs.promises.writeFile(tmpFile, payload, 'utf8');
          await fs.promises.rename(tmpFile, this.storageFile);
        } catch (err) {
          console.warn('[acp-bridge] Failed to save sessions to disk:', err instanceof Error ? err.message : String(err));
          try {
            await fs.promises.unlink(tmpFile);
          } catch {
            // Ignore cleanup failure
          }
        }
      }
      unregisterDirtyBridge(this);
    };
    this._saveInFlight = run();
    try {
      await this._saveInFlight;
    } finally {
      this._saveInFlight = null;
    }
  }

  flushToDiskSync(): void {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    if (!this._saveDirty) {
      unregisterDirtyBridge(this);
      return;
    }
    this._saveDirty = false;
    unregisterDirtyBridge(this);
    const tmpFile = `${this.storageFile}.${process.pid}.${++this._saveSeq}.tmp`;
    try {
      if (!fs.existsSync(this.dataDir)) {
        fs.mkdirSync(this.dataDir, { recursive: true });
      }
      const payload = this._serializeSessionsPayload();
      if (!this._checkedLegacyBackup && fs.existsSync(this.storageFile)) {
        this._checkedLegacyBackup = true;
        try {
          const st = fs.statSync(this.storageFile);
          const nextBytes = Buffer.byteLength(payload, 'utf8');
          if (st.size >= BACKUP_SIZE_THRESHOLD_BYTES && nextBytes < st.size / 2) {
            const bakPath = this._makeBackupPath();
            fs.copyFileSync(this.storageFile, bakPath);
            console.info(
              `[acp-bridge] Backed up legacy sessions file (${(st.size / (1024 * 1024)).toFixed(1)} MB) to ${bakPath} before compacting to ${(nextBytes / (1024 * 1024)).toFixed(1)} MB`,
            );
          }
        } catch {
          // Ignore stat/backup errors
        }
      }
      fs.writeFileSync(tmpFile, payload, 'utf8');
      fs.renameSync(tmpFile, this.storageFile);
    } catch (err) {
      console.warn('[acp-bridge] Failed to save sessions to disk:', err instanceof Error ? err.message : String(err));
      try {
        if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
      } catch {
        // Ignore cleanup failure
      }
    }
  }

  isAcpSession(sessionId: unknown): boolean {
    return typeof sessionId === 'string' && (
      sessionId.startsWith('ses_agy_') ||
      sessionId.startsWith('ses_acp_') ||
      this.sessions.has(sessionId) ||
      this.isHistoricalGeminiId(sessionId)
    );
  }

  listSessions(directory: string | null = null): DynamicRecord[] {
    const historical = this.getGeminiHistorySessions();
    const activeList = Array.from(this.sessions.values());
    const all = [...activeList, ...historical];
    if (directory) {
      return all.filter((s) => !s.location?.directory || s.location.directory === directory);
    }
    return all;
  }

  async listSessionsWithRemote(directory: string | null = null, agentId?: string): Promise<DynamicRecord[]> {
    const local = this.listSessions(directory);
    const agents: Array<{ id?: string }> = [];
    if (agentId) {
      agents.push({ id: agentId });
    } else if (typeof this.runtime?.getAvailableAgents === 'function') {
      agents.push(...(this.runtime.getAvailableAgents() as Array<{ id?: string }>));
    } else if (typeof this.runtime?.getRegisteredAgents === 'function') {
      agents.push(...(this.runtime.getRegisteredAgents() as Array<{ id?: string }>));
    }
    if (!agents.length || typeof this.runtime?.listRemoteSessions !== 'function') return local;

    const seen = new Set<string>();
    for (const entry of local) {
      if (typeof entry.id === 'string') seen.add(entry.id);
      const external = entry.geminiConvId ?? entry.acpSessionId;
      if (typeof external === 'string' && external) seen.add(external);
    }
    const merged = [...local];
    for (const agent of agents) {
      if (!agent.id) continue;
      let remote: { supported?: boolean; sessions?: unknown[] } | null = null;
      try {
        remote = await this.runtime.listRemoteSessions(agent.id, directory ? { cwd: directory } : {}) as unknown as { supported?: boolean; sessions?: unknown[] };
      } catch {
        continue;
      }
      if (!remote || remote.supported !== true || !Array.isArray(remote.sessions)) continue;
      for (const item of remote.sessions) {
        const rawId = (item as DynamicRecord)?.sessionId ?? (item as DynamicRecord)?.id;
        if (typeof rawId !== 'string' || !rawId) continue;
        const external = rawId.replace(/^ses_agy_/, '').replace(/^ses_acp_[^_]+_/, '').replace(/^ses_acp_/, '');
        if (seen.has(rawId) || seen.has(external) || merged.some((s) => s.id === rawId || (typeof s.geminiConvId === 'string' && s.geminiConvId === external) || (typeof s.acpSessionId === 'string' && s.acpSessionId === rawId))) continue;
        const cfg = this.getAgentConfig(agent.id);
        const id = cfg?.sessionPrefix ? `${cfg.sessionPrefix}${external}` : `ses_acp_${agent.id}_${external}`;
        if (seen.has(id)) continue;
        seen.add(rawId); seen.add(external); seen.add(id);
        const stub: DynamicRecord = {
          id,
          title: typeof (item as DynamicRecord)?.title === 'string' ? (item as DynamicRecord).title as string : 'Remote ACP Session',
          ...(directory ? { location: { directory } } : {}),
          agent: agent.id,
          model: { id: '', providerID: agent.id },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          time: { created: Date.now(), updated: Date.now(), idle: Date.now(), viewed: Date.now() },
          acpSessionId: rawId,
        };
        this.sessions.set(id, stub);
        merged.push(stub);
      }
    }
    return merged;
  }

  getSession(sessionId: string): DynamicRecord | null {
    let session: DynamicRecord | null | undefined = this.sessions.get(sessionId);
    let loadedFresh = false;
    if (!session && typeof sessionId === 'string' && (sessionId.startsWith('ses_agy_') || sessionId.startsWith('ses_acp_') || this.isHistoricalGeminiId(sessionId))) {
      session = this.loadHistoricalSession(sessionId);
      loadedFresh = Boolean(session);
    }
    if (session && !loadedFresh) {
      this._syncSessionTitleFromGeminiDb(session);
    }
    const transcriptConvId = session && typeof session.geminiConvId === 'string' && session.geminiConvId
      ? session.geminiConvId
      : (session && typeof session.acpSessionId === 'string' && session.acpSessionId ? session.acpSessionId : '');
    if (
      session
      && transcriptConvId
      && (!Array.isArray(session.messages) || session.messages.length === 0)
      && !this.activeTurns.has(sessionId)
    ) {
      const loaded = this.loadTranscriptMessages(transcriptConvId, sessionId);
      if (loaded.length > 0) {
        session.messages = loaded;
        const tPath = this._getTranscriptPath(transcriptConvId);
        if (tPath) {
          try {
            const st = fs.statSync(tPath);
            this._transcriptStats.set(sessionId, { mtimeMs: st.mtimeMs, size: st.size });
          } catch { /* ignore */ }
        }
      }
    }
    if (session && typeof sessionId === 'string' && sessionId.startsWith('ses_agy_') && this._isChildSubagentRunning(session)) {
      const parentId = typeof session.parentID === 'string' ? session.parentID : '';
      const dir = session.location?.directory || session.directory || 'global';
      this._startSubagentTail(sessionId, parentId, dir);
    }
    return session ? this._sanitizeSession(session) : null;
  }

  _refreshTranscriptIfChanged(sessionId: string, session: DynamicRecord): void {
    if (!session || this.activeTurns.has(sessionId) || !session.isHistoricalGemini) return;
    const transcriptConvId = typeof session.geminiConvId === 'string' && session.geminiConvId
      ? session.geminiConvId
      : (typeof session.acpSessionId === 'string' && session.acpSessionId ? session.acpSessionId : '');
    if (!transcriptConvId) return;
    const transcriptPath = this._getTranscriptPath(transcriptConvId);
    if (!transcriptPath) return;
    let st: fs.Stats;
    try {
      st = fs.statSync(transcriptPath);
    } catch {
      return;
    }
    const prev = this._transcriptStats.get(sessionId);
    if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size && Array.isArray(session.messages) && session.messages.length > 0) {
      return;
    }
    const tail = this._subagentTails.get(sessionId);
    if (tail) {
      this._syncSubagentTranscript(tail);
      return;
    }
    const loaded = this.loadTranscriptMessages(transcriptConvId, sessionId);
    if (loaded.length > 0) {
      session.messages = loaded;
    }
    this._transcriptStats.set(sessionId, { mtimeMs: st.mtimeMs, size: st.size });
  }

  getMessages(sessionId: string, query: unknown = {}): { data: DynamicRecord[]; cursor: DynamicRecord } {
    const session = this.getSession(sessionId);
    if (!session) return { data: [], cursor: {} };
    this._refreshTranscriptIfChanged(sessionId, session);
    if (!session.isHistoricalGemini && Array.isArray(session.messages)) {
      let updated = false;
      for (const msg of session.messages) {
        const parts = Array.isArray(msg?.content) ? msg.content : (Array.isArray(msg?.parts) ? msg.parts : null);
        if (!parts) continue;
        for (const part of parts) {
          if (!part || typeof part !== 'object') continue;
          const isSubagent = part.type === 'tool' && (part.tool === 'subagent' || part.name === 'subagent');
          if (!isSubagent) continue;
          if (typeof part.state?.metadata?.sessionID === 'string' && part.state.metadata.sessionID) continue;
          const outputText = typeof part.state?.output === 'string'
            ? part.state.output
            : (Array.isArray(part.state?.content)
              ? part.state.content.map((c: DynamicRecord) => (typeof c?.text === 'string' ? c.text : '')).join('\n')
              : '');
          let conversationId = extractSubagentConversationId({}, outputText);
          if (!conversationId && (session.geminiConvId || session.acpSessionId)) {
            conversationId = this._findUnlinkedSubagentConversationId(session, part);
          }
          if (conversationId) {
            const childSessionId = conversationId.startsWith('ses_agy_') ? conversationId : `ses_agy_${conversationId}`;
            part.state = part.state || {};
            part.state.metadata = {
              ...(part.state.metadata || {}),
              sessionID: childSessionId,
            };
            updated = true;
          }
        }
      }
      if (updated) {
        this.saveToDisk();
      }
    }
    this._sanitizeSession(session);
    const queryObj = query && typeof query === 'object' ? (query as DynamicRecord) : {};
    let msgs: DynamicRecord[] = Array.isArray(session.messages) ? session.messages.slice() : [];
    const order = queryObj.order || 'desc';
    if (order === 'desc') {
      msgs.reverse();
    }
    const limit = queryObj.limit !== undefined && queryObj.limit !== null ? parseInt(String(queryObj.limit), 10) : null;
    if (limit && limit > 0 && msgs.length > limit) {
      msgs = msgs.slice(0, limit);
    }
    return { data: msgs, cursor: {} };
  }

  getMessage(sessionId: string, messageId: string): DynamicRecord | null {
    const session = this.getSession(sessionId);
    if (!session || !Array.isArray(session.messages)) return null;
    this._sanitizeSession(session);
    return session.messages.find((m: DynamicRecord) => m.id === messageId) || null;
  }

  createSession({
    id = null,
    title,
    directory = process.cwd(),
    agent,
    model = null,
  }: {
    id?: unknown;
    title?: unknown;
    directory?: string | undefined;
    agent?: string | undefined;
    model?: unknown;
  } = {}): DynamicRecord {
    const cfg = this.getAgentConfig(agent) || this.getAgentConfig('antigravity') || this._allAgentConfigs()[0] || null;
    const agentId = cfg?.id || (typeof agent === 'string' && agent ? agent : 'antigravity');
    const providerID = cfg?.providerId || agentId;
    const defaultModel = agentId ? this._getDefaultModelId(agentId) : '';
    const prefix = cfg?.sessionPrefix || `ses_acp_${agentId}_`;
    const folderLabel = cfg?.folderName || cfg?.name || 'ACP';
    const explicitId = typeof id === 'string' && id ? id : null;
    const sessionId = explicitId || `${prefix}${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    const explicitTitle = typeof title === 'string' && title ? title : null;
    const now = Date.now();
    const rawModel = typeof model === 'object' && model !== null
      ? String((model as DynamicRecord).id || '')
      : typeof model === 'string'
        ? model
        : '';
    const resolvedModel = rawModel || defaultModel;
    const session: DynamicRecord = {
      id: sessionId,
      title: explicitTitle || `New ${folderLabel} Session`,
      directory,
      location: { directory },
      agent: agentId,
      model: { id: resolvedModel, providerID },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: now, updated: now, idle: now, viewed: now },
      messages: [],
    };
    this.sessions.set(sessionId, session);
    this.saveToDisk();

    this.emitEvent({
      type: 'session.created',
      data: {
        ...session,
        sessionID: session.id,
        location: { directory },
      },
      properties: { info: session, session },
    }, directory);

    return session;
  }

  deleteSession(sessionId: string): boolean {
    if (typeof sessionId === 'string') {
      const convId = sessionId.replace(/^ses_agy_/, '');
      this.deletedHistoricalIds.add(sessionId);
      this.deletedHistoricalIds.add(convId);
      this.saveDeletedHistorical();
    }
    if (this.sessions.has(sessionId)) {
      const session = this.sessions.get(sessionId);
      const directory = session?.location?.directory || 'global';
      this.abortTurn(sessionId);
      this._stopSubagentTail(sessionId, { finalDrain: false });
      this._stopChildTailsForParent(sessionId, 'failed');
      if (session?.acpSessionId) {
        this.runtime.closeSession(session.acpSessionId);
      }
      this.sessions.delete(sessionId);
      this.saveToDisk();
      this.emitEvent({
        type: 'session.deleted',
        data: { sessionID: sessionId },
        properties: { sessionID: sessionId },
      }, directory);
      return true;
    }
    if (typeof sessionId === 'string' && this.isHistoricalGeminiId(sessionId)) {
      this.emitEvent({
        type: 'session.deleted',
        data: { sessionID: sessionId },
        properties: { sessionID: sessionId },
      }, 'global');
      return true;
    }
    return false;
  }

  _syncAcpSessionState(session: DynamicRecord | null, acpSession: DynamicRecord | null, directory = 'global'): void {
    if (!session || !acpSession) return;
    if (Array.isArray(acpSession.messages) && acpSession.messages.length > 0 && (!Array.isArray(session.messages) || session.messages.length === 0)) {
      session.messages = acpSession.messages;
    }
    let changed = false;
    if (Array.isArray(acpSession.configOptions)) {
      session.configOptions = acpSession.configOptions;
      changed = true;
    }
    if (Array.isArray(acpSession.availableModels)) {
      session.availableModels = acpSession.availableModels;
    }
    if ((Array.isArray(acpSession.availableModels) && acpSession.availableModels.length > 0) || (Array.isArray(acpSession.configOptions) && acpSession.configOptions.length > 0)) {
      if (typeof this.runtime?.updateAgentModels === 'function') {
        this.runtime.updateAgentModels(
          session.agent || 'antigravity',
          Array.isArray(acpSession.availableModels) ? acpSession.availableModels : [],
          typeof acpSession.currentModelId === 'string' ? acpSession.currentModelId : undefined,
          Array.isArray(acpSession.configOptions) ? acpSession.configOptions : undefined,
        );
      }
    }
    if (Array.isArray(acpSession.availableModes)) {
      session.availableModes = acpSession.availableModes;
    }
    if (typeof acpSession.currentModeId === 'string' && acpSession.currentModeId) {
      session.currentModeId = acpSession.currentModeId;
    }
    if (typeof acpSession.currentModelId === 'string' && acpSession.currentModelId) {
      session.currentModelId = acpSession.currentModelId;
    }
    if (Array.isArray(acpSession.availableCommands) && acpSession.availableCommands.length > 0) {
      session.availableCommands = acpSession.availableCommands;
      this.emitEvent({
        type: 'openchamber:acp-commands',
        properties: { sessionID: session.id, availableCommands: acpSession.availableCommands },
      }, directory);
    }
    if (typeof acpSession.agentTitle === 'string' && acpSession.agentTitle.trim()) {
      this._applyAutoTitle(session, acpSession.agentTitle, directory);
    }
    if (changed) {
      this.saveToDisk();
      this.emitEvent({
        type: 'openchamber:acp-config-options',
        properties: {
          sessionID: session.id,
          configOptions: session.configOptions || [],
          currentModeId: session.currentModeId ?? null,
          currentModelId: session.currentModelId ?? null,
          availableModels: session.availableModels || [],
          availableModes: session.availableModes || [],
        },
      }, directory);
    }
  }

  _applyAcpChunk(session: DynamicRecord | null, chunk: DynamicRecord | null, directory = 'global'): boolean {
    if (!session || !chunk) return false;
    if (chunk.type === 'plan') {
      const entries = Array.isArray(chunk.entries) ? chunk.entries : [];
      session.acpPlan = entries;
      this.saveToDisk();
      this.emitEvent({
        type: 'openchamber:acp-plan',
        properties: { sessionID: session.id, entries },
      }, directory);
      return true;
    }
    if (chunk.type === 'mode') {
      const modeId = typeof chunk.modeId === 'string' ? chunk.modeId : '';
      session.currentModeId = modeId;
      this.saveToDisk();
      this.emitEvent({
        type: 'openchamber:acp-mode',
        properties: { sessionID: session.id, modeId },
      }, directory);
      return true;
    }
    if (chunk.type === 'config_options') {
      const configOptions = Array.isArray(chunk.configOptions) ? (chunk.configOptions as DynamicRecord[]) : [];
      session.configOptions = configOptions;
      const modeOpt = configOptions.find((o) => o?.id === 'mode');
      if (typeof modeOpt?.currentValue === 'string' && modeOpt.currentValue) {
        session.currentModeId = modeOpt.currentValue;
      }
      const modelOpt = configOptions.find((o) => o?.id === 'model');
      if (typeof modelOpt?.currentValue === 'string' && modelOpt.currentValue) {
        session.currentModelId = modelOpt.currentValue;
      }
      this.saveToDisk();
      this.emitEvent({
        type: 'openchamber:acp-config-options',
        properties: {
          sessionID: session.id,
          configOptions,
          currentModeId: session.currentModeId ?? null,
          currentModelId: session.currentModelId ?? null,
          availableModels: session.availableModels || [],
          availableModes: session.availableModes || [],
        },
      }, directory);
      return true;
    }
    if (chunk.type === 'commands') {
      const availableCommands = Array.isArray(chunk.availableCommands) ? chunk.availableCommands : [];
      session.availableCommands = availableCommands;
      this.saveToDisk();
      this.emitEvent({
        type: 'openchamber:acp-commands',
        properties: { sessionID: session.id, availableCommands },
      }, directory);
      return true;
    }
    if (chunk.type === 'title') {
      if (typeof chunk.title === 'string' && chunk.title.trim()) {
        this._applyAutoTitle(session, chunk.title, directory);
      }
      return true;
    }
    return false;
  }

  async _applyRuntimeModelAndVariant(
    acpSessionId: string,
    baseModelId: string,
    variant: string | null,
    session: DynamicRecord | null = null,
    directory = 'global',
  ): Promise<void> {
    if (!acpSessionId) return;
    let modelApplied = false;
    if (typeof this.runtime.setConfigOption === 'function') {
      try {
        const res = await this.runtime.setConfigOption(acpSessionId, 'model', baseModelId) as DynamicRecord | undefined;
        modelApplied = true;
        if (session && Array.isArray(res?.configOptions)) {
          this._applyAcpChunk(session, { type: 'config_options', configOptions: res.configOptions }, directory);
        }
      } catch {
        // Fall back to setModel below
      }
    }
    if (!modelApplied && typeof this.runtime.setModel === 'function') {
      try {
        await this.runtime.setModel(acpSessionId, baseModelId);
        if (session) session.currentModelId = baseModelId;
      } catch (err) {
        console.warn(`[acp-bridge] Failed to apply model "${baseModelId}" for ${acpSessionId}:`, err instanceof Error ? err.message : err);
      }
    }

    if (variant) {
      let thoughtApplied = false;
      if (typeof this.runtime.setConfigOption === 'function') {
        try {
          const res = await this.runtime.setConfigOption(acpSessionId, 'thought_level', variant) as DynamicRecord | undefined;
          thoughtApplied = true;
          if (session && Array.isArray(res?.configOptions)) {
            this._applyAcpChunk(session, { type: 'config_options', configOptions: res.configOptions }, directory);
          }
        } catch {
          // Agent may only accept `${baseModelId}-${variant}` via setModel
        }
      }
      if (!thoughtApplied && typeof this.runtime.setModel === 'function') {
        try {
          await this.runtime.setModel(acpSessionId, `${baseModelId}-${variant}`);
          if (session) session.currentModelId = `${baseModelId}-${variant}`;
        } catch (err) {
          console.warn(`[acp-bridge] Failed to apply variant "${variant}" for ${acpSessionId}:`, err instanceof Error ? err.message : err);
        }
      }
    }
  }

  switchModel(sessionId: string, model: unknown): boolean {
    const session = this.sessions.get(sessionId) || this.getSession(sessionId);
    if (!session) return false;
    const cfg = this.getAgentConfig(session.agent);
    const defaultModel = this._getDefaultModelId(session.agent || 'antigravity');
    const modelObj = typeof model === 'object' && model !== null ? (model as DynamicRecord) : null;
    const modelId = typeof model === 'string' ? model : (typeof modelObj?.id === 'string' && modelObj.id ? modelObj.id : defaultModel);
    const resolvedModel = modelId;
    const providerID = (typeof modelObj?.providerID === 'string' && modelObj.providerID)
      || session.model?.providerID
      || cfg?.providerId
      || session.agent
      || 'antigravity';
    const rawVariant = typeof modelObj?.variant === 'string' ? modelObj.variant : null;
    const variant = normalizeAcpVariant(rawVariant);
    session.model = { id: resolvedModel, providerID, ...(variant ? { variant } : {}) };
    session.time = session.time || {};
    session.time.updated = Date.now();
    this.saveToDisk();

    const directory = session.location?.directory || 'global';
    const isAlive = session.acpSessionId && (
      typeof this.runtime.isSessionAlive === 'function'
        ? this.runtime.isSessionAlive(session.acpSessionId)
        : Boolean(this.runtime.getSession?.(session.acpSessionId))
    );
    if (isAlive) {
      void this._applyRuntimeModelAndVariant(session.acpSessionId, resolvedModel, variant, session, directory);
    }

    this.emitEvent({
      type: 'session.model.selected',
      data: { sessionID: sessionId, model: session.model },
      properties: { sessionID: sessionId, model: session.model },
    }, directory);
    return true;
  }

  switchAgent(sessionId: string, agent: unknown): boolean {
    const session = this.sessions.get(sessionId) || this.getSession(sessionId);
    if (!session) return false;
    const nextAgent = (typeof agent === 'string' && agent ? agent : null) || session.agent || 'antigravity';
    session.agent = nextAgent;
    const cfg = this.getAgentConfig(nextAgent);
    const matchesProvider = !session.model?.providerID
      || session.model.providerID === cfg?.providerId
      || session.model.providerID === cfg?.id
      || session.model.providerID === nextAgent;
    if (cfg && session.model && !matchesProvider) {
      session.model = {
        id: cfg.defaultModel || session.model.id,
        providerID: cfg.providerId || nextAgent,
      };
    }
    session.time = session.time || {};
    session.time.updated = Date.now();
    this.saveToDisk();
    return true;
  }

  addSyntheticContext(
    sessionId: string,
    payload: DynamicRecord = {},
  ): { ok: true; id: string; sessionID: string } | null {
    const session = this.sessions.get(sessionId) || this.getSession(sessionId);
    if (!session) return null;
    const text = typeof payload?.text === 'string' ? payload.text : '';
    if (!text.trim()) return null;

    const requestedId = typeof payload?.id === 'string' && payload.id.trim() ? payload.id.trim() : '';
    if (requestedId) {
      const alreadyAdmitted =
        (Array.isArray(session.messages) && session.messages.some((m: DynamicRecord) => m?.id === requestedId)) ||
        (Array.isArray(session.pendingSyntheticContext) && session.pendingSyntheticContext.some((e: DynamicRecord) => e?.id === requestedId));
      if (alreadyAdmitted) {
        return { ok: true, id: requestedId, sessionID: sessionId };
      }
    }

    const now = Date.now();
    const entryId = requestedId || `syn_${now.toString(36)}_${Math.random().toString(36).slice(2, 6)}`;

    if (payload?.resume) {
      if (session.isHistoricalGemini) {
        session.isHistoricalGemini = false;
      }
      const directory = typeof session?.location?.directory === 'string' && session.location.directory
        ? session.location.directory
        : process.cwd();
      const syntheticMsg: DynamicRecord = {
        id: entryId,
        sessionID: sessionId,
        type: 'synthetic',
        role: 'synthetic',
        time: { created: now },
        text,
        ...(payload.description ? { description: payload.description } : {}),
        ...(payload.metadata ? { metadata: payload.metadata } : {}),
      };
      if (!Array.isArray(session.messages)) {
        session.messages = [];
      }
      session.messages.push(syntheticMsg);
      session.time = session.time || {};
      session.time.updated = now;
      this.saveToDisk();

      this.emitEvent({
        id: entryId,
        type: 'session.synthetic',
        data: {
          sessionID: sessionId,
          text,
          ...(payload.description ? { description: payload.description } : {}),
          ...(payload.metadata ? { metadata: payload.metadata } : {}),
        },
        created: now,
      }, directory);

      const promptData: DynamicRecord = { text, directory };
      if (this.activeTurns.has(sessionId)) {
        const queue = this.pendingTurns.get(sessionId) ?? [];
        queue.push({ promptData, userMsg: null, directory });
        this.pendingTurns.set(sessionId, queue);
      } else {
        this._deliverAndExecuteTurn(sessionId, session, null, promptData, directory);
      }

      return { ok: true, id: entryId, sessionID: sessionId };
    }

    const entry = {
      id: entryId,
      text,
      ...(payload.description ? { description: payload.description } : {}),
      ...(payload.metadata ? { metadata: payload.metadata } : {}),
      created: now,
    };
    if (!Array.isArray(session.pendingSyntheticContext)) {
      session.pendingSyntheticContext = [];
    }
    session.pendingSyntheticContext.push(entry);
    session.time = session.time || {};
    session.time.updated = now;
    this.saveToDisk();
    return { ok: true, id: entry.id, sessionID: sessionId };
  }

  getPendingInbox(sessionId: string): DynamicRecord[] {
    const queued = this.pendingTurns.get(sessionId);
    if (!queued || queued.length === 0) return [];
    return queued
      .filter((entry) => Boolean(entry.userMsg))
      .map((entry) => {
        const msg = entry.userMsg as DynamicRecord;
        const text = String(msg.text || entry.promptData?.text || entry.promptData?.prompt || '');
        return {
          id: msg.id,
          sessionID: sessionId,
          time: msg.time || { created: Date.now() },
          type: 'user',
          payload: { text },
          delivery: 'queue',
        };
      });
  }

  updateSession(sessionId: string, updates: DynamicRecord = {}): boolean {
    const session = this.sessions.get(sessionId) || this.getSession(sessionId);
    if (!session) return false;
    let titleChanged = false;
    if (updates.title !== undefined) {
      const nextTitle = typeof updates.title === 'string' ? updates.title.trim() : updates.title;
      if (nextTitle !== session.title) {
        session.title = nextTitle;
        titleChanged = true;
      }
      if (typeof nextTitle === 'string' && nextTitle.length > 0) {
        session.customTitle = true;
      }
    }
    if (updates.metadata !== undefined) session.metadata = updates.metadata;
    if (updates.permissions !== undefined) session.permissions = updates.permissions;
    if (updates.archived !== undefined) session.archived = updates.archived;
    session.time = session.time || {};
    if (updates.time && typeof updates.time === 'object') {
      const timeUpdates = updates.time as DynamicRecord;
      if (typeof timeUpdates.viewed === 'number' && Number.isFinite(timeUpdates.viewed)) {
        session.time.viewed = timeUpdates.viewed;
      }
    }
    session.time.updated = Date.now();
    this.saveToDisk();
    if (titleChanged) {
      const directory = session.location?.directory || 'global';
      this.emitEvent({
        type: 'session.renamed',
        data: { sessionID: sessionId, title: session.title },
        properties: { sessionID: sessionId, title: session.title },
      }, directory);
    }
    return true;
  }

  abortTurn(sessionId: string): boolean {
    return runnerAbortTurn(this._turnHost, sessionId);
  }

  startTurn(sessionId: string, promptData: DynamicRecord): Promise<DynamicRecord | null> {
    return runnerStartTurn(this._turnHost, sessionId, promptData);
  }

  _canSteerMidTurn(session: DynamicRecord, activeCtrl: TurnAbortController): boolean {
    return runnerCanSteerMidTurn(this._turnHost, session, activeCtrl);
  }

  _supersedeActiveTurn(
    sessionId: string,
    prevCtrl: TurnAbortController,
    directory: string,
    now = Date.now(),
  ): void {
    runnerSupersedeActiveTurn(this._turnHost, sessionId, prevCtrl, directory, now);
  }

  _deliverAndExecuteTurn(
    sessionId: string,
    session: DynamicRecord,
    userMsg: DynamicRecord | null,
    promptData: DynamicRecord,
    directory: string,
  ): void {
    runnerDeliverAndExecuteTurn(this._turnHost, sessionId, session, userMsg, promptData, directory);
  }

  executeTurn(
    sessionId: string,
    session: DynamicRecord,
    assistantMsg: DynamicRecord,
    text: string,
    abortCtrl: TurnAbortController,
    directory: string,
    files: unknown[] = [],
  ): Promise<void> {
    return runnerExecuteTurn(this._turnHost, sessionId, session, assistantMsg, text, abortCtrl, directory, files);
  }

  _isChildSubagentRunning(session: DynamicRecord | null): boolean {
    if (this._antigravityOverlay && (this._antigravityOverlay as any).subagents?.isChildRunning) return (this._antigravityOverlay as any).subagents.isChildRunning(session, this._overlayCtx());
    if (!session) return false;
    if (session.status === 'running') return true;
    const parentId = typeof session.parentID === 'string' ? session.parentID : '';
    if (parentId && this.activeTurns.has(parentId)) return true;
    return false;
  }

  _attachSubagentWatcher(tail: SubagentTailState): void {
    if (tail.watcher || !fs.existsSync(tail.transcriptPath)) return;
    try {
      const watcher = fs.watch(tail.transcriptPath, () => {
        if (tail.debounceTimer) return;
        tail.debounceTimer = setTimeout(() => {
          tail.debounceTimer = null;
          if (this._subagentTails.get(tail.childSessionId) === tail) {
            this._syncSubagentTranscript(tail);
          }
        }, 50);
        if (typeof tail.debounceTimer.unref === 'function') tail.debounceTimer.unref();
      });
      watcher.on('error', () => {
        try { watcher.close(); } catch { /* ignore */ }
        if (tail.watcher === watcher) tail.watcher = null;
      });
      if (typeof watcher.unref === 'function') watcher.unref();
      tail.watcher = watcher;
    } catch { /* ignore; interval fallback remains active */ }
  }

  _startSubagentTail(childSessionId: string, parentSessionId: string, directory = 'global'): void {
    if (this._antigravityOverlay && (this._antigravityOverlay as any).subagents?.startLiveTail) { (this._antigravityOverlay as any).subagents.startLiveTail(childSessionId, parentSessionId, directory, this._overlayCtx()); return; }
    if (!childSessionId.startsWith('ses_agy_')) return;
    if (this._subagentTails.has(childSessionId)) return;
    const session = this.sessions.get(childSessionId);
    const convId = (session && typeof session.geminiConvId === 'string' && session.geminiConvId)
      ? session.geminiConvId
      : childSessionId.slice('ses_agy_'.length);
    const transcriptPath = this._getTranscriptPath(convId);
    if (!transcriptPath) return;

    const tail: SubagentTailState = {
      childSessionId,
      parentSessionId,
      convId,
      transcriptPath,
      directory: directory || session?.location?.directory || 'global',
      watcher: null,
      timer: null,
      debounceTimer: null,
      startedEmitted: false,
      activeAssistantMsgId: null,
      emittedMsgIds: new Set(),
      emittedParts: new Map(),
    };

    if (session && Array.isArray(session.messages) && session.messages.length > 0) {
      for (const msg of session.messages) {
        if (msg?.id) tail.emittedMsgIds.add(String(msg.id));
      }
    }

    this._subagentTails.set(childSessionId, tail);
    this._syncSubagentTranscript(tail);
    this._attachSubagentWatcher(tail);

    const timer = setInterval(() => {
      if (this._subagentTails.get(childSessionId) !== tail) return;
      if (tail.parentSessionId && !this.activeTurns.has(tail.parentSessionId) && this.sessions.get(childSessionId)?.status !== 'running') {
        this._stopSubagentTail(childSessionId, { finalDrain: true, outcome: 'succeeded' });
        return;
      }
      this._attachSubagentWatcher(tail);
      this._syncSubagentTranscript(tail);
    }, 500);
    if (typeof timer.unref === 'function') timer.unref();
    tail.timer = timer;
  }

  _syncSubagentTranscript(tail: SubagentTailState): void {
    const session = this.sessions.get(tail.childSessionId);
    if (!session) return;
    let st: fs.Stats;
    try {
      st = fs.statSync(tail.transcriptPath);
    } catch {
      return;
    }
    const prev = this._transcriptStats.get(tail.childSessionId);
    if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size) {
      return;
    }
    this._transcriptStats.set(tail.childSessionId, { mtimeMs: st.mtimeMs, size: st.size });

    const loaded = this.loadTranscriptMessages(tail.convId, tail.childSessionId);
    if (loaded.length === 0) return;

    session.messages = loaded;
    const now = Date.now();
    session.time = { ...(session.time || {}), updated: now };
    const directory = tail.directory || session.location?.directory || 'global';

    if (!tail.startedEmitted) {
      tail.startedEmitted = true;
      this.emitEvent({
        type: 'session.execution.started',
        data: { sessionID: tail.childSessionId },
        created: now,
      }, directory);
    }

    for (const msg of loaded) {
      if (!msg || typeof msg !== 'object' || typeof msg.id !== 'string') continue;
      const msgTs = Number.isFinite(msg.time?.created) ? Number(msg.time.created) : now;

      if (msg.type === 'user') {
        if (tail.emittedMsgIds.has(msg.id)) continue;
        if (tail.activeAssistantMsgId) {
          this.emitEvent({
            type: 'session.step.ended',
            data: {
              sessionID: tail.childSessionId,
              assistantMessageID: tail.activeAssistantMsgId,
              finish: 'stop',
              cost: 0,
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            },
            created: msgTs,
          }, directory);
          tail.activeAssistantMsgId = null;
        }
        tail.emittedMsgIds.add(msg.id);
        this.emitEvent({
          type: 'session.inbox.enqueued',
          data: {
            sessionID: tail.childSessionId,
            inboxID: msg.id,
            item: {
              type: 'user',
              delivery: 'express',
              payload: { text: typeof msg.text === 'string' ? msg.text : '' },
            },
          },
          created: msgTs,
        }, directory);
        this.emitEvent({
          type: 'session.inbox.delivered',
          data: { sessionID: tail.childSessionId, inboxID: msg.id },
          created: msgTs,
        }, directory);
      } else if (msg.type === 'assistant') {
        if (!tail.emittedMsgIds.has(msg.id)) {
          if (tail.activeAssistantMsgId && tail.activeAssistantMsgId !== msg.id) {
            this.emitEvent({
              type: 'session.step.ended',
              data: {
                sessionID: tail.childSessionId,
                assistantMessageID: tail.activeAssistantMsgId,
                finish: 'stop',
                cost: 0,
                tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              },
              created: msgTs,
            }, directory);
          }
          tail.emittedMsgIds.add(msg.id);
          tail.activeAssistantMsgId = msg.id;
          this.emitEvent({
            type: 'session.step.started',
            data: {
              sessionID: tail.childSessionId,
              assistantMessageID: msg.id,
              agent: msg.agent || 'antigravity',
              model: msg.model || { id: this._getDefaultModelId('antigravity'), providerID: 'antigravity' },
            },
            created: msgTs,
          }, directory);
        }

        const parts = Array.isArray(msg.content) ? msg.content : [];
        let reasoningOrdinal = 0;
        let textOrdinal = 0;
        for (let idx = 0; idx < parts.length; idx += 1) {
          const part = parts[idx] as DynamicRecord;
          if (!part || typeof part !== 'object') continue;
          if (part.type === 'reasoning') {
            const ordinal = reasoningOrdinal++;
            const key = `${msg.id}:reasoning:${ordinal}`;
            const text = typeof part.text === 'string' ? part.text : '';
            const prevPart = tail.emittedParts.get(key);
            if (!prevPart) {
              tail.emittedParts.set(key, { type: 'reasoning', text, ordinal });
              this.emitEvent({
                type: 'session.reasoning.started',
                data: { sessionID: tail.childSessionId, assistantMessageID: msg.id, ordinal },
                created: msgTs,
              }, directory);
              if (text) {
                this.emitEvent({
                  type: 'session.reasoning.delta',
                  data: { sessionID: tail.childSessionId, assistantMessageID: msg.id, ordinal, delta: text },
                  created: msgTs,
                }, directory);
                this.emitEvent({
                  type: 'session.reasoning.ended',
                  data: { sessionID: tail.childSessionId, assistantMessageID: msg.id, ordinal, text },
                  created: msgTs,
                }, directory);
              }
            } else if (prevPart.text !== text && text.startsWith(prevPart.text || '')) {
              const delta = text.slice((prevPart.text || '').length);
              prevPart.text = text;
              this.emitEvent({
                type: 'session.reasoning.delta',
                data: { sessionID: tail.childSessionId, assistantMessageID: msg.id, ordinal, delta },
                created: now,
              }, directory);
              this.emitEvent({
                type: 'session.reasoning.ended',
                data: { sessionID: tail.childSessionId, assistantMessageID: msg.id, ordinal, text },
                created: now,
              }, directory);
            }
          } else if (part.type === 'text') {
            const ordinal = textOrdinal++;
            const key = `${msg.id}:text:${ordinal}`;
            const text = typeof part.text === 'string' ? part.text : '';
            const prevPart = tail.emittedParts.get(key);
            if (!prevPart) {
              tail.emittedParts.set(key, { type: 'text', text, ordinal });
              this.emitEvent({
                type: 'session.text.started',
                data: { sessionID: tail.childSessionId, assistantMessageID: msg.id, ordinal },
                created: msgTs,
              }, directory);
              if (text) {
                this.emitEvent({
                  type: 'session.text.delta',
                  data: { sessionID: tail.childSessionId, assistantMessageID: msg.id, ordinal, delta: text },
                  created: msgTs,
                }, directory);
                this.emitEvent({
                  type: 'session.text.ended',
                  data: { sessionID: tail.childSessionId, assistantMessageID: msg.id, ordinal, text },
                  created: msgTs,
                }, directory);
              }
            } else if (prevPart.text !== text && text.startsWith(prevPart.text || '')) {
              const delta = text.slice((prevPart.text || '').length);
              prevPart.text = text;
              this.emitEvent({
                type: 'session.text.delta',
                data: { sessionID: tail.childSessionId, assistantMessageID: msg.id, ordinal, delta },
                created: now,
              }, directory);
              this.emitEvent({
                type: 'session.text.ended',
                data: { sessionID: tail.childSessionId, assistantMessageID: msg.id, ordinal, text },
                created: now,
              }, directory);
            }
          } else if (part.type === 'tool') {
            const callId = String(part.callID || part.id || `${msg.id}:tool:${idx}`);
            const key = `${msg.id}:tool:${callId}`;
            const output = typeof part.state?.output === 'string' ? part.state.output : '';
            const status = String(part.state?.status || 'completed');
            const prevPart = tail.emittedParts.get(key);
            if (!prevPart) {
              tail.emittedParts.set(key, { type: 'tool', status, output });
              this.emitEvent({
                type: 'session.tool.input.started',
                data: {
                  sessionID: tail.childSessionId,
                  assistantMessageID: msg.id,
                  id: callId,
                  name: part.name || part.tool || 'tool',
                },
                created: msgTs,
              }, directory);
              this.emitEvent({
                type: 'session.tool.called',
                data: {
                  sessionID: tail.childSessionId,
                  assistantMessageID: msg.id,
                  id: callId,
                  input: part.state?.input || part.args || {},
                  executed: true,
                  ...(part.state?.metadata ? { metadata: part.state.metadata } : {}),
                },
                created: msgTs,
              }, directory);
              if (output || status === 'completed') {
                this.emitEvent({
                  type: 'session.tool.success',
                  data: {
                    sessionID: tail.childSessionId,
                    assistantMessageID: msg.id,
                    id: callId,
                    content: part.state?.content || [{ type: 'text', text: output }],
                    ...(part.state?.metadata ? { metadata: part.state.metadata } : {}),
                    executed: true,
                  },
                  created: msgTs,
                }, directory);
              }
            } else if (prevPart.output !== output || prevPart.status !== status) {
              prevPart.output = output;
              prevPart.status = status;
              this.emitEvent({
                type: 'session.tool.success',
                data: {
                  sessionID: tail.childSessionId,
                  assistantMessageID: msg.id,
                  id: callId,
                  content: part.state?.content || [{ type: 'text', text: output }],
                  ...(part.state?.metadata ? { metadata: part.state.metadata } : {}),
                  executed: true,
                },
                created: now,
              }, directory);
            }
          }
        }
      }
    }
  }

  _stopSubagentTail(
    childSessionId: string,
    options: { finalDrain?: boolean; outcome?: 'succeeded' | 'failed' } = {},
  ): void {
    if (this._antigravityOverlay && (this._antigravityOverlay as any).subagents?.stopLiveTail) { (this._antigravityOverlay as any).subagents.stopLiveTail(childSessionId, options); return; }
    const tail = this._subagentTails.get(childSessionId);
    if (!tail) return;
    if (options.finalDrain !== false) {
      this._syncSubagentTranscript(tail);
    }
    this._subagentTails.delete(childSessionId);
    if (tail.timer) {
      clearInterval(tail.timer);
      tail.timer = null;
    }
    if (tail.debounceTimer) {
      clearTimeout(tail.debounceTimer);
      tail.debounceTimer = null;
    }
    if (tail.watcher) {
      try { tail.watcher.close(); } catch { /* ignore */ }
      tail.watcher = null;
    }

    const outcome = options.outcome || 'succeeded';
    const now = Date.now();
    const directory = tail.directory || 'global';
    if (tail.activeAssistantMsgId) {
      this.emitEvent({
        type: 'session.step.ended',
        data: {
          sessionID: childSessionId,
          assistantMessageID: tail.activeAssistantMsgId,
          finish: outcome === 'failed' ? 'error' : 'stop',
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        created: now,
      }, directory);
      tail.activeAssistantMsgId = null;
    }
    if (tail.startedEmitted) {
      this.emitEvent({
        type: outcome === 'failed' ? 'session.execution.failed' : 'session.execution.succeeded',
        data: { sessionID: childSessionId },
        created: now,
      }, directory);
      this.emitEvent({
        type: 'session.idle',
        data: { sessionID: childSessionId },
        properties: { sessionID: childSessionId, outcome },
      }, directory);
    }
  }

  _stopChildTailsForParent(parentSessionId: string, outcome: 'succeeded' | 'failed' = 'succeeded'): void {
    if (this._antigravityOverlay && (this._antigravityOverlay as any).subagents?.stopChildTailsForParent) { (this._antigravityOverlay as any).subagents.stopChildTailsForParent(parentSessionId, outcome); return; }
    for (const [childId, tail] of Array.from(this._subagentTails.entries())) {
      if (tail.parentSessionId === parentSessionId) {
        this._stopSubagentTail(childId, { finalDrain: true, outcome });
      }
    }
  }

  close(): void {
    for (const childId of Array.from(this._subagentTails.keys())) {
      this._stopSubagentTail(childId, { finalDrain: false });
    }
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
  }

  subscribeEvent(listener: (payload: unknown) => void): () => void {
    this.on('event', listener);
    return () => {
      this.off('event', listener);
    };
  }

  emitEvent(payload: DynamicRecord, directory = 'global'): void {
    const now = Number.isFinite(payload?.created) ? Number(payload.created) : Date.now();
    const wirePayload = {
      id: payload?.id || `evt_${now.toString(36)}_${(++this._eventSeq).toString(36)}`,
      created: now,
      ...(directory && directory !== 'global' && !payload?.location ? { location: { directory } } : {}),
      ...payload,
    };
    this.emit('event', wirePayload);
    if (this.eventHub && typeof this.eventHub.injectEvent === 'function') {
      try {
        this.eventHub.injectEvent({
          payload: wirePayload as JsonValue,
          directory: directory || 'global',
          spaceId: 'acp',
        });
      } catch (err) {
        console.warn('[acp-bridge] Failed to inject event into globalHub:', err instanceof Error ? err.message : String(err));
      }
    }
  }
}

let defaultBridge: AcpSessionBridge | null = null;

export function getAcpSessionBridge(options: AcpSessionBridgeOptions = {}): AcpSessionBridge {
  if (!defaultBridge) {
    defaultBridge = new AcpSessionBridge(options);
  }
  return defaultBridge;
}
