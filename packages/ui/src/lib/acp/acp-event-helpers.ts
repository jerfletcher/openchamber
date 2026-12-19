import type {
  AcpCommandInfo,
  AcpConfigOption,
  AcpModeInfo,
  AcpModelInfo,
  AcpPermissionOption,
  AcpPlanEntry,
  AcpToolCall,
} from "@/lib/acp/types"

/** An ACP permission prompt, as the server forwards it to the UI. */
export type AcpPermissionAskedProperties = {
  sessionID: string
  requestId: string
  directory: string | null
  title: string
  agent: string
  toolCall: AcpToolCall
  options: AcpPermissionOption[]
}

/** How that prompt ended: a chosen option, or `cancelled` (dismissed or turn stopped). */
export type AcpPermissionSettledProperties = {
  sessionID: string
  requestId: string
  acpSessionId: string
  outcome: "selected" | "cancelled"
  optionId?: string
}

export type AcpSyncEvent =
  /**
   * An ACP agent raised `session/request_permission`: it is blocked until the
   * user answers. Issued by OpenChamber (no OpenCode event exists for it).
   */
  | { type: "openchamber.acp-permission-asked"; properties: AcpPermissionAskedProperties }
  /** That prompt was answered, dismissed, or cancelled with its turn. */
  | { type: "openchamber.acp-permission-settled"; properties: AcpPermissionSettledProperties }
  | { type: "openchamber.acp-plan"; properties: { sessionID: string; entries: AcpPlanEntry[] } }
  | { type: "openchamber.acp-mode"; properties: { sessionID: string; modeId: string } }
  | {
      type: "openchamber.acp-config-options"
      properties: {
        sessionID: string
        configOptions: AcpConfigOption[]
        currentModeId?: string | null
        currentModelId?: string | null
        availableModels?: AcpModelInfo[]
        availableModes?: AcpModeInfo[]
      }
    }
  | { type: "openchamber.acp-commands"; properties: { sessionID: string; availableCommands: AcpCommandInfo[] } }
