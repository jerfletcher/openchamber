// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Bridge session objects carry dynamic OpenChamber/ACP wire shapes.
type DynamicRecord = Record<string, any>;

export interface ExtractedToolDiff {
  path: string;
  oldText: string;
  newText: string;
  unified: string;
}

export function formatUnifiedDiff(filePath: unknown, oldText: unknown, newText: unknown): string {
  const target = typeof filePath === 'string' && filePath ? filePath : 'file';
  const before = typeof oldText === 'string' ? oldText : '';
  const after = typeof newText === 'string' ? newText : '';
  const oldLines = before === '' ? [] : before.replace(/\r\n/g, '\n').split('\n');
  const newLines = after === '' ? [] : after.replace(/\r\n/g, '\n').split('\n');
  const headerOld = before === '' ? '/dev/null' : `a/${target}`;
  const headerNew = after === '' ? '/dev/null' : `b/${target}`;
  const lines = [
    `--- ${headerOld}`,
    `+++ ${headerNew}`,
    `@@ -${oldLines.length > 0 ? 1 : 0},${oldLines.length} +${newLines.length > 0 ? 1 : 0},${newLines.length} @@`,
  ];
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }
  const contextStart = Math.max(0, prefix - 3);
  for (let i = contextStart; i < prefix; i++) lines.push(` ${oldLines[i] ?? ''}`);
  for (let i = prefix; i < oldLines.length - suffix; i++) lines.push(`-${oldLines[i] ?? ''}`);
  for (let i = prefix; i < newLines.length - suffix; i++) lines.push(`+${newLines[i] ?? ''}`);
  const suffixStart = oldLines.length - suffix;
  const contextEnd = Math.min(oldLines.length, suffixStart + 3);
  for (let i = suffixStart; i < contextEnd; i++) lines.push(` ${oldLines[i] ?? ''}`);
  return lines.join('\n');
}

export function extractToolUpdateContent(update: DynamicRecord): {
  outputText: string;
  diffs: ExtractedToolDiff[];
  unifiedDiff: string;
} {
  const textParts: string[] = [];
  const diffs: ExtractedToolDiff[] = [];
  if (Array.isArray(update?.content)) {
    for (const c of update.content) {
      if (typeof c === 'string') {
        if (c) textParts.push(c);
      } else if (c?.type === 'diff') {
        const unified = formatUnifiedDiff(c.path, c.oldText, c.newText);
        diffs.push({
          path: c.path || '',
          oldText: c.oldText ?? '',
          newText: c.newText ?? '',
          unified,
        });
        textParts.push(unified);
      } else if (c?.content?.text) {
        textParts.push(String(c.content.text));
      } else if (c?.text) {
        textParts.push(String(c.text));
      }
    }
  } else if (typeof update?.content === 'string' && update.content) {
    textParts.push(update.content);
  }
  if (textParts.length === 0 && update?.rawOutput?.output) {
    textParts.push(String(update.rawOutput.output));
  }
  if (textParts.length === 0 && update?.rawOutput !== undefined && update?.rawOutput !== null) {
    if (typeof update.rawOutput === 'string') {
      if (update.rawOutput) textParts.push(update.rawOutput);
    } else if (typeof update.rawOutput === 'object') {
      textParts.push(JSON.stringify(update.rawOutput, null, 2));
    }
  }
  const outputText = textParts.filter(Boolean).join('\n');
  const unifiedDiff = diffs.map((d) => d.unified).join('\n\n');
  return { outputText, diffs, unifiedDiff };
}

export function buildToolInputStartedEvent(params: {
  sessionID: string;
  assistantMessageID: string;
  id: string;
  name: string;
  kind?: string;
  title?: string;
  locations?: unknown[];
  rawInput?: DynamicRecord;
  created: number;
}): DynamicRecord {
  const { sessionID, assistantMessageID, id, name, kind, title, locations, rawInput, created } = params;
  return {
    type: 'session.tool.input.started',
    data: {
      sessionID,
      assistantMessageID,
      id,
      name,
      ...(kind ? { kind } : {}),
      ...(title ? { title } : {}),
      ...(locations ? { locations } : {}),
      ...(rawInput ? { rawInput } : {}),
    },
    created,
  };
}

export function buildToolCalledEvent(params: {
  sessionID: string;
  assistantMessageID: string;
  id: string;
  name: string;
  input: unknown;
  kind?: string;
  title?: string;
  locations?: unknown[];
  rawInput?: DynamicRecord;
  metadata?: DynamicRecord;
  created: number;
}): DynamicRecord {
  const { sessionID, assistantMessageID, id, name, input, kind, title, locations, rawInput, metadata, created } = params;
  return {
    type: 'session.tool.called',
    data: {
      sessionID,
      assistantMessageID,
      id,
      name,
      input,
      executed: true,
      ...(kind ? { kind } : {}),
      ...(title ? { title } : {}),
      ...(locations ? { locations } : {}),
      ...(rawInput ? { rawInput } : {}),
      ...(metadata && Object.keys(metadata).length > 0 ? { metadata } : {}),
    },
    created,
  };
}

export function buildToolProgressEvent(params: {
  sessionID: string;
  assistantMessageID: string;
  toolPart: DynamicRecord;
  status: string;
  outputText?: string;
  created: number;
}): DynamicRecord {
  const { sessionID, assistantMessageID, toolPart, status, outputText, created } = params;
  return {
    type: 'session.tool.progress',
    data: {
      sessionID,
      assistantMessageID,
      id: toolPart.callID || toolPart.id,
      name: toolPart.name,
      status,
      ...(toolPart.kind ? { kind: toolPart.kind } : {}),
      ...(toolPart.title ? { title: toolPart.title } : {}),
      ...(toolPart.locations ? { locations: toolPart.locations } : {}),
      ...(toolPart.rawInput ? { rawInput: toolPart.rawInput } : {}),
      ...(outputText ? { content: toolPart.state.content } : {}),
      ...(toolPart.state.metadata ? { metadata: toolPart.state.metadata } : {}),
    },
    created,
  };
}

export function buildToolSuccessEvent(params: {
  sessionID: string;
  assistantMessageID: string;
  toolPart: DynamicRecord;
  created: number;
}): DynamicRecord {
  const { sessionID, assistantMessageID, toolPart, created } = params;
  return {
    type: 'session.tool.success',
    data: {
      sessionID,
      assistantMessageID,
      id: toolPart.callID || toolPart.id,
      content: toolPart.state.content,
      ...(toolPart.state.metadata ? { metadata: toolPart.state.metadata } : {}),
      executed: true,
    },
    created,
  };
}

export function buildToolFailedEvent(params: {
  sessionID: string;
  assistantMessageID: string;
  toolPart: DynamicRecord;
  error: DynamicRecord;
  includeContent?: boolean;
  includeMetadata?: boolean;
  created: number;
}): DynamicRecord {
  const { sessionID, assistantMessageID, toolPart, error, includeContent = true, includeMetadata = true, created } = params;
  return {
    type: 'session.tool.failed',
    data: {
      sessionID,
      assistantMessageID,
      id: toolPart.callID || toolPart.id,
      error,
      ...(includeContent ? { content: toolPart.state.content } : {}),
      ...(includeMetadata && toolPart.state.metadata ? { metadata: toolPart.state.metadata } : {}),
      executed: true,
    },
    created,
  };
}
