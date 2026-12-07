import { getAcpSessionBridge } from './acp-session-bridge.js';
import { registerAcpRoutes } from './acp-routes.js';
import type { Application } from '../shared/http-contracts.js';

type BridgeHub = Parameters<ReturnType<typeof getAcpSessionBridge>['setEventHub']>[0];
type UiBroadcaster = Parameters<ReturnType<typeof getAcpSessionBridge>['setUiBroadcaster']>[0];

/** Single wiring point `runtime.ts` calls for the ACP bridge. */
export const wireAcpBridge = ({ eventHub, uiBroadcaster }: { eventHub: BridgeHub; uiBroadcaster: UiBroadcaster }) => {
  const bridge = getAcpSessionBridge();
  bridge.setEventHub(eventHub);
  // Permission prompts are OpenChamber-owned events: the OpenCode event proxy
  // cannot carry them, so they go out on the control stream the UI reads.
  bridge.setUiBroadcaster(uiBroadcaster);
  return bridge;
};

/** The bridge owns the runtime the UI's ACP sessions live in, so `/api/acp` answers through the same instance. */
export const registerAcpBridgeRoutes = (app: Application) => registerAcpRoutes(app, { bridge: getAcpSessionBridge() });
