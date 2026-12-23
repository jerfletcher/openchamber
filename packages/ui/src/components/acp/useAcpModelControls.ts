import React from 'react';
import { getAcpAgentLabel, loadAcpAgents, useAcpAgentIds } from '@/lib/acp/acp-agent-registry';
import {
    fetchAcpSessionConfig,
    getAcpConfigOption,
    updateAcpConfigOption,
    updateAcpSessionModel,
    useAcpSessionConfig,
} from '@/sync/acp-config';
import { useSessionUIStore } from '@/sync/session-ui-store';

/**
 * ACP-specific model-picker behaviour for `ModelControls`.
 * Kept out of the upstream component so merges only touch a few call sites.
 */

interface ProviderLike {
    id: string;
    name?: string;
    models: Array<{ id: string; name?: string; variants?: unknown }>;
}

interface Params<P extends ProviderLike> {
    providers: P[];
    currentAgentName: string | null | undefined;
    hasSelection: boolean;
    controlledSessionId: string | null | undefined;
}

export function useAcpModelControls<P extends ProviderLike>({ providers, currentAgentName, hasSelection, controlledSessionId }: Params<P>) {
    const acpAgentIds = useAcpAgentIds();

    React.useEffect(() => {
        void loadAcpAgents();
    }, []);

    // Controlled selections never restore from the main session or its history.
    const currentSessionId = useSessionUIStore((s) => hasSelection ? null : s.currentSessionId);
    const acpSessionId = hasSelection ? controlledSessionId ?? null : currentSessionId;
    const acpConfig = useAcpSessionConfig(acpSessionId);

    const dedicatedAgentProviderId = React.useMemo(() => {
        if (!currentAgentName) return null;
        if (acpAgentIds.has(currentAgentName)) return currentAgentName;
        const match = providers.find((p) => p.id === currentAgentName);
        return match ? match.id : null;
    }, [acpAgentIds, currentAgentName, providers]);
    const isAcpAgent = Boolean(dedicatedAgentProviderId) || Boolean(acpConfig?.loaded);

    React.useEffect(() => {
        if (!acpSessionId || !isAcpAgent) return;
        void fetchAcpSessionConfig(acpSessionId);
    }, [acpSessionId, isAcpAgent]);

    const acpModelOption = React.useMemo(() => getAcpConfigOption(acpConfig, 'model'), [acpConfig]);
    const acpThoughtOption = React.useMemo(() => getAcpConfigOption(acpConfig, 'thought_level'), [acpConfig]);
    const acpThoughtValues = React.useMemo(
        () => acpThoughtOption?.options?.map((opt) => opt.value).filter(Boolean) ?? [],
        [acpThoughtOption?.options],
    );

    const effectiveProviders = React.useMemo<P[]>(() => {
        const baseProviders = (() => {
            if (dedicatedAgentProviderId) {
                const matched = providers.filter((p) => p.id === dedicatedAgentProviderId);
                if (matched.length > 0) return matched;
            }
            // Keep ACP-only providers out of normal OpenCode agents' model pickers.
            return providers.filter((p) => !acpAgentIds.has(p.id));
        })();

        if (!isAcpAgent || !acpConfig) return baseProviders;

        const liveModelsSource = acpModelOption?.options && acpModelOption.options.length > 0
            ? acpModelOption.options.map((opt) => ({ id: opt.value, name: opt.name }))
            : acpConfig.availableModels;

        if (!liveModelsSource || liveModelsSource.length === 0) return baseProviders;

        const targetId = dedicatedAgentProviderId || currentAgentName || 'acp';
        const existingProvider = baseProviders.find((p) => p.id === targetId);
        const existingById = new Map((existingProvider?.models ?? []).map((m) => [m.id, m]));
        const thoughtVariants = acpThoughtValues.length > 0
            ? Object.fromEntries(acpThoughtValues.map((v) => [v, {}]))
            : undefined;

        const mergedModels = liveModelsSource.map((live) => {
            const existing = existingById.get(live.id);
            return {
                ...(existing ?? {}),
                id: live.id,
                name: live.name || existing?.name || live.id,
                variants: existing?.variants ?? thoughtVariants,
            };
        });

        if (existingProvider) {
            return baseProviders.map((p) => (p.id === targetId ? { ...p, models: mergedModels } : p));
        }
        const label = getAcpAgentLabel(targetId) ?? targetId;
        return [
            { id: targetId, name: label, models: mergedModels } as unknown as P,
            ...baseProviders,
        ];
    }, [acpAgentIds, acpConfig, acpModelOption?.options, acpThoughtValues, currentAgentName, dedicatedAgentProviderId, isAcpAgent, providers]);

    /** Scope favourite/recent lists so ACP and OpenCode models never mix. */
    const scopeModelList = React.useCallback(<M extends { providerID: string }>(list: M[]): M[] => (
        dedicatedAgentProviderId
            ? list.filter((m) => m.providerID === dedicatedAgentProviderId)
            : list.filter((m) => !acpAgentIds.has(m.providerID))
    ), [acpAgentIds, dedicatedAgentProviderId]);

    /** Push a picked thought-level variant to the ACP session. */
    const syncVariantPick = (variant: string | undefined | null) => {
        if (isAcpAgent && acpSessionId && variant && acpThoughtOption) {
            void updateAcpConfigOption(acpSessionId, 'thought_level', variant).catch((err) => {
                console.warn('[acp] Failed to update thought_level:', err);
            });
        }
    };

    /** Push a picked model to the ACP session. */
    const syncModelPick = (pickedSessionId: string | null | undefined, providerId: string, modelId: string) => {
        if (isAcpAgent && pickedSessionId && (!dedicatedAgentProviderId || providerId === dedicatedAgentProviderId)) {
            const applyRemote = acpModelOption
                ? updateAcpConfigOption(pickedSessionId, 'model', modelId)
                : updateAcpSessionModel(pickedSessionId, modelId);
            void applyRemote.catch((err) => {
                console.warn('[acp] Failed to update model:', err);
            });
        }
    };

    /** When an ACP agent is picked, returns the provider/model to switch to (or null). */
    const resolveAgentDefaultModel = React.useCallback((
        agentName: string,
        currentProviderId: string | null | undefined,
        agents: Array<{ name: string; model?: { id?: string; modelID?: string } | null }>,
    ): { providerId: string; modelId: string } | null => {
        const dedicatedProvider = providers.find((p) => p.id === agentName);
        const targetProviderId = dedicatedProvider?.id || (acpAgentIds.has(agentName) ? agentName : null);
        if (!targetProviderId || currentProviderId === targetProviderId) return null;
        const agentDef = agents.find((a) => a.name === agentName);
        const modelId = agentDef?.model?.id
            || agentDef?.model?.modelID
            || dedicatedProvider?.models?.[0]?.id
            || '';
        return modelId ? { providerId: targetProviderId, modelId } : null;
    }, [acpAgentIds, providers]);

    return {
        isAcpAgent,
        currentSessionId,
        acpThoughtValues,
        effectiveProviders,
        scopeModelList,
        syncVariantPick,
        syncModelPick,
        resolveAgentDefaultModel,
    };
}
