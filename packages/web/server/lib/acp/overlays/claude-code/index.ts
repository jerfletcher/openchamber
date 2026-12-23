import type { AcpProviderOverlay } from '../../core/acp-overlay.js';

// Skeleton overlay for Claude Code ACP agents. Intentionally minimal:
// no history, model, subagent, tool, or knowledge behavior. The passthrough
// core handles sessions for this agent; this entry exists only to prove a
// second provider can be represented as an overlay without touching core.
export function createClaudeCodeOverlay(): AcpProviderOverlay {
  return {
    id: 'claude-code',
    agentIds: ['claude-code'],
    sessionPrefix: 'ses_acp_claude-code_',
    policy: {
      pooling: 'per-session',
      supportsMidTurnSteer: false,
      warmUpModelsOnStart: false,
    },
  };
}
