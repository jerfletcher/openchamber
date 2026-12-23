import type { AcpPromptBlock } from '../acp-runtime.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Bridge session objects carry dynamic OpenChamber/ACP wire shapes.
type DynamicRecord = Record<string, any>;

export interface AcpBridgeNotice {
  capability: string;
  kind: string;
  name: string;
  message: string;
}

export function buildPromptPayload(
  text: string,
  files?: unknown[],
  promptCapabilities: { image?: boolean; audio?: boolean; embeddedContext?: boolean } = {},
): { blocks: AcpPromptBlock[]; notices: AcpBridgeNotice[] } {
  const caps = promptCapabilities || {};
  const blocks: AcpPromptBlock[] = [{ type: 'text', text }];
  const notices: AcpBridgeNotice[] = [];

  const degrade = (capability: string, kind: string, name: string) => {
    const message = `[${kind} attachment "${name}" omitted: the agent did not advertise the "${capability}" prompt capability.]`;
    notices.push({ capability, kind, name, message });
    blocks.push({ type: 'text', text: message });
  };

  for (const rawFile of Array.isArray(files) ? files : []) {
    const file = rawFile && typeof rawFile === 'object' ? (rawFile as DynamicRecord) : undefined;
    const url = typeof file?.url === 'string' ? file.url : (typeof file?.uri === 'string' ? file.uri : '');
    const m = /^data:([^;,]+);base64,(.*)$/s.exec(url);
    const mime = (typeof file?.mime === 'string' ? file.mime : undefined)
      || (typeof file?.mimeType === 'string' ? file.mimeType : undefined)
      || m?.[1]
      || '';
    const data = file?.data || m?.[2];
    const name = String(file?.filename || file?.name || 'file');

    if (!data) {
      const uri = typeof file?.uri === 'string' ? file.uri : url;
      if (uri && !uri.startsWith('data:')) blocks.push({ type: 'resource_link', uri, name });
      continue;
    }
    if (!mime) continue;

    if (mime.startsWith('image/')) {
      if (caps.image === true) blocks.push({ type: 'image', data, mimeType: mime });
      else degrade('image', 'Image', name);
    } else if (mime.startsWith('audio/')) {
      if (caps.audio === true) blocks.push({ type: 'audio', data, mimeType: mime });
      else degrade('audio', 'Audio', name);
    } else if (caps.embeddedContext === true) {
      let body = '';
      try { body = Buffer.from(String(data), 'base64').toString('utf8'); } catch { continue; }
      blocks.push({ type: 'resource', resource: { uri: `attachment://${name}`, mimeType: mime, text: body } });
    } else {
      degrade('embeddedContext', 'File', name);
    }
  }

  return { blocks, notices };
}

export function buildPromptBlocks(
  text: string,
  files?: unknown[],
  promptCapabilities: { image?: boolean; audio?: boolean; embeddedContext?: boolean } = {},
): AcpPromptBlock[] {
  return buildPromptPayload(text, files, promptCapabilities).blocks;
}
