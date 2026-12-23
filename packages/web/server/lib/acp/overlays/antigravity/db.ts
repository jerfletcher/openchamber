import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export type GeminiDb = DatabaseSync;

export class GeminiDbAccess {
  private cached: DatabaseSync | null | undefined;
  private readonly injected: (() => DatabaseSync | null) | undefined;
  constructor(injected?: () => DatabaseSync | null) { this.injected = injected; }

  getGeminiDb(): DatabaseSync | null {
      if (this.injected) return this.injected();
      if (this.cached !== undefined) return this.cached;
      const geminiDbPath = path.join(process.env.HOME || os.homedir(), '.gemini', 'antigravity-cli', 'conversation_summaries.db');
      if (!fs.existsSync(geminiDbPath)) {
        this.cached = null;
        return null;
      }
      try {
        this.cached = new DatabaseSync(geminiDbPath, { readOnly: true });
      } catch (e) {
        console.warn('[acp-bridge] Error opening conversation_summaries.db:', e instanceof Error ? e.message : String(e));
        this.cached = null;
      }
      return this.cached;
  }
}
