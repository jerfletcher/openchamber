import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeSubagentInput, extractSubagentConversationId } from './subagent-resolver.js';

type DynamicRecord = Record<string, any>;

export function getTranscriptPath(convId: string): string | null {
  const cleanConvId = (convId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  if (!cleanConvId) return null;
  return path.join(process.env.HOME || os.homedir(), '.gemini', 'antigravity-cli', 'brain', cleanConvId, '.system_generated', 'logs', 'transcript.jsonl');
}

export interface TranscriptParserHost {
  getDefaultModelId: (agentId: string) => string;
}

export function loadTranscriptMessages(convId: string, sessionId: string, host: TranscriptParserHost): DynamicRecord[] {
  const cleanConvId = (convId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  const transcriptPath = getTranscriptPath(cleanConvId);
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
            model: { id: host.getDefaultModelId('antigravity'), providerID: 'antigravity' },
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
