import React from 'react';
import type { useI18n } from '@/lib/i18n';
import { toast } from '@/components/ui';
import { loadAcpAgents, useAcpAgentIds } from '@/lib/acp/acp-agent-registry';
import {
    fetchAcpSessionConfig,
    getAcpConfigOption,
    updateAcpConfigOption,
    updateAcpSessionMode,
    useAcpSessionConfig,
} from '@/sync/acp-config';

interface UseAcpComposerControlsParams {
    sessionId: string | null | undefined;
    currentProviderId: string | null | undefined;
    currentAgentName: string | null | undefined;
    t: ReturnType<typeof useI18n>['t'];
}

export function useAcpComposerControls({
    sessionId,
    currentProviderId,
    currentAgentName,
    t,
}: UseAcpComposerControlsParams) {
    const acpAgentIds = useAcpAgentIds();

    React.useEffect(() => {
        void loadAcpAgents();
    }, []);

    const acpConfig = useAcpSessionConfig(sessionId ?? null);
    const isAcpSession = (Boolean(currentProviderId) && acpAgentIds.has(currentProviderId as string))
        || (Boolean(currentAgentName) && acpAgentIds.has(currentAgentName as string))
        || Boolean(acpConfig?.loaded);

    React.useEffect(() => {
        if (!sessionId || !isAcpSession) return;
        void fetchAcpSessionConfig(sessionId);
    }, [isAcpSession, sessionId]);

    const acpModeOption = React.useMemo(() => getAcpConfigOption(acpConfig, 'mode'), [acpConfig]);
    const acpModeOptions = React.useMemo(() => {
        if (acpModeOption?.options && acpModeOption.options.length > 0) {
            return acpModeOption.options.map((opt) => ({
                id: opt.value,
                name: opt.name,
                description: opt.description,
            }));
        }
        if (acpConfig?.availableModes && acpConfig.availableModes.length > 0) {
            return acpConfig.availableModes.map((mode) => ({
                id: mode.id,
                name: mode.name,
                description: mode.description,
            }));
        }
        return [];
    }, [acpConfig?.availableModes, acpModeOption?.options]);

    const currentAcpModeId = acpModeOption?.currentValue
        ?? acpConfig?.currentModeId
        ?? acpModeOptions[0]?.id
        ?? null;

    const handleSelectAcpMode = React.useCallback((modeId: string) => {
        if (!sessionId) {
            toast.error(t('chat.chatInput.toast.openSessionFirst'));
            return;
        }
        const update = acpModeOption
            ? updateAcpConfigOption(sessionId, 'mode', modeId)
            : updateAcpSessionMode(sessionId, modeId);
        void update.catch((error) => {
            const message = error instanceof Error ? error.message : t('chat.chatInput.toast.togglePermissionAutoAcceptFailed');
            toast.error(message);
        });
    }, [acpModeOption, sessionId, t]);

    const cycleAcpMode = React.useCallback((): boolean => {
        if (!isAcpSession || acpModeOptions.length === 0) return false;
        const currentIdx = acpModeOptions.findIndex((opt) => opt.id === currentAcpModeId);
        const nextOpt = acpModeOptions[(currentIdx + 1) % acpModeOptions.length];
        if (nextOpt) handleSelectAcpMode(nextOpt.id);
        return true;
    }, [acpModeOptions, currentAcpModeId, handleSelectAcpMode, isAcpSession]);

    const acpMode = React.useMemo(
        () => (isAcpSession && acpModeOptions.length > 0 ? {
            options: acpModeOptions,
            currentModeId: currentAcpModeId,
            onSelectMode: handleSelectAcpMode,
        } : null),
        [acpModeOptions, currentAcpModeId, handleSelectAcpMode, isAcpSession],
    );

    return {
        isAcpSession,
        acpMode,
        cycleAcpMode,
    };
}
