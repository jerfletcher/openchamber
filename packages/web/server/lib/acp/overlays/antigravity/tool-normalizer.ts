import type { DynamicRecord } from '../../core/acp-overlay.js';
import { normalizeSubagentInput } from './subagent-resolver.js';

export function normalizeToolName(rawName: string, _rawKind?: string): string {
  if (rawName === 'invoke_subagent' || rawName === 'subagent') return 'subagent';
  return rawName;
}

export function isSubagentTool(toolName: string): boolean {
  return toolName === 'invoke_subagent' || toolName === 'subagent';
}

export function normalizeToolInput(toolName: string, rawInput: DynamicRecord): DynamicRecord {
  if (isSubagentTool(toolName)) return normalizeSubagentInput(rawInput);
  return rawInput;
}
