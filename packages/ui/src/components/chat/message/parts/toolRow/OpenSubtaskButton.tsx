import React from 'react';
import { cn } from '@/lib/utils';
import { Icon } from '@/components/icon/Icon';
import { HoverTooltip } from '@/components/ui/row-tooltip';
import { useI18n } from '@/lib/i18n';
import { useRuntimeAPIs } from '@/hooks/useRuntimeAPIs';
import { useUIStore } from '@/stores/useUIStore';
import { subtaskAgentLabel, useOpenSubtask } from './useOpenSubtask';

export const OpenSubtaskButton: React.FC<{
    sessionId: string;
    agent: string | undefined;
    isMobile: boolean;
}> = ({ sessionId, agent, isMobile }) => {
    const { t } = useI18n();
    const runtime = useRuntimeAPIs();
    const openSubtask = useOpenSubtask();
    const agentLabel = subtaskAgentLabel(agent);
    const label = t('chat.toolPart.openSubtask', { type: agentLabel });

    const handleOpen = (event: React.MouseEvent) => {
        event.stopPropagation();
        openSubtask(sessionId, agentLabel, isMobile);
    };

    const swarmLabel = 'Open in Swarm Split View';
    const showSwarm = !isMobile && !runtime?.runtime.isVSCode;

    return (
        <>
            {showSwarm && (
                <HoverTooltip label={swarmLabel}>
                    <button
                        type="button"
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={(event) => {
                            event.stopPropagation();
                            useUIStore.getState().openTiledSwarmWithPin(sessionId);
                        }}
                        className={cn(
                            'oc-row-icon-button flex-shrink-0 inline-flex h-4 w-4 items-center justify-center rounded transition-opacity',
                            'opacity-60 hover:opacity-100 focus-visible:opacity-100',
                        )}
                        style={{ color: 'var(--tools-icon)' }}
                        aria-label={swarmLabel}
                    >
                        <Icon name="layout" className="h-3 w-3" />
                    </button>
                </HoverTooltip>
            )}
            <HoverTooltip label={label}>
                <button
                    type="button"
                    onPointerDown={(event) => event.stopPropagation()}
                    onClick={handleOpen}
                    className={cn(
                        'oc-row-icon-button flex-shrink-0 inline-flex h-4 w-4 items-center justify-center rounded transition-opacity',
                        'opacity-60 hover:opacity-100 focus-visible:opacity-100',
                    )}
                    style={{ color: 'var(--tools-icon)' }}
                    aria-label={label}
                >
                    <Icon name="external-link" className="h-3 w-3" />
                </button>
            </HoverTooltip>
        </>
    );
};
