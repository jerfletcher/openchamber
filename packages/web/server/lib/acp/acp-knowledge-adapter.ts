export interface AcpSessionKnowledgeSummary {
  notes: Array<{ id: string; body: string }>;
  plans: Array<{ id: string; title: string }>;
  memory: { global: number; project: number };
}

export interface AcpSessionKnowledgeSyncResult {
  synced: false;
  skipped: 'acp-session';
}

export interface AcpSessionKnowledgeAdapter {
  sync: (
    sessionId: string,
    directory: string,
    options?: { responseStyleInstruction?: string | null | undefined; nextAgent?: string | undefined },
  ) => Promise<AcpSessionKnowledgeSyncResult>;
  collectSummary: (sessionId: string, directory: string) => Promise<AcpSessionKnowledgeSummary>;
  setPin: (
    sessionId: string,
    directory: string,
    kind: 'note' | 'plan',
    id: string,
    pinned: boolean,
  ) => Promise<null>;
}

export interface AcpSessionIdPredicateBridge {
  isAcpSession?: (sessionId: string) => boolean;
}

const ACP_SESSION_PREFIXES = ['ses_agy_', 'ses_acp_'] as const;

export const isExternalAcpSession = (
  sessionId: string,
  bridge?: AcpSessionIdPredicateBridge | null,
): boolean => {
  if (!sessionId) return false;
  if (bridge?.isAcpSession?.(sessionId)) return true;
  return ACP_SESSION_PREFIXES.some((prefix) => sessionId.startsWith(prefix));
};

export const createAcpKnowledgeAdapter = (): AcpSessionKnowledgeAdapter => ({
  sync: async () => ({ synced: false, skipped: 'acp-session' }),
  collectSummary: async () => ({ notes: [], plans: [], memory: { global: 0, project: 0 } }),
  setPin: async () => null,
});
