import type { AssistantMessage } from '@/lib/opencode/types';

/** ACP-specific defaults/fields for projected assistant messages (ACP messages may lack model/agent). */
export function acpAssistantFields(info: {
  agent?: string
  model?: { providerID?: string; id?: string; variant?: string } | null
}) {
  const acpNotices = (info as { acpNotices?: AssistantMessage["acpNotices"] }).acpNotices
  return {
    agent: info.agent ?? "antigravity",
    providerID: info.model?.providerID ?? "antigravity",
    modelID: info.model?.id ?? "gemini-3.8-flash",
    variant: info.model?.variant,
    acpNotices: Array.isArray(acpNotices) && acpNotices.length > 0 ? acpNotices : undefined,
  }
}
