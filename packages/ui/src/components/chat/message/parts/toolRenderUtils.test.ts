import { describe, expect, test } from 'bun:test';

import { defaultToolExpanded, isExpandableTool, isStaticTool } from './toolRenderUtils';

describe('tool rendering classification', () => {
    test('keeps navigation tools compact', () => {
        expect(isStaticTool('read')).toBe(false);
        expect(isStaticTool('skill')).toBe(true);
        expect(isExpandableTool('read')).toBe(true);
        expect(isExpandableTool('skill')).toBe(false);
    });

    test('expands built-in tools without direct navigation', () => {
        expect(isExpandableTool('grep')).toBe(true);
        expect(isExpandableTool('webfetch')).toBe(true);
        expect(isExpandableTool('bash')).toBe(true);
        expect(isExpandableTool('plan_exit')).toBe(true);
    });

    test('expands custom and MCP tools', () => {
        expect(isExpandableTool('linear_list_issues')).toBe(true);
        expect(isExpandableTool('my-plugin_publish')).toBe(true);
        expect(isStaticTool('linear_list_issues')).toBe(false);
    });

    test('normalizes dotted and indexed tool names', () => {
        expect(isStaticTool('runtime.skill:2')).toBe(true);
        expect(isExpandableTool('runtime.custom_tool:2')).toBe(true);
    });

    test('maps tool names and ACP kinds to default expansion settings', () => {
        const allOff = {
            expandCommandsByDefault: false,
            expandEditsByDefault: false,
            expandSubagentsByDefault: false,
            expandSearchesByDefault: false,
        };
        expect(defaultToolExpanded('bash', undefined)).toBe(false);
        expect(defaultToolExpanded('bash', { ...allOff, expandCommandsByDefault: true })).toBe(true);
        expect(defaultToolExpanded('edit', { ...allOff, expandEditsByDefault: true })).toBe(true);
        expect(defaultToolExpanded('write', { ...allOff, expandEditsByDefault: true })).toBe(true);
        expect(defaultToolExpanded('patch', { ...allOff, expandEditsByDefault: true })).toBe(true);
        expect(defaultToolExpanded('subagent', { ...allOff, expandSubagentsByDefault: true })).toBe(true);
        expect(defaultToolExpanded('read', { ...allOff, expandSearchesByDefault: true })).toBe(true);
        expect(defaultToolExpanded('grep', { ...allOff, expandSearchesByDefault: true })).toBe(true);
        expect(defaultToolExpanded('glob', { ...allOff, expandSearchesByDefault: true })).toBe(true);
        // ACP tools often carry tool='bash' with a semantic kind
        expect(defaultToolExpanded('bash', { ...allOff, expandEditsByDefault: true }, 'edit')).toBe(true);
        expect(defaultToolExpanded('bash', { ...allOff, expandCommandsByDefault: true }, 'edit')).toBe(false);
        expect(defaultToolExpanded('bash', { ...allOff, expandSearchesByDefault: true }, 'read')).toBe(true);
        expect(defaultToolExpanded('bash', { ...allOff, expandCommandsByDefault: true }, 'read')).toBe(false);
    });
});
