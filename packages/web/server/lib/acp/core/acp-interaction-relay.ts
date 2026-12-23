import { ACP_ERROR, AcpError } from '../acp-protocol.js';
import type {
  AcpPendingPermissionRecord,
  AcpPendingQuestionRecord,
  AcpRuntime,
} from '../acp-runtime.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Bridge session objects carry dynamic OpenChamber/ACP wire shapes.
type DynamicRecord = Record<string, any>;

export interface PendingPermissionEntry {
  sessionID: string;
  acpSessionId: string;
  request: AcpPendingPermissionRecord;
}

export interface PendingQuestionEntry {
  sessionID: string;
  acpSessionId: string;
  formId: string;
  form: DynamicRecord;
  request: AcpPendingQuestionRecord;
}

export interface InteractionRelayHost {
  runtime: AcpRuntime;
  sessions: Map<string, DynamicRecord>;
  pendingPermissions: Map<string, PendingPermissionEntry>;
  pendingQuestions: Map<string, PendingQuestionEntry>;
  findSessionByAcpId(acpSessionId: string): DynamicRecord | null;
  broadcastUiEvent(payload: unknown): boolean;
  emitEvent(payload: DynamicRecord, directory?: string): void;
}

export function handlePermissionRequest(host: InteractionRelayHost, request: AcpPendingPermissionRecord): void {
  const session = host.findSessionByAcpId(request.sessionId);
  if (!session) {
    host.runtime.cancelPendingPermissions?.(request.sessionId);
    return;
  }
  const directory = session.location?.directory || 'global';
  host.pendingPermissions.set(request.requestId, {
    sessionID: session.id,
    acpSessionId: request.sessionId,
    request,
  });
  host.broadcastUiEvent({
    type: 'openchamber:acp-permission-asked',
    properties: {
      sessionID: session.id,
      requestId: request.requestId,
      directory: directory === 'global' ? null : directory,
      title: session.title || '',
      agent: session.agent || 'antigravity',
      toolCall: request.toolCall,
      options: request.options,
    },
  });
}

export function handlePermissionSettled(
  host: InteractionRelayHost,
  { requestId, sessionId, outcome }: { requestId: string; sessionId: string; outcome: DynamicRecord },
): void {
  const entry = host.pendingPermissions.get(requestId);
  if (!entry) return;
  host.pendingPermissions.delete(requestId);
  host.broadcastUiEvent({
    type: 'openchamber:acp-permission-settled',
    properties: {
      sessionID: entry.sessionID,
      requestId,
      acpSessionId: sessionId,
      outcome: outcome?.outcome?.outcome || 'cancelled',
      ...(outcome?.outcome?.optionId ? { optionId: outcome.outcome.optionId } : {}),
    },
  });
}

export function listPendingPermissions(host: InteractionRelayHost, sessionID: string) {
  return Array.from(host.pendingPermissions.values())
    .filter((entry) => entry.sessionID === sessionID)
    .map((entry) => ({
      requestId: entry.request.requestId,
      sessionID: entry.sessionID,
      title: host.sessions.get(entry.sessionID)?.title || '',
      toolCall: entry.request.toolCall,
      options: entry.request.options,
      createdAt: entry.request.createdAt,
    }));
}

export function respondToPermission(
  host: InteractionRelayHost,
  sessionID: string,
  requestId: string,
  optionId: string | null | undefined,
) {
  const entry = host.pendingPermissions.get(requestId);
  if (!entry || entry.sessionID !== sessionID) {
    throw new AcpError({
      code: ACP_ERROR.RESOURCE_NOT_FOUND,
      message: `Permission request '${requestId}' is not pending for session '${sessionID}'`,
      data: { sessionID, requestId },
    });
  }
  return host.runtime.respondToPermission(entry.acpSessionId, requestId, optionId);
}

export function cancelPermissions(host: InteractionRelayHost, sessionID: string): number {
  const acpSessionId = host.sessions.get(sessionID)?.acpSessionId;
  if (!acpSessionId) return 0;
  return host.runtime.cancelPendingPermissions?.(acpSessionId) || 0;
}

export function findPendingQuestionEntry(
  host: InteractionRelayHost,
  requestOrFormId: string,
): PendingQuestionEntry | null {
  const direct = host.pendingQuestions.get(requestOrFormId);
  if (direct) return direct;
  for (const entry of host.pendingQuestions.values()) {
    if (entry.request.requestId === requestOrFormId) return entry;
  }
  return null;
}

export function handleQuestionRequest(host: InteractionRelayHost, request: AcpPendingQuestionRecord): void {
  const session = host.findSessionByAcpId(request.sessionId);
  if (!session) {
    host.runtime.cancelPendingQuestions?.(request.sessionId);
    return;
  }
  const directory = session.location?.directory || 'global';
  const formId = request.requestId.startsWith('frm_') ? request.requestId : `frm_${request.requestId}`;
  const form: DynamicRecord = {
    id: formId,
    sessionID: session.id,
    title: request.title || 'Question',
    metadata: {
      acp: true,
      requestId: request.requestId,
      method: request.method,
      ...(request.elicitationId ? { elicitationId: request.elicitationId } : {}),
      ...(request.message ? { message: request.message } : {}),
    },
    fields: request.fields,
  };
  host.pendingQuestions.set(formId, {
    sessionID: session.id,
    acpSessionId: request.sessionId,
    formId,
    form,
    request,
  });
  host.emitEvent({
    type: 'form.created',
    data: { form },
  }, directory);
}

export function handleQuestionSettled(
  host: InteractionRelayHost,
  { requestId, outcome }: { requestId: string; sessionId: string; outcome: DynamicRecord },
): void {
  const entry = findPendingQuestionEntry(host, requestId);
  if (!entry) return;
  host.pendingQuestions.delete(entry.formId);
  const directory = host.sessions.get(entry.sessionID)?.location?.directory || 'global';
  if (outcome?.action === 'accept') {
    host.emitEvent({
      type: 'form.replied',
      data: {
        id: entry.formId,
        sessionID: entry.sessionID,
        answer: outcome.content && typeof outcome.content === 'object' ? outcome.content : {},
      },
    }, directory);
    return;
  }
  host.emitEvent({
    type: 'form.cancelled',
    data: {
      id: entry.formId,
      sessionID: entry.sessionID,
    },
  }, directory);
}

export function listPendingForms(
  host: InteractionRelayHost,
  sessionID?: string,
  directory?: string | null,
): DynamicRecord[] {
  return Array.from(host.pendingQuestions.values())
    .filter((entry) => {
      if (sessionID && entry.sessionID !== sessionID) return false;
      if (directory) {
        const sessionDir = host.sessions.get(entry.sessionID)?.location?.directory;
        if (sessionDir && sessionDir !== directory) return false;
      }
      return true;
    })
    .map((entry) => entry.form);
}

export function getPendingForm(
  host: InteractionRelayHost,
  sessionID: string,
  formID: string,
): DynamicRecord | null {
  const entry = findPendingQuestionEntry(host, formID);
  if (!entry || entry.sessionID !== sessionID) return null;
  return entry.form;
}

export function listPendingQuestions(host: InteractionRelayHost, sessionID: string) {
  return Array.from(host.pendingQuestions.values())
    .filter((entry) => entry.sessionID === sessionID)
    .map((entry) => ({
      requestId: entry.request.requestId,
      formId: entry.formId,
      sessionID: entry.sessionID,
      title: entry.form.title,
      fields: entry.form.fields,
      createdAt: entry.request.createdAt,
    }));
}

export function respondToQuestion(
  host: InteractionRelayHost,
  sessionID: string,
  requestOrFormId: string,
  answer: Record<string, unknown> | null | undefined,
) {
  const entry = findPendingQuestionEntry(host, requestOrFormId);
  if (!entry || entry.sessionID !== sessionID) {
    throw new AcpError({
      code: ACP_ERROR.RESOURCE_NOT_FOUND,
      message: `Question request '${requestOrFormId}' is not pending for session '${sessionID}'`,
      data: { sessionID, requestId: requestOrFormId },
    });
  }
  return host.runtime.respondToQuestion(entry.acpSessionId, entry.request.requestId, answer);
}

export function cancelQuestions(host: InteractionRelayHost, sessionID: string): number {
  const acpSessionId = host.sessions.get(sessionID)?.acpSessionId;
  if (!acpSessionId) return 0;
  return host.runtime.cancelPendingQuestions?.(acpSessionId) || 0;
}
