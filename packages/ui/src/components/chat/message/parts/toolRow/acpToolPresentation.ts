import type { AcpToolMetadataContext } from '@/lib/toolHelpers';
import { getRelativePath } from './toolPaths';

const ACP_KIND_ICON_TOOL: Record<string, string> = {
    read: 'read',
    edit: 'edit',
    delete: 'edit',
    move: 'edit',
    search: 'search',
    execute: 'bash',
    think: 'reasoning',
    fetch: 'fetch',
};

export interface AcpToolPresentation {
    acpKind: string | undefined;
    acpContext: AcpToolMetadataContext | null;
    acpLocationDescription: string;
}

export function deriveAcpToolPresentation(
    part: unknown,
    metadata: Record<string, unknown> | undefined,
    currentDirectory: string | undefined,
): AcpToolPresentation {
    const partRecord = part as Record<string, unknown>;
    const acpKind = typeof partRecord.kind === 'string'
        ? partRecord.kind
        : typeof metadata?.kind === 'string'
            ? metadata.kind
            : undefined;
    const acpTitle = typeof partRecord.title === 'string'
        ? partRecord.title
        : typeof metadata?.title === 'string'
            ? metadata.title
            : undefined;
    const rawAcpLocations = Array.isArray(partRecord.locations)
        ? partRecord.locations
        : Array.isArray(metadata?.locations)
            ? metadata.locations
            : [];

    let acpLocationDescription = '';
    for (const loc of rawAcpLocations) {
        if (!loc || typeof loc !== 'object') continue;
        const locPath = (loc as { path?: unknown }).path;
        if (typeof locPath !== 'string' || !locPath.trim()) continue;
        const rel = getRelativePath(locPath, currentDirectory ?? '');
        const locLine = (loc as { line?: unknown }).line;
        acpLocationDescription = typeof locLine === 'number' && Number.isFinite(locLine) ? `${rel}:${locLine}` : rel;
        break;
    }

    return {
        acpKind,
        acpContext: acpKind || acpTitle ? { kind: acpKind, title: acpTitle } : null,
        acpLocationDescription,
    };
}

export function resolveAcpIconTool(rowTool: string, acpKind: string | undefined): string {
    return acpKind && rowTool === 'bash'
        ? (ACP_KIND_ICON_TOOL[acpKind.toLowerCase()] ?? rowTool)
        : rowTool;
}
