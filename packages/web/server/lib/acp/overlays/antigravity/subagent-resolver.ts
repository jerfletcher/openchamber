import type { DynamicRecord } from '../../core/acp-overlay.js';

export interface SubagentResolverContext {
  getGeminiDb: () => unknown | null;
}

export function normalizeSubagentInput(input: DynamicRecord): DynamicRecord {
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

export function extractSubagentConversationId(update: DynamicRecord, outputText: string): string | undefined {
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

export function findUnlinkedSubagentConversationId(ctx: SubagentResolverContext, session: DynamicRecord, toolPart: DynamicRecord): string | undefined {
  const parentConvId =
    (typeof session?.geminiConvId === 'string' && session.geminiConvId.trim())
    || (typeof session?.acpSessionId === 'string' && session.acpSessionId.trim())
    || '';
  if (!parentConvId) return undefined;

  const db = ctx.getGeminiDb();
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
    const rows = (db as any).prepare(`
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

    const createdMs = typeof (toolPart as any)?.time?.created === 'number' ? (toolPart as any).time.created : 0;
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