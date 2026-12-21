import { expect, test } from 'bun:test';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { ToolPart } from '@/lib/opencode/model';
import { installDom } from '../testing/dom';

test('respects default tool expansion settings and user collapse overrides', async () => {
    const dom = installDom();
    const { ParityProviders } = await import('../testing/ParityProviders');
    const { IslandHub } = await import('../islandHub');
    const { createExpandableToolRow, useNativeToolRowsEnvironment } = await import('./index');
    const host = document.createElement('div');
    document.body.append(host);
    const hub = new IslandHub();
    let capturedToolRows: ReturnType<typeof useNativeToolRowsEnvironment> | undefined;

    const Probe = () => {
        capturedToolRows = useNativeToolRowsEnvironment('ses_1', '/repo');
        return null;
    };

    const root = createRoot(host);
    await act(async () => {
        root.render(
            <ParityProviders sessionId="ses_1" directory="/repo">
                <Probe />
            </ParityProviders>,
        );
    });

    try {
        const context = {
            islands: hub,
            overlays: hub,
            i18n: { t: (k: string) => k, locale: 'en' } as any,
            device: { isMobile: false, hasTouchInput: false, isDesktop: true } as any,
            directory: '/repo',
            sessionId: 'ses_test',
            settings: { showToolFileIcons: true, expandEditsByDefault: true },
            toolRows: capturedToolRows,
        };
        const part: ToolPart = {
            id: 'tool-default-open',
            sessionID: 'ses_test',
            messageID: 'msg-default-open',
            type: 'tool',
            callID: 'call-default-open',
            tool: 'edit',
            state: {
                status: 'completed',
                input: { path: 'src/default-open.ts' },
                output: 'ok',
                metadata: {},
                time: { start: 1, end: 2 },
            },
        };
        const view = createExpandableToolRow({ part, animateTailText: false }, context);
        const container = document.createElement('div');
        container.append(view.element);
        document.body.append(container);
        await act(async () => hub.commit());

        expect(view.element.lastElementChild?.getAttribute('aria-hidden')).toBe('false');

        const header = view.element.querySelector<HTMLElement>('[role="button"]')!;
        await act(async () => header.click());
        expect(view.element.lastElementChild?.getAttribute('aria-hidden')).toBe('true');

        // Re-rendering without changing the part keeps the user's collapse override
        view.update({ part, animateTailText: false }, context);
        expect(view.element.lastElementChild?.getAttribute('aria-hidden')).toBe('true');

        view.dispose();
        container.remove();
    } finally {
        await act(async () => { root.unmount(); });
        host.remove();
        await dom.restore();
    }
});
