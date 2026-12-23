import os from 'node:os';
import type { DatabaseSync } from 'node:sqlite';
import type { DynamicRecord } from '../../core/acp-overlay.js';

export interface HistoryHost {
  getGeminiDb: () => DatabaseSync | null;
  getDefaultModelId: (agentId: string) => string;
  isDeleted: (sessionId: string) => boolean;
  loadTranscriptMessages: (convId: string, sessionId: string) => DynamicRecord[];
  applyAutoTitle: (session: DynamicRecord | null, title: string, directory?: string) => boolean;
  sanitizeSession: (session: DynamicRecord | null) => DynamicRecord | null;
  sessions: Map<string, DynamicRecord>;
}

export function syncSessionTitleFromDb(session: DynamicRecord | null, host: HistoryHost, directory?: string): boolean {
  if (!session || session.customTitle === true) return false;
  if (session.agent && session.agent !== 'antigravity') return false;
  const candidateConvIds: string[] = [];
  const acpConvId = typeof session.acpSessionId === 'string' ? session.acpSessionId.trim() : '';
  const geminiConvId = typeof session.geminiConvId === 'string' ? session.geminiConvId.trim() : '';
  if (acpConvId) candidateConvIds.push(acpConvId);
  if (geminiConvId && geminiConvId !== acpConvId) candidateConvIds.push(geminiConvId);
  if (candidateConvIds.length === 0) return false;

  const db = host.getGeminiDb();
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
        return host.applyAutoTitle(session, dbTitle, directory);
      }
    }
    return false;
  } catch (e) {
    console.warn('[acp-bridge] Error syncing session title from Gemini DB:', e instanceof Error ? e.message : String(e));
    return false;
  }
}

export function listHistoricalSessions(host: HistoryHost): DynamicRecord[] {
  const db = host.getGeminiDb();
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
      if (host.isDeleted(sessionId) || host.isDeleted(convId)) {
        continue;
      }
      availableConvIds.add(convId);
    }

    const geminiConvToSessionId = new Map<string, string>();
    const geminiConvToSession = new Map<string, DynamicRecord>();
    for (const session of host.sessions.values()) {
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
      const ownedSession = host.sessions.get(sessionId) ?? geminiConvToSession.get(convId);
      if (ownedSession) {
        const dbTitle = typeof row.title === 'string' ? row.title.trim() : '';
        if (dbTitle && (!ownedSession.agent || ownedSession.agent === 'antigravity')) {
          host.applyAutoTitle(ownedSession, dbTitle);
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
          || host.sessions.has(resolvedParentId)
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
        model: { id: host.getDefaultModelId('antigravity'), providerID: 'antigravity' },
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


export function loadHistoricalSession(sessionId: string, host: HistoryHost): DynamicRecord | null {
  const rawConvId = sessionId.replace(/^ses_agy_/, '');
  const convId = rawConvId.replace(/[^a-zA-Z0-9_-]/g, '');
  if (!convId) return null;
  const db = host.getGeminiDb();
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
    const messages = host.loadTranscriptMessages(convId, sessionId);
    const resolvedDir = directory || (process.env.HOME || os.homedir());

    const session: DynamicRecord = {
      id: sessionId,
      title,
      directory: resolvedDir,
      location: { directory: resolvedDir },
      agent: 'antigravity',
      model: { id: host.getDefaultModelId('antigravity'), providerID: 'antigravity' },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      time: { created: lastMod, updated: lastMod, idle: lastMod, viewed: lastMod },
      geminiConvId: convId,
      isHistoricalGemini: true, isHistoricalSession: true,
      messages,
    };

    host.sanitizeSession(session);
    host.sessions.set(sessionId, session);
    return session;
  } catch (e) {
    console.warn(`[acp-bridge] Error loading historical session ${sessionId}:`, e instanceof Error ? e.message : String(e));
    return null;
  }
}


export function isHistoricalGeminiId(sessionId: unknown, host: HistoryHost): boolean {
  if (typeof sessionId !== 'string') return false;
  const convId = sessionId.replace(/^ses_agy_/, '');
  const db = host.getGeminiDb();
  if (!db) return false;
  try {
    const row = db.prepare('SELECT 1 FROM conversation_summaries WHERE conversation_id = ?').get(convId);
    return Boolean(row);
  } catch {
    return false;
  }
}