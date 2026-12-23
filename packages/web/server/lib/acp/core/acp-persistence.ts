import fs from 'node:fs';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Bridge session objects carry dynamic OpenChamber/ACP wire shapes.
type DynamicRecord = Record<string, any>;

export const normalizeAcpVariant = (value: unknown): string | null => (
  typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
);

export const MAX_PERSISTED_TOOL_OUTPUT_CHARS = 32 * 1024;
export const SAVE_DEBOUNCE_MS = 250;
export const BACKUP_SIZE_THRESHOLD_BYTES = 20 * 1024 * 1024;

export interface FlushableBridge {
  flushToDiskSync(): void;
}

const dirtyBridges = new Set<FlushableBridge>();
let exitFlushRegistered = false;

export function registerDirtyBridge(bridge: FlushableBridge): void {
  dirtyBridges.add(bridge);
  if (!exitFlushRegistered) {
    exitFlushRegistered = true;
    process.on('exit', () => {
      for (const b of Array.from(dirtyBridges)) {
        b.flushToDiskSync();
      }
    });
  }
}

export function unregisterDirtyBridge(bridge: FlushableBridge): void {
  dirtyBridges.delete(bridge);
}

export function truncatePersistedText(text: string, maxChars = MAX_PERSISTED_TOOL_OUTPUT_CHARS): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n...[truncated ${text.length - maxChars} chars for disk persistence]`;
}

export function compactToolPartForDisk(part: DynamicRecord): DynamicRecord {
  const out: DynamicRecord = { ...part };
  if (!out.state || typeof out.state !== 'object') return out;
  const st: DynamicRecord = { ...(out.state as DynamicRecord) };

  if (st.metadata && typeof st.metadata === 'object' && !Array.isArray(st.metadata)) {
    const md: DynamicRecord = { ...(st.metadata as DynamicRecord) };
    if (out.rawInput !== undefined && md.rawInput !== undefined) {
      delete md.rawInput;
    }
    if (md.diffs !== undefined || md.filediff !== undefined) {
      delete md.filediff;
      delete md.diffs;
      if (typeof st.output === 'string' && st.output.trim().length > 0) {
        delete md.diff;
      } else if (typeof md.diff === 'string') {
        md.diff = truncatePersistedText(md.diff);
      }
    }
    if (Object.keys(md).length > 0) {
      st.metadata = md;
    } else {
      delete st.metadata;
    }
  }

  if (typeof st.output === 'string' && st.output.length > 0 && Array.isArray(st.content)) {
    const joined = st.content
      .map((item: unknown) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object') {
          const rec = item as DynamicRecord;
          if (rec.content && typeof rec.content === 'object' && typeof rec.content.text === 'string') {
            return rec.content.text;
          }
          if (typeof rec.text === 'string') return rec.text;
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
    if (!joined || joined.trim() === st.output.trim() || st.output.includes(joined.trim())) {
      delete st.content;
    }
  }

  if (st.input !== undefined && out.rawInput !== undefined) {
    try {
      if (JSON.stringify(out.rawInput) === JSON.stringify(st.input)) {
        delete out.rawInput;
      }
    } catch {
      // Ignore non-serializable inputs
    }
  }

  if (typeof st.output === 'string') {
    st.output = truncatePersistedText(st.output);
  }

  if (Array.isArray(st.content)) {
    st.content = st.content.map((item: unknown) => {
      if (!item || typeof item !== 'object') return item;
      const rec = item as DynamicRecord;
      if (typeof rec.text === 'string' && rec.text.length > MAX_PERSISTED_TOOL_OUTPUT_CHARS) {
        return { ...rec, text: truncatePersistedText(rec.text) };
      }
      if (rec.content && typeof rec.content === 'object' && typeof rec.content.text === 'string' && rec.content.text.length > MAX_PERSISTED_TOOL_OUTPUT_CHARS) {
        return { ...rec, content: { ...rec.content, text: truncatePersistedText(rec.content.text) } };
      }
      return item;
    });
  }

  out.state = st;
  return out;
}

export function serializeSessionForDisk(session: DynamicRecord): DynamicRecord {
  if (!Array.isArray(session.messages) || session.messages.length === 0) {
    return session;
  }
  let changedAnyMsg = false;
  const messages = session.messages.map((msg: unknown) => {
    if (!msg || typeof msg !== 'object') return msg;
    const m = msg as DynamicRecord;
    const field = Array.isArray(m.content) ? 'content' : (Array.isArray(m.parts) ? 'parts' : null);
    if (!field) return msg;
    const list = m[field] as unknown[];
    let changed = false;
    const nextList = list.map((item: unknown) => {
      if (item && typeof item === 'object' && (item as DynamicRecord).type === 'tool') {
        changed = true;
        return compactToolPartForDisk(item as DynamicRecord);
      }
      return item;
    });
    if (!changed) return msg;
    changedAnyMsg = true;
    return { ...m, [field]: nextList };
  });
  return changedAnyMsg ? { ...session, messages } : session;
}

export function sanitizeSession(
  session: DynamicRecord | null,
  getDefaultModelId: (agentId: string) => string,
  fallbackAgentId?: string,
): DynamicRecord | null {
  if (!session || !Array.isArray(session.messages)) return session;
  const effectiveAgent = session.agent || fallbackAgentId;
  const sessionModel = session.model || (effectiveAgent ? { id: getDefaultModelId(effectiveAgent), providerID: effectiveAgent } : null);
  const sessionAgent = effectiveAgent;
  for (const msg of session.messages) {
    if (!msg) continue;
    if (msg.type === 'assistant') {
      if (!msg.role) msg.role = 'assistant';
      if (!msg.agent) msg.agent = sessionAgent;
      if (!msg.model && sessionModel) msg.model = sessionModel;
      if (!msg.providerID && msg.model?.providerID) msg.providerID = msg.model.providerID;
      if (!msg.modelID && msg.model?.id) msg.modelID = msg.model.id;
      if (msg.cost === undefined) msg.cost = 0;
      if (!msg.tokens) msg.tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
      if (!msg.time) msg.time = { created: Date.now() };
      if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (!part) continue;
          if (part.type === 'thought') {
            part.type = 'reasoning';
            if (!part.time) {
              part.time = { created: msg.time.created, completed: msg.time.completed || msg.time.created };
            }
          }
          if (part.type === 'tool') {
            if (!part.id && part.callID) part.id = part.callID;
            if (!part.callID && part.id) part.callID = part.id;
            if (!part.name && part.tool) part.name = part.tool;
            if (!part.tool && part.name) part.tool = part.name;
            if (!part.name) { part.name = 'tool'; part.tool = 'tool'; }
            if (!part.time) {
              const start = part.state?.time?.start || msg.time?.created || Date.now();
              part.time = { created: start, ran: start, completed: msg.time?.completed || start };
            }
            if (part.executed === undefined) part.executed = true;
            if (!part.state) {
              part.state = { status: 'completed', input: part.args || {}, content: [{ type: 'text', text: '' }] };
            }
            if (part.state.status === 'running' && msg.time?.completed) {
              part.state.status = 'completed';
            }
            if (!part.state.content) {
              part.state.content = [{ type: 'text', text: part.state.output || '' }];
            }
          }
        }
      }
    } else if (msg.type === 'user') {
      if (!msg.role) msg.role = 'user';
      if (!msg.text && Array.isArray(msg.content) && msg.content[0]?.text) {
        msg.text = msg.content[0].text;
      }
      if (typeof msg.text !== 'string') msg.text = '';
      if (!msg.time) msg.time = { created: Date.now() };
      if (!Array.isArray(msg.content)) {
        msg.content = [{ type: 'text', text: msg.text }];
      }
    }
  }
  return session;
}

export function loadSessionsFromDisk(
  storageFile: string,
  sessions: Map<string, DynamicRecord>,
  getDefaultModelId: (agentId: string) => string,
  fallbackAgentId?: string,
): void {
  try {
    if (fs.existsSync(storageFile)) {
      const raw = fs.readFileSync(storageFile, 'utf8');
      const data = JSON.parse(raw) as unknown;
      if (Array.isArray(data)) {
        for (const s of data) {
          if (s && typeof s === 'object' && typeof (s as DynamicRecord).id === 'string') {
            const record = s as DynamicRecord;
            if (record.time && typeof record.time === 'object') {
              const time = record.time as DynamicRecord;
              if (time.idle !== undefined && time.viewed === undefined) {
                time.viewed = time.idle;
              }
            }
            sanitizeSession(record, getDefaultModelId, fallbackAgentId);
            sessions.set(record.id, record);
          }
        }
      }
    }
  } catch (err) {
    console.warn('[acp-bridge] Failed to load sessions from disk:', err instanceof Error ? err.message : String(err));
  }
}

export function loadDeletedHistoricalIds(deletedHistoricalFile: string): Set<string> {
  try {
    if (fs.existsSync(deletedHistoricalFile)) {
      const raw = fs.readFileSync(deletedHistoricalFile, 'utf8');
      const list = JSON.parse(raw);
      if (Array.isArray(list)) {
        return new Set(list.filter((id): id is string => typeof id === 'string'));
      }
    }
  } catch (e) {
    console.warn('[acp-bridge] Error loading deleted historical IDs:', e instanceof Error ? e.message : e);
  }
  return new Set();
}

export function saveDeletedHistoricalIds(dataDir: string, deletedHistoricalFile: string, ids: Set<string>): void {
  try {
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
    fs.writeFileSync(deletedHistoricalFile, JSON.stringify(Array.from(ids), null, 2), 'utf8');
  } catch (e) {
    console.warn('[acp-bridge] Error saving deleted historical IDs:', e instanceof Error ? e.message : String(e));
  }
}

export function makeBackupPath(storageFile: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return `${storageFile}.bak-${stamp}`;
}

export function serializeSessionsPayload(sessions: Map<string, DynamicRecord>): string {
  const data = Array.from(sessions.values())
    .filter((s) => !s.isHistoricalGemini && !s.isHistoricalSession)
    .map((s) => serializeSessionForDisk(s));
  return JSON.stringify(data);
}
