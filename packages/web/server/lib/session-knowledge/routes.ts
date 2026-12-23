import express from 'express';
import { z } from 'zod';

import { isBoolean, isRecord } from '../shared/guards.js';
import type { Application } from '../shared/http-contracts.js';
import type { createSessionKnowledgeRuntime } from './runtime.js';
import { hasMessage, isNonEmptyString } from './guards.js';

const parseJsonBody = express.json({ limit: '1mb' });

const responseStyleInstructionSchema = z.string().nullable().optional();
const agentSwitchSchema = z.object({ agent: z.string().min(1) });

const directoryHeader = (header: string | undefined) => {
  if (!header) return '';
  try {
    return decodeURIComponent(header);
  } catch {
    return header;
  }
};

export interface ExternalSessionKnowledgeAdapter {
  sync: (
    sessionId: string,
    directory: string,
    options?: { responseStyleInstruction?: string | null | undefined; nextAgent?: string | undefined },
  ) => Promise<{ synced: boolean; skipped?: string | undefined }>;
  collectSummary?: (
    sessionId: string,
    directory: string,
  ) => Promise<{
    notes: Array<{ id: string; body: string }>;
    plans: Array<{ id: string; title: string }>;
    memory: { global: number; project: number };
  }>;
  setPin?: (
    sessionId: string,
    directory: string,
    kind: 'note' | 'plan',
    id: string,
    pinned: boolean,
  ) => Promise<{ notes: string[]; plans: string[] } | null>;
}

export interface SessionKnowledgeRouteDependencies {
  sessionKnowledgeRuntime: Pick<ReturnType<typeof createSessionKnowledgeRuntime>, 'sync' | 'collectSummaryForSession' | 'collectSummary' | 'setPin'>;
  isExternalSession?: ((sessionId: string) => boolean) | undefined;
  externalSessionKnowledge?: ExternalSessionKnowledgeAdapter | null | undefined;
}

export const registerSessionKnowledgeRoutes = (app: Application, dependencies: SessionKnowledgeRouteDependencies) => {
  const { sessionKnowledgeRuntime, isExternalSession, externalSessionKnowledge = null } = dependencies;
  const checkExternalSession = (sessionId: string) => Boolean(sessionId && isExternalSession?.(sessionId));

  app.post('/api/session-knowledge/sync', parseJsonBody, async (req, res) => {
    const body = isRecord(req.body) ? req.body : {};
    const sessionId = isNonEmptyString(body.sessionId) ? body.sessionId.trim() : '';
    const directory = isNonEmptyString(body.directory) ? body.directory.trim() : '';
    if (!sessionId || !directory) {
      return res.status(400).json({ error: 'sessionId and directory are required' });
    }
    const parsedResponseStyleInstruction = responseStyleInstructionSchema.safeParse(body.responseStyleInstruction);
    const responseStyleInstruction = parsedResponseStyleInstruction.success ? parsedResponseStyleInstruction.data : undefined;
    if (checkExternalSession(sessionId)) {
      const result = externalSessionKnowledge
        ? await externalSessionKnowledge.sync(sessionId, directory, { responseStyleInstruction })
        : { synced: false, skipped: 'acp-session' };
      return res.json(result);
    }
    return res.json({ synced: await sessionKnowledgeRuntime.sync(sessionId, directory, responseStyleInstruction) });
  });

  app.post('/api/session/:sessionId/agent', parseJsonBody, async (req, _res, next) => {
    const directory = directoryHeader(req.get('x-opencode-directory'));
    const switched = agentSwitchSchema.safeParse(req.body);
    const sessionId = req.params.sessionId;
    if (sessionId && directory && switched.success) {
      if (checkExternalSession(sessionId)) {
        if (externalSessionKnowledge) {
          await externalSessionKnowledge.sync(sessionId, directory, { nextAgent: switched.data.agent });
        }
      } else {
        await sessionKnowledgeRuntime.sync(sessionId, directory, undefined, switched.data.agent);
      }
    }
    next();
  });

  app.get('/api/session-knowledge/summary', async (req, res) => {
    const directory = isNonEmptyString(req.query.directory) ? req.query.directory.trim() : '';
    if (!directory) {
      return res.json({ notes: [], plans: [], memory: { global: 0, project: 0 } });
    }
    const sessionId = isNonEmptyString(req.query.sessionId) ? req.query.sessionId.trim() : '';
    if (sessionId && checkExternalSession(sessionId)) {
      const summary = externalSessionKnowledge?.collectSummary
        ? await externalSessionKnowledge.collectSummary(sessionId, directory)
        : { notes: [], plans: [], memory: { global: 0, project: 0 } };
      return res.json(summary);
    }
    try {
      return res.json(sessionId
        ? await sessionKnowledgeRuntime.collectSummaryForSession(sessionId, directory)
        : await sessionKnowledgeRuntime.collectSummary(directory));
    } catch {
      return res.status(500).json({ error: 'Unable to read session knowledge' });
    }
  });

  app.post('/api/session-knowledge/pin', parseJsonBody, async (req, res) => {
    const body = req.body;
    if (!isRecord(body)) return res.status(400).json({ error: 'Body must be an object' });
    const sessionId = isNonEmptyString(body.sessionId) ? body.sessionId.trim() : '';
    const directory = isNonEmptyString(body.directory) ? body.directory.trim() : '';
    const id = isNonEmptyString(body.id) ? body.id.trim() : '';
    const kind = body.kind === 'note' || body.kind === 'plan' ? body.kind : '';
    if (!sessionId || !directory || !id || !kind || !isBoolean(body.pinned)) {
      return res.status(400).json({ error: 'sessionId, directory, kind, id and pinned are required' });
    }
    if (checkExternalSession(sessionId)) {
      const pins = externalSessionKnowledge?.setPin
        ? await externalSessionKnowledge.setPin(sessionId, directory, kind, id, body.pinned)
        : null;
      return res.json({ pins });
    }
    try {
      const copy = z.object({ body: z.string(), title: z.string() }).optional().safeParse(body.copy);
      if (!copy.success) return res.status(400).json({ error: 'Invalid pin copy' });
      return res.json({ pins: await sessionKnowledgeRuntime.setPin(sessionId, directory, kind, id, body.pinned, copy.data) });
    } catch (error) {
      return res.status(500).json({ error: (hasMessage(error) ? error.message : undefined) ?? 'Unable to update pin' });
    }
  });
};
