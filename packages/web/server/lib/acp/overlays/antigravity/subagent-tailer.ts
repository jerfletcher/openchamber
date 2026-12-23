import type { AcpOverlayContext, DynamicRecord } from '../../core/acp-overlay.js';
import { getTranscriptPath } from './transcript-parser.js';
import { loadTranscriptMessages } from './transcript-parser.js';

export class SubagentTailer {
  private tails = new Map<string, { timer: ReturnType<typeof setInterval>; emitted: Set<string>; parentSessionId: string; directory: string; convId: string }>();

  startLiveTail(childSessionId: string, parentSessionId: string, directory: string, ctx: AcpOverlayContext): void {
    if (this.tails.has(childSessionId)) return;
    const convId = childSessionId.replace(/^ses_agy_/, '');
    if (!convId || getTranscriptPath(convId)) {
      // Only start when a transcript path resolves to a real conversation id.
      if (!convId) return;
    }
    const timer = setInterval(() => this.drain(childSessionId, ctx), 1000);
    this.tails.set(childSessionId, { timer, emitted: new Set(), parentSessionId, directory, convId });
  }

  private drain(childSessionId: string, ctx: AcpOverlayContext): void {
    const tail = this.tails.get(childSessionId);
    if (!tail) return;
    const session = ctx.getSession(childSessionId);
    // Do not drain while a parent turn is not active? Legacy tails on parent activity;
    // polling only emits newly seen messages, and stop is driven by parent turn end.
    const messages = loadTranscriptMessages(tail.convId, childSessionId, {
      getDefaultModelId: () => 'gemini-4-neon-high',
    });
    for (const msg of messages) {
      const id = typeof (msg as DynamicRecord).id === 'string' ? (msg as DynamicRecord).id as string : '';
      if (!id || tail.emitted.has(id)) continue;
      tail.emitted.add(id);
      ctx.emitEvent({
        type: 'session.message',
        data: { sessionID: childSessionId, message: msg },
        properties: { sessionID: childSessionId },
      }, tail.directory || 'global');
    }
    void session;
  }

  stopLiveTail(childSessionId: string, _opts?: { finalDrain?: boolean; outcome?: 'succeeded' | 'failed' }): void {
    const tail = this.tails.get(childSessionId);
    if (!tail) return;
    clearInterval(tail.timer);
    this.tails.delete(childSessionId);
  }

  stopChildTailsForParent(parentSessionId: string, _outcome?: 'succeeded' | 'failed'): void {
    for (const [id, tail] of this.tails) {
      if (tail.parentSessionId === parentSessionId) {
        clearInterval(tail.timer);
        this.tails.delete(id);
      }
    }
  }

  isTailing(childSessionId: string): boolean {
    return this.tails.has(childSessionId);
  }

  close(): void {
    for (const tail of this.tails.values()) clearInterval(tail.timer);
    this.tails.clear();
  }
}
