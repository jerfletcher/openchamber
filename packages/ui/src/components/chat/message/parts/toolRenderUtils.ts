import { OPENCODE_TOOLS, isExplorationTool, isFileChangeTool, isSubagentTool, normalizeToolName, type ToolName } from '@/lib/opencode/tools';

const STANDALONE_TOOL_NAMES = new Set<string>([OPENCODE_TOOLS.subagent]);

export type ToolDefaultExpandSettings = {
    readonly expandCommandsByDefault?: boolean;
    readonly expandEditsByDefault?: boolean;
    readonly expandSubagentsByDefault?: boolean;
    readonly expandSearchesByDefault?: boolean;
};

const ACP_EDIT_KINDS = new Set(['edit', 'delete', 'move']);
const ACP_SEARCH_KINDS = new Set(['read', 'search']);

export const defaultToolExpanded = (
    toolName: ToolName,
    settings?: ToolDefaultExpandSettings | null,
    acpKind?: string | null,
): boolean => {
    if (!settings) return false;
    const normalizedKind = typeof acpKind === 'string' ? acpKind.trim().toLowerCase() : '';
    if (isFileChangeTool(toolName) || (normalizedKind && ACP_EDIT_KINDS.has(normalizedKind))) {
        return settings.expandEditsByDefault ?? false;
    }
    if (isSubagentTool(toolName)) {
        return settings.expandSubagentsByDefault ?? false;
    }
    if (isExplorationTool(toolName) || (normalizedKind && ACP_SEARCH_KINDS.has(normalizedKind))) {
        return settings.expandSearchesByDefault ?? false;
    }
    return settings.expandCommandsByDefault ?? false;
};

export const isExpandableTool = (toolName: ToolName): boolean => {
    return !isStaticTool(toolName);
};

export const isStandaloneTool = (toolName: ToolName): boolean => {
    return STANDALONE_TOOL_NAMES.has(normalizeToolName(toolName));
};

// Keep only tools with a direct in-app navigation destination compact. Every
// other tool uses ToolPart so custom, plugin, and MCP calls expose their input
// and output through the common expandable renderer.
export const isStaticTool = (toolName: ToolName): boolean => normalizeToolName(toolName) === OPENCODE_TOOLS.skill;
