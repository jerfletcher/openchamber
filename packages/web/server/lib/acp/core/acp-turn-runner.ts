import type { AcpAgentConfig, AcpRuntime } from '../acp-runtime.js';
import { normalizeAcpVariant } from './acp-persistence.js';
import { buildPromptPayload, type AcpBridgeNotice } from './acp-prompt.js';
import {
  buildToolCalledEvent,
  buildToolFailedEvent,
  buildToolInputStartedEvent,
  buildToolProgressEvent,
  buildToolSuccessEvent,
  extractToolUpdateContent,
} from './acp-tool-events.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Bridge session objects carry dynamic OpenChamber/ACP wire shapes.
type DynamicRecord = Record<string, any>;

export interface TurnAbortController extends AbortController {
  finalizeOpenParts?: (endTime?: number) => void;
  superseded?: boolean;
  inPrompt?: boolean;
  assistantMsg?: DynamicRecord;
  assistantMsgId?: string;
}

export interface PendingTurnEntry {
  promptData: DynamicRecord;
  userMsg: DynamicRecord | null;
  directory: string;
}

export interface TurnRunnerHost {
  runtime: AcpRuntime;
  sessions: Map<string, DynamicRecord>;
  activeTurns: Map<string, TurnAbortController>;
  pendingTurns: Map<string, PendingTurnEntry[]>;
  nextMsgSeq(): number;
  getAgentConfig(agentOrProviderId: unknown): AcpAgentConfig | null;
  getDefaultModelId(agentId?: string): string;
  getSession(sessionId: string): DynamicRecord | null;
  createSession(opts?: { id?: unknown; title?: unknown; directory?: string; agent?: string; model?: unknown }): DynamicRecord;
  saveToDisk(): void;
  emitEvent(payload: DynamicRecord, directory?: string): void;
  emitNotice(payload: { sessionID: string } & AcpBridgeNotice): void;
  cancelPermissions(sessionID: string): number;
  cancelQuestions(sessionID: string): number;
  syncAcpSessionState(session: DynamicRecord | null, acpSession: DynamicRecord | null, directory?: string): void;
  applyAcpChunk(session: DynamicRecord | null, chunk: DynamicRecord | null, directory?: string): boolean;
  applyRuntimeModelAndVariant(
    acpSessionId: string,
    baseModelId: string,
    variant: string | null,
    session?: DynamicRecord | null,
    directory?: string,
  ): Promise<void>;
  // Overlay-bound hooks supplied by the bridge from the overlay registry.
  normalizeSubagentInput(input: DynamicRecord): DynamicRecord;
  extractSubagentConversationId(update: DynamicRecord, outputText: string): string | undefined;
  findUnlinkedSubagentConversationId(session: DynamicRecord, toolPart: DynamicRecord): string | undefined;
  startSubagentTail(childSessionId: string, parentSessionId: string, directory?: string): void;
  stopSubagentTail(childSessionId: string, options?: { finalDrain?: boolean; outcome?: 'succeeded' | 'failed' }): void;
  stopChildTailsForParent(parentSessionId: string, outcome?: 'succeeded' | 'failed'): void;
  syncSessionTitleFromOverlay(session: DynamicRecord | null, directory?: string): boolean;
  supportsMidTurnSteer?(session: DynamicRecord): boolean;
  normalizeToolName?(rawName: string, kind?: string): string;
  mapChildSessionId?(externalId: string): string | undefined;
  createChildSessionFields?(externalId: string, toolPart: DynamicRecord): DynamicRecord | undefined;
  resumeSessionId?(session: DynamicRecord): string | null | undefined;
  fallbackAgentId?(): string;
}

export function abortTurn(host: TurnRunnerHost, sessionId: string): boolean {
  const abortCtrl = host.activeTurns.get(sessionId);
  if (abortCtrl) {
    const abortTime = Date.now();
    abortCtrl.abort();
    host.activeTurns.delete(sessionId);
    const queued = host.pendingTurns.get(sessionId);
    if (queued && queued.length > 0) {
      host.pendingTurns.delete(sessionId);
      const queueDirectory = host.sessions.get(sessionId)?.location?.directory || 'global';
      for (const item of queued) {
        if (item.userMsg) {
          host.emitEvent({
            type: 'session.inbox.cancelled',
            data: { sessionID: sessionId, inboxID: item.userMsg.id },
            created: abortTime,
          }, item.directory || queueDirectory);
        }
      }
    }
    if (typeof abortCtrl.finalizeOpenParts === 'function') {
      abortCtrl.finalizeOpenParts(abortTime);
    }
    host.stopChildTailsForParent(sessionId, 'failed');
    const session = host.sessions.get(sessionId);
    const directory = session?.location?.directory || 'global';
    if (session) {
      host.cancelPermissions(sessionId);
      host.cancelQuestions(sessionId);
      if (session.acpSessionId && typeof host.runtime.cancel === 'function') {
        host.runtime.cancel(session.acpSessionId).catch(() => {});
      }
      session.outcome = 'interrupted';
      if (session.time) delete session.time.busy;
      session.time.idle = abortTime;
      const idleMsg = {
        id: `msg_${abortTime.toString(36)}_idle`,
        sessionID: sessionId,
        time: { created: abortTime },
        type: 'idle',
        role: 'idle',
        outcome: 'interrupted',
      };
      session.messages.push(idleMsg);
      host.saveToDisk();
    }
    host.emitEvent({
      type: 'session.execution.interrupted',
      data: { sessionID: sessionId, reason: 'user' },
      properties: { sessionID: sessionId, outcome: 'interrupted' },
      created: abortTime,
    }, directory);
    host.emitEvent({
      type: 'session.idle',
      data: { sessionID: sessionId },
      properties: { sessionID: sessionId, outcome: 'interrupted' },
    }, directory);
    return true;
  }
  return false;
}

export function canSteerMidTurn(
  host: TurnRunnerHost,
  session: DynamicRecord,
  activeCtrl: TurnAbortController,
): boolean {
  if (typeof host.supportsMidTurnSteer === 'function' && !host.supportsMidTurnSteer(session)) return false;
  if (typeof host.supportsMidTurnSteer !== 'function') return false;
  if (!activeCtrl.inPrompt || activeCtrl.signal.aborted || activeCtrl.superseded) return false;
  const acpSessionId = session.acpSessionId;
  if (!acpSessionId) return false;
  if (typeof host.runtime.isSessionAlive === 'function') {
    return host.runtime.isSessionAlive(acpSessionId);
  }
  return Boolean(host.runtime.getSession?.(acpSessionId));
}

export function supersedeActiveTurn(
  host: TurnRunnerHost,
  sessionId: string,
  prevCtrl: TurnAbortController,
  directory: string,
  now = Date.now(),
): void {
  prevCtrl.superseded = true;
  if (typeof prevCtrl.finalizeOpenParts === 'function') {
    prevCtrl.finalizeOpenParts(now);
  }
  const prevAssistant = prevCtrl.assistantMsg;
  const prevAssistantId = prevCtrl.assistantMsgId;
  if (prevAssistant) {
    prevAssistant.time = { ...(prevAssistant.time || {}), completed: now };
    prevAssistant.finish = 'stop';
  }
  if (prevAssistantId) {
    host.emitEvent({
      type: 'session.step.ended',
      data: {
        sessionID: sessionId,
        assistantMessageID: prevAssistantId,
        finish: 'stop',
        cost: prevAssistant?.cost || 0,
        tokens: prevAssistant?.tokens || { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      created: now,
    }, directory);
  }
}

export async function startTurn(
  host: TurnRunnerHost,
  sessionId: string,
  promptData: DynamicRecord,
): Promise<DynamicRecord | null> {
  let session: DynamicRecord | null | undefined = host.sessions.get(sessionId);
  const directory = typeof promptData.directory === 'string' && promptData.directory
    ? promptData.directory
    : (session?.location?.directory || process.cwd());
  if (!session) {
    session = host.getSession(sessionId);
  }
  if (!session) {
    session = host.createSession({
      id: sessionId,
      directory,
    });
    sessionId = session.id;
  }

  if (session.isHistoricalGemini || session.isHistoricalSession) {
    session.isHistoricalGemini = false;
    session.isHistoricalSession = false;
    host.saveToDisk();
  }

  const text = String(promptData.text || promptData.prompt || promptData.content || '');
  if (!text.trim()) return null;

  const now = Date.now();
  session.time = session.time || {};
  session.time.viewed = now;
  const msgSeq = host.nextMsgSeq();
  const userMsgId = promptData.id || `msg_${now.toString(36)}_${msgSeq}_u`;
  const userMsg: DynamicRecord = {
    id: userMsgId,
    sessionID: sessionId,
    time: { created: now },
    type: 'user',
    role: 'user',
    text,
    content: [{ id: `${userMsgId}:text:0`, sessionID: sessionId, messageID: userMsgId, type: 'text', text }],
  };

  const activeCtrl = host.activeTurns.get(sessionId);
  const canSteer = Boolean(activeCtrl && canSteerMidTurn(host, session, activeCtrl));
  const isQueued = Boolean(activeCtrl && !canSteer);
  const delivery = canSteer ? 'steer' : (isQueued ? 'queue' : 'express');

  host.emitEvent({
    type: 'session.inbox.enqueued',
    data: {
      sessionID: sessionId,
      inboxID: userMsgId,
      item: {
        type: 'user',
        delivery,
        payload: { text },
      },
    },
    created: now,
  }, directory);

  if (isQueued) {
    const queue = host.pendingTurns.get(sessionId) ?? [];
    queue.push({ promptData, userMsg, directory });
    host.pendingTurns.set(sessionId, queue);
    return { ...userMsg, delivery: 'queue' };
  }

  if (canSteer && activeCtrl) {
    supersedeActiveTurn(host, sessionId, activeCtrl, directory, now);
  }

  deliverAndExecuteTurn(host, sessionId, session, userMsg, promptData, directory);
  return { ...userMsg, delivery };
}

export function deliverAndExecuteTurn(
  host: TurnRunnerHost,
  sessionId: string,
  session: DynamicRecord,
  userMsg: DynamicRecord | null,
  promptData: DynamicRecord,
  directory: string,
): void {
  const text = String(userMsg?.text || promptData.text || promptData.prompt || promptData.content || '');
  const userMsgId = userMsg ? String(userMsg.id) : null;
  const now = Date.now();

  if (userMsg && !session.customTitle && (session.messages.length === 0 || /^New .* Session$/.test(session.title || ''))) {
    const stubTitle = text.trim().slice(0, 36);
    if (stubTitle) {
      session.title = stubTitle;
      host.emitEvent({
        type: 'session.renamed',
        data: { sessionID: sessionId, title: session.title },
        properties: { sessionID: sessionId, title: session.title },
      }, directory);
    }
  }

  delete session.outcome;
  delete session.error;
  session.time.busy = now;
  session.time.updated = now;
  if (userMsg) {
    userMsg.time = { ...(userMsg.time || {}), created: now };

    // 1. User Message
    session.messages.push(userMsg);
  }

  // 2. Assistant Message
  const assistantMsgId = `msg_${(now + 1).toString(36)}_${host.nextMsgSeq()}_a`;
  const sessionAgent = session.agent || (typeof host.fallbackAgentId === 'function' ? host.fallbackAgentId() : undefined);
  const cfg = sessionAgent ? host.getAgentConfig(sessionAgent) : null;
  const providerID = session.model?.providerID || cfg?.providerId || sessionAgent;
  const rawModelId = session.model?.id || (sessionAgent ? host.getDefaultModelId(sessionAgent) : '');
  const modelId = rawModelId;
  const parts: DynamicRecord[] = [];

  const assistantMsg: DynamicRecord = {
    id: assistantMsgId,
    sessionID: sessionId,
    time: { created: now + 1, streamed: now + 1 },
    type: 'assistant',
    role: 'assistant',
    agent: sessionAgent,
    providerID,
    modelID: modelId,
    model: { id: modelId, providerID },
    content: parts,
  };
  session.messages.push(assistantMsg);

  if (userMsgId) {
    host.emitEvent({
      type: 'session.inbox.delivered',
      data: {
        sessionID: sessionId,
        inboxID: userMsgId,
      },
      created: now,
    }, directory);
  }

  host.emitEvent({
    type: 'session.execution.started',
    data: { sessionID: sessionId },
    created: now,
  }, directory);

  host.emitEvent({
    type: 'session.step.started',
    data: {
      sessionID: sessionId,
      assistantMessageID: assistantMsgId,
      agent: sessionAgent,
      model: { id: modelId, providerID },
    },
    created: now,
  }, directory);

  // Also emit v1 fallback properties for any direct consumers
  if (userMsg) {
    host.emitEvent({
      type: 'message.updated',
      properties: { info: userMsg },
    }, directory);
  }
  host.emitEvent({
    type: 'message.updated',
    properties: { info: assistantMsg },
  }, directory);

  const abortCtrl: TurnAbortController = new AbortController();
  abortCtrl.assistantMsg = assistantMsg;
  abortCtrl.assistantMsgId = assistantMsgId;
  host.activeTurns.set(sessionId, abortCtrl);

  // Launch background turn execution
  void executeTurn(
    host,
    sessionId,
    session,
    assistantMsg,
    text,
    abortCtrl,
    directory,
    Array.isArray(promptData.files) ? promptData.files : [],
  );
}

export async function executeTurn(
  host: TurnRunnerHost,
  sessionId: string,
  session: DynamicRecord,
  assistantMsg: DynamicRecord,
  text: string,
  abortCtrl: TurnAbortController,
  directory: string,
  files: unknown[] = [],
): Promise<void> {
  let acpSession: DynamicRecord | null = null;
  let onAbort: (() => void) | null = null;
  const assistantMsgId = assistantMsg.id;
  let nextReasoningOrdinal = 0;
  let nextTextOrdinal = 0;
  let activeReasoning: { id: string; ordinal: number; part: DynamicRecord; text: string } | null = null;
  let activeText: { id: string; ordinal: number; part: DynamicRecord; text: string } | null = null;
  const parts: DynamicRecord[] = assistantMsg.content;

  const closeActiveReasoning = (endTime = Date.now()): void => {
    if (!activeReasoning) return;
    const { part, ordinal, text: rText } = activeReasoning;
    activeReasoning = null;
    if (!part.time?.end) {
      part.time = { ...part.time, end: endTime };
      host.emitEvent({
        type: 'session.reasoning.ended',
        data: { sessionID: sessionId, assistantMessageID: assistantMsgId, ordinal, text: rText },
        created: endTime,
      }, directory);
    }
  };

  const closeActiveText = (endTime = Date.now()): void => {
    if (!activeText) return;
    const { part, ordinal, text: tText } = activeText;
    activeText = null;
    if (!part.time?.end) {
      part.time = { ...part.time, end: endTime };
      host.emitEvent({
        type: 'session.text.ended',
        data: { sessionID: sessionId, assistantMessageID: assistantMsgId, ordinal, text: tText },
        created: endTime,
      }, directory);
    }
  };

  const finalizeOpenParts = (endTime = Date.now()): void => {
    closeActiveReasoning(endTime);
    closeActiveText(endTime);
  };
  abortCtrl.finalizeOpenParts = finalizeOpenParts;

  try {
    const existingAcpId = session.acpSessionId;
    const isAlive = existingAcpId && typeof host.runtime.isSessionAlive === 'function'
      ? host.runtime.isSessionAlive(existingAcpId)
      : Boolean(existingAcpId && host.runtime.getSession(existingAcpId));

    if (isAlive) {
      acpSession = (host.runtime.getSession(existingAcpId) as DynamicRecord | undefined) || { sessionId: existingAcpId };
    } else {
      // Resume natively when the ACP agent already knows this conversation (history or restart).
      const resumeId = typeof host.resumeSessionId === 'function' ? (host.resumeSessionId(session) ?? null) : existingAcpId;
      acpSession = (await host.runtime.createSession({
        agentId: session.agent || (typeof host.fallbackAgentId === 'function' ? host.fallbackAgentId() : undefined),
        cwd: directory || session.location?.directory || process.cwd(),
        resumeSessionId: resumeId,
      })) as DynamicRecord;
      session.acpSessionId = acpSession.sessionId;
      host.saveToDisk();
    }

    host.syncAcpSessionState(session, acpSession, directory);

    if (abortCtrl.signal.aborted || abortCtrl.superseded) return;

    const rawModelId = session.model?.id || (session.agent ? host.getDefaultModelId(session.agent) : '');
    const baseModelId = rawModelId;
    const variant = normalizeAcpVariant(session.model?.variant);
    await host.applyRuntimeModelAndVariant(acpSession.sessionId, baseModelId, variant, session, directory);

    if (session.currentModeId) {
      let modeApplied = false;
      if (typeof host.runtime.setConfigOption === 'function') {
        try {
          const res = await host.runtime.setConfigOption(acpSession.sessionId, 'mode', session.currentModeId) as DynamicRecord | undefined;
          modeApplied = true;
          if (Array.isArray(res?.configOptions)) {
            host.applyAcpChunk(session, { type: 'config_options', configOptions: res.configOptions }, directory);
          }
        } catch {
          // Fall back to setMode below
        }
      }
      if (!modeApplied && typeof host.runtime.setMode === 'function') {
        await host.runtime.setMode(acpSession.sessionId, session.currentModeId).catch(() => {});
      }
    }

    onAbort = (): void => {
      if (acpSession?.sessionId && typeof host.runtime.cancel === 'function') {
        host.runtime.cancel(acpSession.sessionId).catch(() => {});
      }
    };
    abortCtrl.signal.addEventListener('abort', onAbort, { once: true });

    // Only send content blocks the agent advertised it can accept.
    const { blocks: baseBlocks, notices } = buildPromptPayload(
      text,
      files,
      acpSession.promptCapabilities || {},
    );
    const promptBlocks = [...baseBlocks];
    if (Array.isArray(session.pendingSyntheticContext) && session.pendingSyntheticContext.length > 0) {
      const syntheticBlocks = session.pendingSyntheticContext
        .filter((entry: DynamicRecord) => typeof entry?.text === 'string' && entry.text.trim())
        .map((entry: DynamicRecord) => ({ type: 'text', text: String(entry.text) }));
      promptBlocks.unshift(...syntheticBlocks);
      session.pendingSyntheticContext = [];
      host.saveToDisk();
    }
    if (notices.length > 0) {
      assistantMsg.acpNotices = notices;
      for (const notice of notices) host.emitNotice({ sessionID: sessionId, ...notice });
    }

    const turnBaselineTokens = {
      input: session.tokens?.input || 0,
      output: session.tokens?.output || 0,
      reasoning: session.tokens?.reasoning || 0,
      cache: {
        read: session.tokens?.cache?.read || 0,
        write: session.tokens?.cache?.write || 0,
      },
    };
    const normalizeUsageTokens = (usage: DynamicRecord) => ({
      input: Number(usage.inputTokens ?? usage.input_tokens ?? usage.used ?? 0),
      output: Number(usage.outputTokens ?? usage.output_tokens ?? 0),
      reasoning: Number(usage.thoughtTokens ?? usage.thought_tokens ?? 0),
      cache: {
        read: Number(usage.cachedReadTokens ?? usage.cached_read_tokens ?? 0),
        write: Number(usage.cachedWriteTokens ?? usage.cached_write_tokens ?? 0),
      },
    });
    let lastCumulativeSnapshot: DynamicRecord | null = null;
    // Streamed usage events are cumulative session snapshots: record only the
    // delta over the pre-turn baseline, and never let a snapshot regress the
    // session total. Repeated snapshots are no-ops.
    const applyCumulativeUsage = (rawUsage: DynamicRecord) => {
      const tokens = normalizeUsageTokens(rawUsage);
      if (lastCumulativeSnapshot && tokens.input <= (lastCumulativeSnapshot.input as number) && tokens.output <= (lastCumulativeSnapshot.output as number)
        && tokens.reasoning <= (lastCumulativeSnapshot.reasoning as number) && tokens.cache.read <= (lastCumulativeSnapshot.cache as DynamicRecord).read
        && tokens.cache.write <= (lastCumulativeSnapshot.cache as DynamicRecord).write) {
        return;
      }
      lastCumulativeSnapshot = tokens;
      if (tokens.input > turnBaselineTokens.input || tokens.output > turnBaselineTokens.output || tokens.reasoning > turnBaselineTokens.reasoning
        || tokens.cache.read > turnBaselineTokens.cache.read || tokens.cache.write > turnBaselineTokens.cache.write) {
        assistantMsg.tokens = {
          input: Math.max(0, tokens.input - turnBaselineTokens.input),
          output: Math.max(0, tokens.output - turnBaselineTokens.output),
          reasoning: Math.max(0, tokens.reasoning - turnBaselineTokens.reasoning),
          cache: {
            read: Math.max(0, tokens.cache.read - turnBaselineTokens.cache.read),
            write: Math.max(0, tokens.cache.write - turnBaselineTokens.cache.write),
          },
        };
        session.tokens = {
          input: Math.max(turnBaselineTokens.input, tokens.input),
          output: Math.max(turnBaselineTokens.output, tokens.output),
          reasoning: Math.max(turnBaselineTokens.reasoning, tokens.reasoning),
          cache: {
            read: Math.max(turnBaselineTokens.cache.read, tokens.cache.read),
            write: Math.max(turnBaselineTokens.cache.write, tokens.cache.write),
          },
        };
      }
    };
    // The prompt result reports this turn's usage. Apply it as a turn delta
    // unless it merely repeats a cumulative snapshot already applied.
    const applyPromptResultUsage = (rawUsage: DynamicRecord) => {
      const tokens = normalizeUsageTokens(rawUsage);
      if (lastCumulativeSnapshot && tokens.input === (lastCumulativeSnapshot.input as number) && tokens.output === (lastCumulativeSnapshot.output as number)
        && tokens.reasoning === (lastCumulativeSnapshot.reasoning as number) && tokens.cache.read === (lastCumulativeSnapshot.cache as DynamicRecord).read
        && tokens.cache.write === (lastCumulativeSnapshot.cache as DynamicRecord).write) {
        return;
      }
      if (tokens.input > 0 || tokens.output > 0 || tokens.reasoning > 0 || tokens.cache.read > 0 || tokens.cache.write > 0) {
        assistantMsg.tokens = { ...tokens, cache: { ...tokens.cache } };
        session.tokens = {
          input: turnBaselineTokens.input + tokens.input,
          output: turnBaselineTokens.output + tokens.output,
          reasoning: turnBaselineTokens.reasoning + tokens.reasoning,
          cache: {
            read: turnBaselineTokens.cache.read + tokens.cache.read,
            write: turnBaselineTokens.cache.write + tokens.cache.write,
          },
        };
      }
    };

    abortCtrl.inPrompt = true;
    const promptResult = await host.runtime.prompt(acpSession.sessionId, promptBlocks, (chunk: DynamicRecord) => {
      if (abortCtrl.signal.aborted || abortCtrl.superseded) return;

      if (chunk.type === 'usage' && chunk.usage && typeof chunk.usage === 'object') {
        applyCumulativeUsage(chunk.usage as DynamicRecord);
        return;
      }

      if (host.applyAcpChunk(session, chunk, directory)) {
        return;
      }

      if (chunk.type === 'thought' && chunk.delta) {
        closeActiveText(Date.now());
        if (!activeReasoning) {
          const ordinal = nextReasoningOrdinal++;
          const reasoningPartId = `${assistantMsgId}:reasoning:${ordinal}`;
          const startTime = Date.now();
          const rPart: DynamicRecord = {
            id: reasoningPartId,
            sessionID: sessionId,
            messageID: assistantMsgId,
            type: 'reasoning',
            text: '',
            time: { start: startTime },
          };
          parts.push(rPart);
          activeReasoning = { id: reasoningPartId, ordinal, part: rPart, text: '' };
          host.emitEvent({
            type: 'session.reasoning.started',
            data: { sessionID: sessionId, assistantMessageID: assistantMsgId, ordinal },
            created: startTime,
          }, directory);
        }
        activeReasoning.text += chunk.delta;
        activeReasoning.part.text = activeReasoning.text;

        host.emitEvent({
          type: 'session.reasoning.delta',
          data: { sessionID: sessionId, assistantMessageID: assistantMsgId, ordinal: activeReasoning.ordinal, delta: chunk.delta },
          created: Date.now(),
        }, directory);
      } else if (chunk.type === 'tool' && chunk.tool) {
        const now = Date.now();
        finalizeOpenParts(now);
        const callID = chunk.tool.toolCallId || chunk.tool.callID || chunk.tool.id || `call_${now}_${Math.random().toString(36).slice(2, 6)}`;
        const kind = typeof chunk.tool.kind === 'string' ? chunk.tool.kind : undefined;
        const title = typeof chunk.tool.title === 'string' ? chunk.tool.title : undefined;
        const locations = Array.isArray(chunk.tool.locations) ? chunk.tool.locations : undefined;
        const rawInput = chunk.tool.rawInput && typeof chunk.tool.rawInput === 'object' ? chunk.tool.rawInput : undefined;
        const rawToolName = chunk.tool.name || chunk.tool.tool || kind || 'bash';
        const toolName = typeof host.normalizeToolName === 'function' ? host.normalizeToolName(rawToolName, kind) : rawToolName;
        const isSubagent = toolName === 'subagent';
        const rawArgs = chunk.tool.args || rawInput || chunk.tool.input || {};
        const toolArgs = isSubagent && rawArgs && typeof rawArgs === 'object'
          ? host.normalizeSubagentInput(rawArgs as DynamicRecord)
          : rawArgs;
        const metadata = {
          ...(kind ? { kind } : {}),
          ...(title ? { title } : {}),
          ...(locations ? { locations } : {}),
          ...(rawInput ? { rawInput } : {}),
        };
        const toolPart: DynamicRecord = {
          id: callID,
          sessionID: sessionId,
          messageID: assistantMsgId,
          callID,
          type: 'tool',
          name: toolName,
          tool: toolName,
          ...(kind ? { kind } : {}),
          ...(title ? { title } : {}),
          ...(locations ? { locations } : {}),
          ...(rawInput ? { rawInput } : {}),
          executed: true,
          time: { created: now, ran: now },
          state: {
            status: 'running',
            input: toolArgs,
            time: { start: now },
            ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
          },
        };
        parts.push(toolPart);
        host.emitEvent(
          buildToolInputStartedEvent({
            sessionID: sessionId,
            assistantMessageID: assistantMsgId,
            id: callID,
            name: toolName,
            kind,
            title,
            locations,
            rawInput,
            created: now,
          }),
          directory,
        );
        host.emitEvent(
          buildToolCalledEvent({
            sessionID: sessionId,
            assistantMessageID: assistantMsgId,
            id: callID,
            name: toolName,
            input: toolArgs,
            kind,
            title,
            locations,
            rawInput,
            metadata,
            created: now,
          }),
          directory,
        );
      } else if (chunk.type === 'tool_update' && chunk.update) {
        const update = chunk.update as DynamicRecord;
        const callID = update.toolCallId || update.callID || update.id;
        let toolPart = parts.find((p) => p.type === 'tool' && (p.callID === callID || p.id === callID));
        let targetAssistantMsgId = assistantMsgId;
        if (!toolPart && callID && Array.isArray(session.messages)) {
          for (let i = session.messages.length - 1; i >= 0; i -= 1) {
            const candidateMsg = session.messages[i];
            if (candidateMsg?.type !== 'assistant' || !Array.isArray(candidateMsg.content)) continue;
            const match = candidateMsg.content.find((p: DynamicRecord) => p.type === 'tool' && (p.callID === callID || p.id === callID));
            if (match) {
              toolPart = match;
              targetAssistantMsgId = candidateMsg.id || assistantMsgId;
              break;
            }
          }
        }
        if (toolPart) {
          if (typeof update.kind === 'string' && update.kind) toolPart.kind = update.kind;
          if (typeof update.title === 'string' && update.title) toolPart.title = update.title;
          if (Array.isArray(update.locations)) toolPart.locations = update.locations;
          if (update.rawInput && typeof update.rawInput === 'object') {
            toolPart.rawInput = update.rawInput;
            if (!toolPart.state.input || Object.keys(toolPart.state.input).length === 0) {
              toolPart.state.input = toolPart.tool === 'subagent'
                ? host.normalizeSubagentInput(update.rawInput as DynamicRecord)
                : update.rawInput;
            }
          }

          const { outputText, diffs, unifiedDiff } = extractToolUpdateContent(update);
          const firstDiff = diffs[0];
          // Overlay-bound subagent linking (M3 lifts this to overlay.subagents)
          const isSubagent = toolPart.tool === 'subagent' || toolPart.name === 'subagent';
          const existingSubagentSessionId = isSubagent && typeof toolPart.state?.metadata?.sessionID === 'string'
            ? toolPart.state.metadata.sessionID
            : undefined;
          let conversationId = isSubagent ? host.extractSubagentConversationId(update, outputText) : undefined;
          if (isSubagent && !conversationId && !existingSubagentSessionId && session.acpSessionId) {
            conversationId = host.findUnlinkedSubagentConversationId(session, toolPart);
          }
          const childSessionId = conversationId
            ? (typeof host.mapChildSessionId === 'function' ? host.mapChildSessionId(conversationId) : undefined)
            : existingSubagentSessionId;
          const nextMetadata: DynamicRecord = {
            ...(toolPart.state.metadata || {}),
            ...(toolPart.kind ? { kind: toolPart.kind } : {}),
            ...(toolPart.title ? { title: toolPart.title } : {}),
            ...(toolPart.locations ? { locations: toolPart.locations } : {}),
            ...(toolPart.rawInput ? { rawInput: toolPart.rawInput } : {}),
            ...(childSessionId ? { sessionID: childSessionId } : {}),
            ...(firstDiff ? {
              diffs,
              diff: unifiedDiff,
              filediff: {
                file: firstDiff.path,
                before: firstDiff.oldText,
                after: firstDiff.newText,
              },
            } : {}),
          };
          if (Object.keys(nextMetadata).length > 0) {
            toolPart.state.metadata = nextMetadata;
          }

          if (childSessionId && !host.sessions.has(childSessionId)) {
            const childNow = Date.now();
            const overlayChildFields = typeof host.createChildSessionFields === 'function'
              ? host.createChildSessionFields(conversationId as string, toolPart)
              : undefined;
            if (overlayChildFields) {
              const childSession = {
                ...overlayChildFields,
                parentID: sessionId,
                directory,
                location: { directory },
                time: { created: childNow, updated: childNow },
                messages: [],
              };
              host.sessions.set(childSessionId, childSession);
              host.saveToDisk();
              host.emitEvent({
                type: 'session.created',
                data: { ...childSession, sessionID: childSessionId, location: { directory } },
                properties: { info: childSession, session: childSession },
                created: childNow,
              }, directory);
            } else {
              const childSession: DynamicRecord = {
                id: childSessionId,
                parentID: sessionId,
                title: toolPart.state.input?.description || 'Subagent',
                directory,
                location: { directory },
                agent: toolPart.state.input?.subagent_type || session.agent,
                time: { created: childNow, updated: childNow },
                messages: [],
              };
              host.sessions.set(childSessionId, childSession);
              host.saveToDisk();
              host.emitEvent({
                type: 'session.created',
                data: { ...childSession, sessionID: childSessionId, location: { directory } },
                properties: { info: childSession, session: childSession },
                created: childNow,
              }, directory);
            }
            }

          const now = Date.now();
          if (childSessionId && (update.status === 'in_progress' || update.status === 'pending')) {
            host.startSubagentTail(childSessionId, sessionId, directory);
          }
          if (update.status === 'in_progress' || update.status === 'pending') {
            toolPart.state.status = 'running';
            toolPart.state.acpStatus = update.status;
            if (outputText) {
              toolPart.state.output = outputText;
              toolPart.state.content = [{ type: 'text', text: outputText }];
            }
            host.emitEvent(
              buildToolProgressEvent({
                sessionID: sessionId,
                assistantMessageID: targetAssistantMsgId,
                toolPart,
                status: update.status,
                outputText,
                created: now,
              }),
              directory,
            );
          } else if (update.status === 'completed') {
            toolPart.time.completed = now;
            toolPart.state.status = 'completed';
            toolPart.state.output = outputText;
            toolPart.state.content = [{ type: 'text', text: outputText }];
            host.emitEvent(
              buildToolSuccessEvent({
                sessionID: sessionId,
                assistantMessageID: targetAssistantMsgId,
                toolPart,
                created: now,
              }),
              directory,
            );
            if (childSessionId) {
              host.stopSubagentTail(childSessionId, { finalDrain: true, outcome: 'succeeded' });
            }
          } else if (update.status === 'error' || update.status === 'failed') {
            toolPart.time.completed = now;
            toolPart.state.status = 'error';
            toolPart.state.output = outputText;
            toolPart.state.content = [{ type: 'text', text: outputText }];
            toolPart.state.error = { message: outputText || 'Tool failed' };
            host.emitEvent(
              buildToolFailedEvent({
                sessionID: sessionId,
                assistantMessageID: targetAssistantMsgId,
                toolPart,
                error: toolPart.state.error,
                created: now,
              }),
              directory,
            );
            if (childSessionId) {
              host.stopSubagentTail(childSessionId, { finalDrain: true, outcome: 'failed' });
            }
          }
        }
      } else if (chunk.type === 'text' && chunk.delta) {
        closeActiveReasoning(Date.now());
        if (!activeText) {
          const ordinal = nextTextOrdinal++;
          const textPartId = `${assistantMsgId}:text:${ordinal}`;
          const startTime = Date.now();
          const tPart: DynamicRecord = {
            id: textPartId,
            sessionID: sessionId,
            messageID: assistantMsgId,
            type: 'text',
            text: '',
            time: { start: startTime },
          };
          parts.push(tPart);
          activeText = { id: textPartId, ordinal, part: tPart, text: '' };
          host.emitEvent({
            type: 'session.text.started',
            data: { sessionID: sessionId, assistantMessageID: assistantMsgId, ordinal },
            created: startTime,
          }, directory);
        }
        activeText.text += chunk.delta;
        activeText.part.text = activeText.text;

        host.emitEvent({
          type: 'session.text.delta',
          data: { sessionID: sessionId, assistantMessageID: assistantMsgId, ordinal: activeText.ordinal, delta: chunk.delta },
          created: Date.now(),
        }, directory);
      }
    }) as DynamicRecord | undefined;

    if (abortCtrl.signal.aborted || abortCtrl.superseded || host.activeTurns.get(sessionId) !== abortCtrl) return;

    const completedTime = Date.now();
    for (const p of parts) {
      if (p.type === 'tool' && p.state && p.state.status === 'running') {
        p.state.status = 'completed';
        if (!p.state.content) p.state.content = [{ type: 'text', text: '' }];
        p.time = p.time || { created: completedTime, ran: completedTime };
        p.time.completed = completedTime;
        host.emitEvent(
          buildToolSuccessEvent({
            sessionID: sessionId,
            assistantMessageID: assistantMsgId,
            toolPart: p,
            created: completedTime,
          }),
          directory,
        );
      }
    }

    finalizeOpenParts(completedTime);
    assistantMsg.time.completed = completedTime;
    assistantMsg.finish = 'stop';
    const usage = promptResult?.usage as DynamicRecord | undefined;
    if (usage) {
      applyPromptResultUsage(usage);
    }
    session.outcome = 'succeeded';
    session.time.idle = completedTime;
    if (session.time) delete session.time.busy;

    const idleMsg = {
      id: `msg_${completedTime.toString(36)}_idle`,
      sessionID: sessionId,
      time: { created: completedTime },
      type: 'idle',
      role: 'idle',
      outcome: 'succeeded',
    };
    session.messages.push(idleMsg);

    host.syncSessionTitleFromOverlay(session, directory);

    host.saveToDisk();

    host.emitEvent({
      type: 'session.step.ended',
      data: {
        sessionID: sessionId,
        assistantMessageID: assistantMsgId,
        finish: 'stop',
        cost: assistantMsg.cost || 0,
        tokens: assistantMsg.tokens || { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      created: completedTime,
    }, directory);

    host.emitEvent({
      type: 'session.execution.succeeded',
      data: { sessionID: sessionId },
      created: completedTime,
    }, directory);

    host.emitEvent({
      type: 'session.idle',
      data: { sessionID: sessionId },
      properties: { sessionID: sessionId, outcome: 'succeeded' },
    }, directory);
  } catch (err) {
    if (abortCtrl.signal.aborted || abortCtrl.superseded || host.activeTurns.get(sessionId) !== abortCtrl) return;
    const failedTime = Date.now();
    const structuredError = { type: 'Error', message: err instanceof Error ? err.message : String(err) };
    for (const p of parts) {
      if (p.type === 'tool' && p.state && p.state.status === 'running') {
        p.state.status = 'error';
        p.state.error = structuredError;
        p.time = p.time || { created: failedTime, ran: failedTime };
        p.time.completed = failedTime;
        host.emitEvent(
          buildToolFailedEvent({
            sessionID: sessionId,
            assistantMessageID: assistantMsgId,
            toolPart: p,
            error: structuredError,
            includeContent: false,
            includeMetadata: false,
            created: failedTime,
          }),
          directory,
        );
      }
    }
    finalizeOpenParts(failedTime);
    assistantMsg.time.completed = failedTime;
    assistantMsg.finish = 'error';
    assistantMsg.error = structuredError;
    session.outcome = 'failed';
    session.error = structuredError;
    session.time.idle = failedTime;
    if (session.time) delete session.time.busy;

    const idleMsg = {
      id: `msg_${failedTime.toString(36)}_idle`,
      sessionID: sessionId,
      time: { created: failedTime },
      type: 'idle',
      role: 'idle',
      outcome: 'failed',
      error: structuredError,
    };
    session.messages.push(idleMsg);

    host.syncSessionTitleFromOverlay(session, directory);

    host.saveToDisk();

    host.emitEvent({
      type: 'session.step.failed',
      data: {
        sessionID: sessionId,
        assistantMessageID: assistantMsgId,
        finish: 'error',
        error: structuredError,
      },
      created: failedTime,
    }, directory);

    host.emitEvent({
      type: 'session.execution.failed',
      data: { sessionID: sessionId, error: structuredError },
      created: failedTime,
    }, directory);

    host.emitEvent({
      type: 'session.idle',
      data: { sessionID: sessionId },
      properties: { sessionID: sessionId, outcome: 'failed' },
    }, directory);
  } finally {
    abortCtrl.inPrompt = false;
    if (onAbort) {
      abortCtrl.signal.removeEventListener('abort', onAbort);
    }
    const isCurrentTurn = host.activeTurns.get(sessionId) === abortCtrl;
    if (isCurrentTurn) {
      host.stopChildTailsForParent(sessionId, session?.outcome === 'failed' ? 'failed' : 'succeeded');
      host.activeTurns.delete(sessionId);
      if (session?.time) delete session.time.busy;
      // A finished turn cannot still be waiting on the user: a prompt left over
      // would show forever and then 404 when answered. `cancelled` is the only
      // honest answer for a request nobody can act on any more.
      host.cancelPermissions(sessionId);
      host.cancelQuestions(sessionId);
      // Do NOT close acpSession! Keep ACP session alive across turns for conversation memory!
      if (!abortCtrl.signal.aborted && !abortCtrl.superseded) {
        const queue = host.pendingTurns.get(sessionId);
        if (queue && queue.length > 0) {
          const nextTurn = queue.shift();
          if (queue.length === 0) host.pendingTurns.delete(sessionId);
          if (nextTurn) {
            deliverAndExecuteTurn(host, sessionId, session, nextTurn.userMsg, nextTurn.promptData, nextTurn.directory);
          }
        }
      }
    }
  }
}
