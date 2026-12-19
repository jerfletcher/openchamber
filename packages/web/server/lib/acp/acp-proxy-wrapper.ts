import type { Application, Request, RequestHandler, Response } from '../shared/http-contracts.js';
import type { AcpBridgeEventHub } from './acp-session-bridge.js';
import { httpStatusForAcpError, serializeAcpError } from './acp-protocol.js';

/**
 * ACP interception layer for the OpenCode proxy. `opencode/proxy.ts` only calls
 * `registerAcpProxyRoutes`, `mergeAcpSessionList` and `subscribeAcpProxyEvents`
 * so upstream merges of proxy.ts stay conflict-light.
 */

const isString = (value: unknown): value is string => typeof value === 'string';
const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === 'object');

export interface AcpSessionBridgeProxy {
  setEventHub: (hub: AcpBridgeEventHub | null) => void;
  subscribeEvent: (listener: (payload: unknown) => void) => () => void;
  listSessions: (directory?: string | null) => unknown[];
  getCatalogAugmentation: () => {
    agents?: Array<Record<string, unknown> & { id: string }>;
    providers?: Array<Record<string, unknown> & { id: string }>;
    models?: Array<Record<string, unknown> & { id: string; variants?: unknown[] }>;
  };
  resolveAcpAgent?: (query: { agent?: unknown; providerID?: unknown; engine?: unknown; agents?: unknown }) => { id: string; defaultModel?: unknown } | null;
  createSession: (opts: { id?: unknown; title?: unknown; directory?: string | undefined; agent?: string | undefined; model?: unknown }) => unknown;
  isAcpSession: (sessionID: string) => boolean;
  switchModel: (sessionID: string, model: unknown) => void;
  startTurn: (sessionID: string, promptData: Record<string, unknown>) => Promise<{ id?: string; time?: unknown; delivery?: string } | null>;
  getPendingInbox?: (sessionID: string) => unknown[];
  addSyntheticContext?: (sessionID: string, data: Record<string, unknown>) => unknown;
  isAcpProvider?: (providerID: unknown) => boolean;
  getAgentConfig: (providerID: unknown) => { id?: string } | null;
  isAcpAgent?: (agentName: unknown) => boolean;
  switchAgent: (sessionID: string, agent: unknown) => void;
  updateSession: (sessionID: string, updates: Record<string, unknown>) => unknown;
  abortTurn: (sessionID: string) => unknown;
  deleteSession: (sessionID: string) => void;
  getSession: (sessionID: string) => unknown;
  getMessage: (sessionID: string, messageID: string) => unknown;
  getMessages: (sessionID: string, query: unknown) => unknown;
  listPendingForms?: (sessionID?: string, directory?: string | null) => unknown[];
  getPendingForm?: (sessionID: string, formID: string) => unknown | null;
  respondToQuestion?: (sessionID: string, requestOrFormId: string, answer: Record<string, unknown> | null | undefined) => unknown;
}

export interface AcpProxyRouteContext {
  app: Application;
  acpSessionBridge: AcpSessionBridgeProxy | null;
  parseJsonBody: RequestHandler;
  parsePromptJson: RequestHandler;
  sessionIdFromRequest?: (req: Request) => string;
  messageIdFromRequest?: (req: Request) => string;
  createUpstreamReadSignal: (opts: { res?: Response | null; timeoutMs: number }) => AbortSignal;
  getRequestUpstreamPath: (req: Request) => Promise<string>;
  fetchSessionListPayload: (upstreamPath: string, opts?: { req?: Request | null; signal?: AbortSignal | null }) => Promise<{
    isJson: boolean;
    parseError?: unknown;
    upstream: { ok: boolean; status: number; headers: Headers };
    payload: unknown;
    contentType: string;
  }>;
  applyForwardProxyResponseHeaders: (headers: Headers, res: Response) => void;
  sessionRouteErrorStatus: (error: unknown) => number | null;
  SESSION_UPSTREAM_TIMEOUT_MS: number;
}

export const attachAcpEventHub = (
  acpSessionBridge: AcpSessionBridgeProxy | null,
  ...hubs: Array<AcpBridgeEventHub | null | undefined>
) => {
  const hub = hubs.find(Boolean);
  if (acpSessionBridge && hub) acpSessionBridge.setEventHub(hub);
};

/**
 * The routed session id for the ACP checks that run ahead of the upstream read.
 *
 * Express fills `req.params` on a real request, but route-level unit tests call
 * handlers directly with a bare request object. Reading the id off the path
 * keeps ACP checks from turning a missing `params` into a TypeError.
 */
export const acpSessionIdFromRequest = (req: Request): string => {
  const routed = req.params?.sessionID;
  if (typeof routed === 'string' && routed.length > 0) return routed;
  const raw = typeof req.originalUrl === 'string' && req.originalUrl.length > 0
    ? req.originalUrl
    : (typeof req.url === 'string' ? req.url : '');
  const match = /\/api\/session\/([^/?#]+)/.exec(raw);
  return match?.[1] ? decodeURIComponent(match[1]) : '';
};

/** The routed message id, with the same params-tolerant contract as `acpSessionIdFromRequest`. */
export const acpMessageIdFromRequest = (req: Request): string => {
  const routed = req.params?.messageID;
  if (typeof routed === 'string' && routed.length > 0) return routed;
  const raw = typeof req.originalUrl === 'string' && req.originalUrl.length > 0
    ? req.originalUrl
    : (typeof req.url === 'string' ? req.url : '');
  const match = /\/api\/session\/[^/?#]+\/message\/([^/?#]+)/.exec(raw);
  return match?.[1] ? decodeURIComponent(match[1]) : '';
};

export const mergeAcpSessionList = (
  acpSessionBridge: AcpSessionBridgeProxy | null,
  result: unknown,
  { hasCursor, directory }: { hasCursor: boolean; directory: string | null },
): unknown => {
  if (!acpSessionBridge || hasCursor) return result;
  const acpList = acpSessionBridge.listSessions(directory);
  if (Array.isArray(result)) return [...acpList, ...result];
  if (isObject(result) && Array.isArray(result.data)) return { ...result, data: [...acpList, ...result.data] };
  return result;
};

export const mergeAcpSessionListForRequest = (
  acpSessionBridge: AcpSessionBridgeProxy | null,
  result: unknown,
  upstreamPath: string,
  req: Request,
): unknown => {
  const listQuery = new URL(upstreamPath, 'http://localhost').searchParams;
  const directory = listQuery.get('directory') || req.get('x-opencode-directory') || null;
  return mergeAcpSessionList(acpSessionBridge, result, {
    hasCursor: Boolean(listQuery.get('cursor')),
    directory,
  });
};

export const subscribeAcpProxyEvents = (
  acpSessionBridge: AcpSessionBridgeProxy | null,
  onBlock: (block: string) => void,
): (() => void) | null => {
  if (!acpSessionBridge) return null;
  return acpSessionBridge.subscribeEvent((payload) => onBlock(`data: ${JSON.stringify(payload)}\n\n`));
};

export const registerAcpProxyRoutes = (ctx: AcpProxyRouteContext): void => {
  const {
    app,
    acpSessionBridge,
    parseJsonBody,
    parsePromptJson,
    sessionIdFromRequest = acpSessionIdFromRequest,
    messageIdFromRequest = acpMessageIdFromRequest,
    createUpstreamReadSignal,
    getRequestUpstreamPath,
    fetchSessionListPayload,
    applyForwardProxyResponseHeaders,
    sessionRouteErrorStatus,
    SESSION_UPSTREAM_TIMEOUT_MS,
  } = ctx;

  // ACP Autonomous Session & Catalog routes
  const buildAcpCatalogList = (kind: 'agent' | 'provider' | 'model', baseList: unknown[] = []) => {
    if (!acpSessionBridge) return baseList;
    const aug = acpSessionBridge.getCatalogAugmentation();
    const list: Record<string, unknown>[] = Array.isArray(baseList)
      ? baseList.filter((item): item is Record<string, unknown> => isObject(item))
      : [];
    if (kind === 'agent') {
      const seen = new Set(list.map((a) => a.id || a.name));
      for (const agent of aug.agents || []) {
        if (!seen.has(agent.id)) list.push(agent);
      }
    } else if (kind === 'provider') {
      const seen = new Set(list.map((p) => p.id));
      for (const provider of aug.providers || []) {
        if (!seen.has(provider.id)) list.push(provider);
      }
    } else if (kind === 'model') {
      const byId = new Map(list.map((m, idx) => [m.id || `${String(m.providerID ?? '')}/${String(m.modelID ?? '')}`, idx]));
      for (const model of aug.models || []) {
        const existingIdx = byId.get(model.id);
        if (existingIdx === undefined) {
          list.push(model);
        } else {
          const existing = list[existingIdx];
          if (existing && (!Array.isArray(existing.variants) || existing.variants.length === 0)) {
            list[existingIdx] = { ...existing, variants: model.variants };
          }
        }
      }
    }
    return list;
  };

  const forwardAcpCatalogOverlay = (kind: 'agent' | 'provider' | 'model'): RequestHandler => async (req, res, next) => {
    if (!acpSessionBridge || typeof acpSessionBridge.getCatalogAugmentation !== 'function') return next();
    try {
      const signal = createUpstreamReadSignal({ res, timeoutMs: SESSION_UPSTREAM_TIMEOUT_MS });
      const upstreamPath = await getRequestUpstreamPath(req);
      const result = await fetchSessionListPayload(upstreamPath, { req, signal });
      if (!result.isJson || result.parseError || !result.upstream.ok || !isObject(result.payload) || !Array.isArray(result.payload.data)) {
        if (res.destroyed || res.writableEnded) return;
        res.status(200).json({ data: buildAcpCatalogList(kind) });
        return;
      }
      res.status(result.upstream.status);
      applyForwardProxyResponseHeaders(result.upstream.headers, res);
      res.setHeader('content-type', result.contentType);
      res.json({ ...result.payload, data: buildAcpCatalogList(kind, result.payload.data) });
    } catch (error) {
      const status = sessionRouteErrorStatus(error);
      if (status === null) return;
      if (res.headersSent) return next(error);
      res.status(200).json({ data: buildAcpCatalogList(kind) });
    }
  };

  app.get('/api/agent', forwardAcpCatalogOverlay('agent'));
  app.get('/api/provider', forwardAcpCatalogOverlay('provider'));
  app.get('/api/model', forwardAcpCatalogOverlay('model'));

  app.get('/api/form', async (req, res, next) => {
    if (!acpSessionBridge || typeof acpSessionBridge.listPendingForms !== 'function') return next();
    const rawDir = req.query?.location || req.query?.directory || req.get('x-opencode-directory');
    const directory = isString(rawDir) && rawDir ? rawDir : null;
    const acpForms = acpSessionBridge.listPendingForms(undefined, directory);
    try {
      const signal = createUpstreamReadSignal({ res, timeoutMs: SESSION_UPSTREAM_TIMEOUT_MS });
      const upstreamPath = await getRequestUpstreamPath(req);
      const result = await fetchSessionListPayload(upstreamPath, { req, signal });
      if (!result.isJson || result.parseError || !result.upstream.ok || !isObject(result.payload) || !Array.isArray(result.payload.data)) {
        if (res.destroyed || res.writableEnded) return;
        res.status(200).json({ data: acpForms });
        return;
      }
      res.status(result.upstream.status);
      applyForwardProxyResponseHeaders(result.upstream.headers, res);
      res.setHeader('content-type', result.contentType);
      res.json({ ...result.payload, data: [...result.payload.data, ...acpForms] });
    } catch (error) {
      const status = sessionRouteErrorStatus(error);
      if (status === null) return;
      if (res.headersSent) return next(error);
      res.status(200).json({ data: acpForms });
    }
  });

  app.post('/api/session', parseJsonBody as unknown as RequestHandler, (req, res, next) => {
    const body = isObject(req.body) ? req.body : undefined;
    const model = body && isObject(body.model) ? body.model : undefined;
    const location = body && isObject(body.location) ? body.location : undefined;
    const acpAgent = acpSessionBridge?.resolveAcpAgent?.({
      agent: body?.agent || req.query?.agent,
      providerID: model?.providerID,
      engine: body?.engine || req.query?.engine,
    });
    if (acpSessionBridge && acpAgent) {
      const directory = (isString(location?.directory) ? location.directory : undefined)
        || req.get('x-opencode-directory')
        || process.cwd();
      const session = acpSessionBridge.createSession({
        id: body?.id,
        title: body?.title,
        directory,
        agent: acpAgent.id,
        model: body?.model || acpAgent.defaultModel,
      });
      return res.json({ data: session });
    }
    next();
  });

  const handleAcpTurnStart = async (req: Request, res: Response, sessionID: string, promptData: Record<string, unknown>) => {
    if (!acpSessionBridge) return res.status(500).json({ error: 'ACP bridge unavailable' });
    const body = isObject(req.body) ? req.body : undefined;
    if (body?.model) acpSessionBridge.switchModel(sessionID, body.model);
    try {
      const userMsg = await acpSessionBridge.startTurn(sessionID, promptData);
      const userInbox = {
        id: userMsg?.id ?? (promptData.id || `msg_${Date.now()}`),
        sessionID,
        time: userMsg?.time || { created: Date.now() },
        type: 'user',
        payload: {
          text: promptData.text || '',
        },
        delivery: userMsg?.delivery === 'queue'
          ? 'queue'
          : (userMsg?.delivery === 'steer' ? 'steer' : 'express'),
      };
      return res.json({ data: userInbox });
    } catch (err) {
      console.error('[proxy] ACP startTurn error:', err);
      const message = err instanceof Error ? err.message : String(err);
      return res.status(500).json({ error: message });
    }
  };

  app.post(['/api/session/:sessionID/prompt', '/api/session/:sessionID/message'], (req, res, next) => {
    const sessionID = sessionIdFromRequest(req);
    if (acpSessionBridge) {
      return parsePromptJson(req, res, async (err?: unknown) => {
        if (err) {
          const message = err instanceof Error ? err.message : String(err);
          return res.status(400).json({ error: message });
        }
        const body = isObject(req.body) ? req.body : undefined;
        const model = body && isObject(body.model) ? body.model : undefined;
        if (!acpSessionBridge.isAcpSession(sessionID)) {
          const acpAgent = acpSessionBridge.resolveAcpAgent?.({
            agent: body?.agent,
            providerID: model?.providerID,
            agents: body?.agents,
          });
          if (acpAgent) {
            const directory = (isString(body?.directory) ? body.directory : undefined)
              || req.get('x-opencode-directory')
              || process.cwd();
            acpSessionBridge.createSession({ id: sessionID, agent: acpAgent.id, directory });
          }
        }
        if (acpSessionBridge.isAcpSession(sessionID)) {
          const promptData = {
            id: body?.id,
            text: body?.text || body?.prompt || '',
            directory: (isString(body?.directory) ? body.directory : undefined) || req.get('x-opencode-directory'),
            files: body?.files || body?.attachments || [],
          };
          return handleAcpTurnStart(req, res, sessionID, promptData);
        }
        next();
      });
    }
    next();
  });

  app.post('/api/session/:sessionID/synthetic', (req, res, next) => {
    const sessionID = sessionIdFromRequest(req);
    if (acpSessionBridge && acpSessionBridge.isAcpSession(sessionID)) {
      return parsePromptJson(req, res, (err?: unknown) => {
        if (err) {
          const message = err instanceof Error ? err.message : String(err);
          return res.status(400).json({ error: message });
        }
        const body = isObject(req.body) ? req.body : undefined;
        const result = acpSessionBridge.addSyntheticContext?.(sessionID, {
          id: body?.id,
          text: body?.text ?? '',
          description: body?.description,
          metadata: body?.metadata,
          resume: body?.resume,
        });
        if (!result) {
          return res.status(404).json({ error: 'ACP session not found' });
        }
        return res.json({ data: result });
      });
    }
    next();
  });

  app.post('/api/session/:sessionID/model', (req, res, next) => {
    const sessionID = sessionIdFromRequest(req);
    if (acpSessionBridge) {
      return parseJsonBody(req, res, () => {
        const body = isObject(req.body) ? req.body : undefined;
        const model = body && isObject(body.model) ? body.model : undefined;
        const providerID = model?.providerID;
        if (acpSessionBridge.isAcpProvider?.(providerID) && !acpSessionBridge.isAcpSession(sessionID)) {
          const cfg = acpSessionBridge.getAgentConfig(providerID);
          const directory = req.get('x-opencode-directory') || process.cwd();
          acpSessionBridge.createSession({ id: sessionID, agent: cfg?.id || (isString(providerID) ? providerID : undefined), directory });
        }
        if (acpSessionBridge.isAcpSession(sessionID)) {
          acpSessionBridge.switchModel(sessionID, body?.model);
          return res.status(204).end();
        }
        next();
      });
    }
    next();
  });

  app.post('/api/session/:sessionID/agent', (req, res, next) => {
    const sessionID = sessionIdFromRequest(req);
    if (acpSessionBridge) {
      return parseJsonBody(req, res, () => {
        const body = isObject(req.body) ? req.body : undefined;
        const agentName = body?.agent;
        if (acpSessionBridge.isAcpAgent?.(agentName) && !acpSessionBridge.isAcpSession(sessionID)) {
          const directory = req.get('x-opencode-directory') || process.cwd();
          acpSessionBridge.createSession({ id: sessionID, agent: isString(agentName) ? agentName : undefined, directory });
        }
        if (acpSessionBridge.isAcpSession(sessionID)) {
          acpSessionBridge.switchAgent(sessionID, body?.agent);
          return res.status(204).end();
        }
        next();
      });
    }
    next();
  });

  app.patch('/api/session/:sessionID', (req, res, next) => {
    const sessionID = sessionIdFromRequest(req);
    if (acpSessionBridge && acpSessionBridge.isAcpSession(sessionID)) {
      return parseJsonBody(req, res, () => {
        acpSessionBridge.updateSession(sessionID, isObject(req.body) ? req.body : {});
        return res.status(204).end();
      });
    }
    next();
  });

  app.get('/api/session/:sessionID/inbox', (req, res, next) => {
    const sessionID = sessionIdFromRequest(req);
    if (acpSessionBridge && acpSessionBridge.isAcpSession(sessionID)) {
      const data = typeof acpSessionBridge.getPendingInbox === 'function'
        ? acpSessionBridge.getPendingInbox(sessionID)
        : [];
      return res.json({ data });
    }
    next();
  });

  app.get('/api/session/:sessionID/context', (req, res, next) => {
    const sessionID = sessionIdFromRequest(req);
    if (acpSessionBridge && acpSessionBridge.isAcpSession(sessionID)) {
      return res.json({ data: {} });
    }
    next();
  });

  app.get('/api/session/:sessionID/diff', (req, res, next) => {
    const sessionID = sessionIdFromRequest(req);
    if (acpSessionBridge && acpSessionBridge.isAcpSession(sessionID)) {
      return res.json({ data: [] });
    }
    next();
  });

  app.get('/api/session/:sessionID/form', (req, res, next) => {
    const sessionID = sessionIdFromRequest(req);
    if (acpSessionBridge && acpSessionBridge.isAcpSession(sessionID)) {
      const forms = typeof acpSessionBridge.listPendingForms === 'function'
        ? acpSessionBridge.listPendingForms(sessionID)
        : [];
      return res.json({ data: forms });
    }
    next();
  });

  app.get('/api/session/:sessionID/form/:formID', (req, res, next) => {
    const sessionID = sessionIdFromRequest(req);
    const formID = isString(req.params?.formID) ? req.params.formID : '';
    if (acpSessionBridge && acpSessionBridge.isAcpSession(sessionID)) {
      const form = typeof acpSessionBridge.getPendingForm === 'function'
        ? acpSessionBridge.getPendingForm(sessionID, formID)
        : null;
      if (!form) return res.status(404).json({ error: 'Form not found' });
      return res.json({ data: form });
    }
    next();
  });

  app.post('/api/session/:sessionID/form/:formID/reply', (req, res, next) => {
    const sessionID = sessionIdFromRequest(req);
    const formID = isString(req.params?.formID) ? req.params.formID : '';
    if (acpSessionBridge && acpSessionBridge.isAcpSession(sessionID)) {
      return parseJsonBody(req, res, () => {
        if (typeof acpSessionBridge.respondToQuestion !== 'function') {
          return res.status(501).json({ error: 'ACP form reply is not supported' });
        }
        const body = isObject(req.body) ? req.body : undefined;
        const answer = body && isObject(body.answer) ? (body.answer as Record<string, unknown>) : undefined;
        if (!answer) {
          return res.status(400).json({ error: 'answer object is required' });
        }
        try {
          acpSessionBridge.respondToQuestion(sessionID, formID, answer);
          return res.status(204).end();
        } catch (err) {
          return res.status(httpStatusForAcpError(err)).json(serializeAcpError(err));
        }
      });
    }
    next();
  });

  app.delete('/api/session/:sessionID/form/:formID', (req, res, next) => {
    const sessionID = sessionIdFromRequest(req);
    const formID = isString(req.params?.formID) ? req.params.formID : '';
    if (acpSessionBridge && acpSessionBridge.isAcpSession(sessionID)) {
      if (typeof acpSessionBridge.respondToQuestion !== 'function') {
        return res.status(501).json({ error: 'ACP form cancel is not supported' });
      }
      try {
        acpSessionBridge.respondToQuestion(sessionID, formID, null);
        return res.status(204).end();
      } catch (err) {
        return res.status(httpStatusForAcpError(err)).json(serializeAcpError(err));
      }
    }
    next();
  });

  app.post('/api/session/:sessionID/view', (req, res, next) => {
    const sessionID = sessionIdFromRequest(req);
    if (acpSessionBridge && acpSessionBridge.isAcpSession(sessionID)) {
      return parseJsonBody(req, res, () => {
        const idle = isObject(req.body) ? req.body.idle : undefined;
        acpSessionBridge.updateSession(sessionID, {
          time: {
            viewed: typeof idle === 'number' && Number.isFinite(idle) ? idle : Date.now(),
          },
        });
        return res.status(204).end();
      });
    }
    next();
  });

  app.post('/api/session/:sessionID/move', (req, res, next) => {
    const sessionID = sessionIdFromRequest(req);
    if (acpSessionBridge && acpSessionBridge.isAcpSession(sessionID)) {
      return res.status(204).end();
    }
    next();
  });

  app.post('/api/session/:sessionID/command', (req, res, next) => {
    const sessionID = sessionIdFromRequest(req);
    if (acpSessionBridge && acpSessionBridge.isAcpSession(sessionID)) {
      return parsePromptJson(req, res, (err?: unknown) => {
        if (err) {
          const message = err instanceof Error ? err.message : String(err);
          return res.status(400).json({ error: message });
        }
        const body = isObject(req.body) ? req.body : undefined;
        const rawCommand = body?.name || body?.command || '';
        const commandName = (isString(rawCommand) ? rawCommand : String(rawCommand)).trim().replace(/^\/+/, '');
        if (!commandName) {
          return res.status(400).json({ error: 'Command name is required' });
        }
        const rawArgs = body?.text ?? body?.arguments ?? body?.args ?? '';
        const argsText = (isString(rawArgs) ? rawArgs : String(rawArgs)).trim();
        const promptData = {
          id: body?.id,
          text: argsText ? `/${commandName} ${argsText}` : `/${commandName}`,
          directory: (isString(body?.directory) ? body.directory : undefined) || req.get('x-opencode-directory'),
          files: body?.files || body?.attachments || [],
        };
        return handleAcpTurnStart(req, res, sessionID, promptData);
      });
    }
    next();
  });

  app.post(['/api/session/:sessionID/abort', '/api/session/:sessionID/interrupt'], (req, res, next) => {
    const sessionID = sessionIdFromRequest(req);
    if (acpSessionBridge && acpSessionBridge.isAcpSession(sessionID)) {
      const interrupted = acpSessionBridge.abortTurn(sessionID);
      return res.json({ interrupted: Boolean(interrupted), ok: true });
    }
    next();
  });

  app.delete('/api/session/:sessionID', (req, res, next) => {
    const sessionID = sessionIdFromRequest(req);
    if (acpSessionBridge && acpSessionBridge.isAcpSession(sessionID)) {
      acpSessionBridge.deleteSession(sessionID);
      return res.status(204).end();
    }
    next();
  });

  app.get('/api/session/:sessionID', (req, res, next) => {
    const sessionID = sessionIdFromRequest(req);
    if (acpSessionBridge && acpSessionBridge.isAcpSession(sessionID)) {
      const session = acpSessionBridge.getSession(sessionID);
      if (session) return res.json({ data: session });
      return res.status(404).json({ error: 'Session not found' });
    }
    next();
  });

  app.get('/api/session/:sessionID/message/:messageID', (req, res, next) => {
    const sessionID = sessionIdFromRequest(req);
    const messageID = messageIdFromRequest(req);
    if (acpSessionBridge && acpSessionBridge.isAcpSession(sessionID)) {
      const msg = acpSessionBridge.getMessage(sessionID, messageID);
      if (msg) return res.json({ data: msg });
      return res.status(404).json({ error: 'Message not found' });
    }
    next();
  });

  app.get('/api/session/:sessionID/message', (req, res, next) => {
    const sessionID = sessionIdFromRequest(req);
    if (acpSessionBridge && acpSessionBridge.isAcpSession(sessionID)) {
      return res.json(acpSessionBridge.getMessages(sessionID, req.query));
    }
    next();
  });
};
