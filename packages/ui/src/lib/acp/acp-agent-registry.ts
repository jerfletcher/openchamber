import React from 'react';
import { runtimeFetch } from '@/lib/runtime-fetch';

export interface AcpAgentDescriptor {
    id: string;
    name?: string;
    providerId?: string;
    providerName?: string;
}

interface AcpAgentRegistryEntry {
    id: string;
    providerId: string;
    label: string;
}

const entries = new Map<string, AcpAgentRegistryEntry>();
const listeners = new Set<() => void>();
let idSnapshot: ReadonlySet<string> = new Set();
let hasLoaded = false;
let inflightLoad: Promise<ReadonlySet<string>> | null = null;

function rebuildSnapshot(): void {
    const next = new Set<string>();
    for (const entry of entries.values()) {
        next.add(entry.id);
        next.add(entry.providerId);
    }
    idSnapshot = next;
}

function notify(): void {
    for (const listener of listeners) {
        listener();
    }
}

export function registerAcpAgents(agents: readonly AcpAgentDescriptor[]): void {
    let changed = false;
    for (const agent of agents) {
        const id = agent.id?.trim();
        if (!id) continue;
        const providerId = agent.providerId?.trim() || id;
        const label = agent.providerName?.trim() || agent.name?.trim() || id;
        const prev = entries.get(id);
        if (!prev || prev.providerId !== providerId || prev.label !== label) {
            entries.set(id, { id, providerId, label });
            changed = true;
        }
    }
    if (changed) {
        rebuildSnapshot();
        notify();
    }
}

export function isKnownAcpAgentId(id: string | null | undefined): boolean {
    if (!id) return false;
    return idSnapshot.has(id);
}

export function getAcpAgentLabel(id: string | null | undefined): string | undefined {
    if (!id) return undefined;
    const direct = entries.get(id);
    if (direct) return direct.label;
    for (const entry of entries.values()) {
        if (entry.providerId === id) return entry.label;
    }
    return undefined;
}

export function getAcpAgentIdsSnapshot(): ReadonlySet<string> {
    return idSnapshot;
}

export function subscribeAcpAgents(listener: () => void): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export function useAcpAgentIds(): ReadonlySet<string> {
    return React.useSyncExternalStore(subscribeAcpAgents, getAcpAgentIdsSnapshot, getAcpAgentIdsSnapshot);
}

export function loadAcpAgents(options?: { force?: boolean }): Promise<ReadonlySet<string>> {
    if (hasLoaded && !options?.force) {
        return Promise.resolve(idSnapshot);
    }
    if (inflightLoad) {
        return inflightLoad;
    }
    inflightLoad = (async () => {
        try {
            const response = await runtimeFetch('/api/acp/agents', {
                headers: { accept: 'application/json' },
            });
            if (response.ok) {
                const body = await response.json() as { agents?: unknown };
                if (Array.isArray(body?.agents)) {
                    const descriptors = body.agents.filter(
                        (item): item is AcpAgentDescriptor =>
                            Boolean(item) && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string',
                    );
                    registerAcpAgents(descriptors);
                }
                hasLoaded = true;
            }
        } catch {
            // Leave existing registry intact on transient/offline failures.
        } finally {
            inflightLoad = null;
        }
        return idSnapshot;
    })();
    return inflightLoad;
}

export function resetAcpAgentRegistryForTests(): void {
    entries.clear();
    idSnapshot = new Set();
    hasLoaded = false;
    inflightLoad = null;
    notify();
}
