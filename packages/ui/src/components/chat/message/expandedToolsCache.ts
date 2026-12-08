const EXPANDED_TOOLS_CACHE_MAX = 4000;
const expandedToolsStateCache = new Map<string, Set<string>>();
const toolExpansionOverrides = new Map<string, Map<string, boolean>>();

export const readExpandedToolsCache = (messageId: string): Set<string> =>
    new Set(expandedToolsStateCache.get(messageId));

export const isToolExpandedInCache = (messageId: string, toolId: string): boolean =>
    expandedToolsStateCache.get(messageId)?.has(toolId) ?? false;

export const writeExpandedToolsCache = (messageId: string, value: Set<string>): void => {
    if (expandedToolsStateCache.size >= EXPANDED_TOOLS_CACHE_MAX && !expandedToolsStateCache.has(messageId)) {
        const oldest = expandedToolsStateCache.keys().next().value;
        if (oldest !== undefined) expandedToolsStateCache.delete(oldest);
    }
    expandedToolsStateCache.set(messageId, new Set(value));
};

export const readToolExpansionOverride = (messageId: string, toolId: string): boolean | undefined =>
    toolExpansionOverrides.get(messageId)?.get(toolId);

export const writeToolExpansionOverride = (messageId: string, toolId: string, expanded: boolean): void => {
    if (toolExpansionOverrides.size >= EXPANDED_TOOLS_CACHE_MAX && !toolExpansionOverrides.has(messageId)) {
        const oldest = toolExpansionOverrides.keys().next().value;
        if (oldest !== undefined) toolExpansionOverrides.delete(oldest);
    }
    let messageOverrides = toolExpansionOverrides.get(messageId);
    if (!messageOverrides) {
        messageOverrides = new Map<string, boolean>();
        toolExpansionOverrides.set(messageId, messageOverrides);
    }
    messageOverrides.set(toolId, expanded);
};
