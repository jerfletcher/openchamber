import { z } from "zod"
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

// An ACP agent's `session/request_permission`, forwarded by the server. The
// agent blocks on the answer, so the prompt is announced as its own event.
const acpPermissionOptionSchema = z.object({
  optionId: z.string().min(1),
  name: z.string(),
  kind: z.string(),
  consent: z.boolean().optional(),
})

const acpToolCallSchema = z.object({
  toolCallId: z.string().optional(),
  title: z.string().optional(),
  name: z.string().optional(),
  kind: z.string().optional(),
  status: z.string().optional(),
  rawInput: z.unknown().optional(),
  locations: z.array(z.object({ path: z.string().optional(), line: z.number().nullable().optional() })).optional(),
  content: z.array(z.unknown()).optional(),
})

const openchamberAcpPermissionAskedSchema = z.object({
  type: z.literal("openchamber:acp-permission-asked"),
  properties: z.object({
    sessionID: z.string().min(1),
    requestId: z.string().min(1),
    directory: z.string().min(1).nullable().catch(null),
    title: z.string().catch(""),
    agent: z.string().catch(""),
    toolCall: acpToolCallSchema.catch({}),
    // An agent that offers no usable option still blocks; the prompt then shows
    // only its dismiss action, which answers `cancelled`.
    options: z.array(acpPermissionOptionSchema).catch([]),
  }),
})

const openchamberAcpPermissionSettledSchema = z.object({
  type: z.literal("openchamber:acp-permission-settled"),
  properties: z.object({
    sessionID: z.string().min(1),
    requestId: z.string().min(1),
    acpSessionId: z.string().catch(""),
    outcome: z.enum(["selected", "cancelled"]).catch("cancelled"),
    optionId: z.string().optional(),
  }),
})

const acpPlanEntrySchema = z.object({
  content: z.string(),
  priority: z.string().optional(),
  status: z.string().optional(),
})

const openchamberAcpPlanSchema = z.object({
  type: z.literal("openchamber:acp-plan"),
  properties: z.object({
    sessionID: z.string().min(1),
    entries: z.array(acpPlanEntrySchema).catch([]),
  }),
})

const openchamberAcpModeSchema = z.object({
  type: z.literal("openchamber:acp-mode"),
  properties: z.object({
    sessionID: z.string().min(1),
    modeId: z.string().catch(""),
  }),
})

const acpConfigOptionValueSchema = z.object({
  value: z.string(),
  name: z.string(),
  description: z.string().optional(),
})

const acpConfigOptionSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string().catch("select"),
  category: z.string().optional(),
  currentValue: z.string().nullable().catch(null),
  options: z.array(acpConfigOptionValueSchema).optional(),
})

const acpNamedItemSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
})

const openchamberAcpConfigOptionsSchema = z.object({
  type: z.literal("openchamber:acp-config-options"),
  properties: z.object({
    sessionID: z.string().min(1),
    configOptions: z.array(acpConfigOptionSchema).catch([]),
    currentModeId: z.string().nullable().optional(),
    currentModelId: z.string().nullable().optional(),
    availableModels: z.array(acpNamedItemSchema).optional(),
    availableModes: z.array(acpNamedItemSchema).optional(),
  }),
})

const acpCommandSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  input: z.record(z.string(), z.unknown()).optional(),
})

const openchamberAcpCommandsSchema = z.object({
  type: z.literal("openchamber:acp-commands"),
  properties: z.object({
    sessionID: z.string().min(1),
    availableCommands: z.array(acpCommandSchema).catch([]),
  }),
})

export function translateAcpOpenchamberEvent(type: string, payload: unknown): AcpSyncEvent | null {
  switch (type) {
    case "openchamber:acp-permission-asked": {
      const parsed = openchamberAcpPermissionAskedSchema.safeParse(payload)
      if (!parsed.success) return null
      const { toolCall, options, ...rest } = parsed.data.properties
      // SAFETY: the schema above validated every field of the forwarded prompt.
      return {
        type: "openchamber.acp-permission-asked",
        properties: { ...rest, toolCall: toolCall as AcpToolCall, options: options as AcpPermissionOption[] },
      }
    }
    case "openchamber:acp-permission-settled": {
      const parsed = openchamberAcpPermissionSettledSchema.safeParse(payload)
      return parsed.success ? { type: "openchamber.acp-permission-settled", properties: parsed.data.properties } : null
    }
    case "openchamber:acp-plan": {
      const parsed = openchamberAcpPlanSchema.safeParse(payload)
      return parsed.success ? { type: "openchamber.acp-plan", properties: parsed.data.properties } : null
    }
    case "openchamber:acp-mode": {
      const parsed = openchamberAcpModeSchema.safeParse(payload)
      return parsed.success ? { type: "openchamber.acp-mode", properties: parsed.data.properties } : null
    }
    case "openchamber:acp-config-options": {
      const parsed = openchamberAcpConfigOptionsSchema.safeParse(payload)
      return parsed.success ? { type: "openchamber.acp-config-options", properties: parsed.data.properties } : null
    }
    case "openchamber:acp-commands": {
      const parsed = openchamberAcpCommandsSchema.safeParse(payload)
      return parsed.success ? { type: "openchamber.acp-commands", properties: parsed.data.properties } : null
    }
    default:
      return null
  }
}
