import type { AcpProviderOverlay } from '../core/acp-overlay.js';
import { AcpOverlayRegistry } from '../core/acp-overlay.js';
import type { AntigravityOverlayHost } from './antigravity/index.js';

export function isOverlayEnabled(agentId: string): boolean {
  const raw = process.env.OPENCHAMBER_ACP_OVERLAYS || '';
  if (!raw.trim()) return false;
  const entries = raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  return entries.includes(agentId.toLowerCase());
}

export async function loadOverlay(agentId: string, host?: AntigravityOverlayHost): Promise<AcpProviderOverlay | null> {
  if (!isOverlayEnabled(agentId)) return null;
  if (agentId === 'antigravity') {
    if (!host) return null;
    const mod = await import('./antigravity/index.js');
    return mod.createAntigravityOverlay(host);
  }
  return null;
}

export async function buildOverlayRegistry(host?: AntigravityOverlayHost): Promise<AcpOverlayRegistry> {
  const registry = new AcpOverlayRegistry();
  if (isOverlayEnabled('antigravity') && host) {
    const overlay = await loadOverlay('antigravity', host);
    if (overlay) registry.register(overlay);
  }
  return registry;
}
