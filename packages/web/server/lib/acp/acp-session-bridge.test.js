import { describe, it, expect, beforeEach } from 'bun:test';
import { AcpSessionBridge, buildPromptBlocks, buildPromptPayload, serializeSessionForDisk } from './acp-session-bridge.js';
import EventEmitter from 'events';

class MockRuntime extends EventEmitter {
  constructor() {
    super();
    this.sessions = new Map();
    this.createCallCount = 0;
  }
  async createSession({ agentId, cwd, resumeSessionId }) {
    this.createCallCount++;
    this.lastAgentId = agentId;
    this.lastResume = resumeSessionId;
    this.models = [];
    const id = `mock_acp_${Math.random().toString(36).slice(2, 6)}`;
    this.sessions.set(id, { agentId, cwd });
    return { sessionId: id, agentId };
  }
  isSessionAlive(sessionId) {
    return this.sessions.has(sessionId);
  }
  getSession(sessionId) {
    const s = this.sessions.get(sessionId);
    return s ? { sessionId, ...s } : null;
  }
  async cancel(sessionId) {}
  async setModel(sessionId, modelId) {
    (this.models ||= []).push(modelId);
    return { sessionId, modelId };
  }
  async prompt(sessionId, blocks, onChunk) {
    this.lastBlocks = blocks;
    const text = blocks.map((b) => b.text || '').join('');
    onChunk({ type: 'thought', delta: 'Thinking about the problem...' });
    if (text.includes('use tool')) {
      onChunk({ type: 'tool', tool: { name: 'read_file', input: { Path: '/test.txt' } } });
    }
    onChunk({ type: 'text', delta: 'Here is the answer.' });
    return { status: 'ok', usage: { inputTokens: 100, outputTokens: 7, thoughtTokens: 3, cachedReadTokens: 50, cachedWriteTokens: 0 } };
  }
  closeSession(sessionId) {
    this.sessions.delete(sessionId);
  }
}

describe('AcpSessionBridge', () => {
  let bridge;
  let mockRuntime;

  beforeEach(() => {
    mockRuntime = new MockRuntime();
    bridge = new AcpSessionBridge({
      runtime: mockRuntime,
      dataDir: `/tmp/acp-test-${Date.now()}`,
    });
  });

  it('creates an ACP session with expected fields and emits session.created', () => {
    const events = [];
    bridge.on('event', (ev) => events.push(ev));

    const session = bridge.createSession({
      title: 'Test Session',
      directory: '/tmp/test',
    });

    expect(session.id.startsWith('ses_agy_')).toBe(true);
    expect(session.title).toBe('Test Session');
    expect(session.agent).toBe('antigravity');
    expect(bridge.isAcpSession(session.id)).toBe(true);

    const createdEvent = events.find((e) => e.type === 'session.created');
    expect(createdEvent).toBeDefined();
    expect(createdEvent.properties.info.id).toBe(session.id);
  });

  it('starts a turn, creates messages, and streams parts to event stream', async () => {
    const events = [];
    bridge.on('event', (ev) => events.push(ev));

    const session = bridge.createSession({ title: 'Stream Test' });
    const userMsg = await bridge.startTurn(session.id, { text: 'Hello ACP' });

    expect(userMsg).toBeDefined();
    expect(userMsg.text).toBe('Hello ACP');
    expect(userMsg.sessionID).toBe(session.id);

    // Give background turn a moment to process
    await new Promise((r) => setTimeout(r, 100));

    // Verify events were emitted
    const types = events.map((e) => e.type);
    expect(types).toContain('session.execution.started');
    expect(types).toContain('session.step.started');
    expect(types).toContain('session.text.started');
    expect(types).toContain('session.text.delta');
    expect(types).toContain('session.execution.succeeded');

    // Verify message list retrieval
    const messages = bridge.getMessages(session.id);
    expect(messages.data.length).toBeGreaterThanOrEqual(2);
  });

  it('aborts an active turn cleanly', async () => {
    const events = [];
    bridge.on('event', (ev) => events.push(ev));

    const session = bridge.createSession({ title: 'Abort Test' });
    // Replace prompt with a slow promise
    mockRuntime.prompt = () => new Promise((resolve) => setTimeout(resolve, 5000));

    await bridge.startTurn(session.id, { text: 'Long running task' });
    expect(bridge.activeTurns.has(session.id)).toBe(true);

    const aborted = bridge.abortTurn(session.id);
    expect(aborted).toBe(true);
    expect(bridge.activeTurns.has(session.id)).toBe(false);

    const idleEvent = events.find((e) => e.type === 'session.idle' && e.properties.outcome === 'interrupted');
    expect(idleEvent).toBeDefined();
  });

  it('deletes a session and emits session.deleted', () => {
    const events = [];
    bridge.on('event', (ev) => events.push(ev));

    const session = bridge.createSession({ title: 'Delete Test' });
    expect(bridge.getSession(session.id)).toBeDefined();

    const ok = bridge.deleteSession(session.id);
    expect(ok).toBe(true);
    expect(bridge.getSession(session.id)).toBeNull();

    const deletedEvent = events.find((e) => e.type === 'session.deleted');
    expect(deletedEvent).toBeDefined();
    expect(deletedEvent.properties.sessionID).toBe(session.id);
  });

  it('reuses the same ACP process across Turn 1 and Turn 2', async () => {
    const session = bridge.createSession({ title: 'Multi-turn Test' });

    // Turn 1
    await bridge.startTurn(session.id, { text: 'Turn 1 prompt' });
    await new Promise((r) => setTimeout(r, 80));
    expect(mockRuntime.createCallCount).toBe(1);
    const acpId1 = session.acpSessionId;
    expect(acpId1).toBeDefined();

    // Turn 2
    await bridge.startTurn(session.id, { text: 'Turn 2 prompt' });
    await new Promise((r) => setTimeout(r, 80));
    // Verify no new ACP session was created
    expect(mockRuntime.createCallCount).toBe(1);
    expect(session.acpSessionId).toBe(acpId1);
  });

  it('queues a message sent mid-response and delivers it after the active turn completes', async () => {
    let promptCount = 0;
    const delayedRuntime = new MockRuntime();
    delayedRuntime.prompt = async (_acpSid, _blocks, onChunk) => {
      promptCount += 1;
      const idx = promptCount;
      await new Promise((r) => setTimeout(r, idx === 1 ? 60 : 10));
      onChunk({ type: 'text', delta: `reply-${idx}` });
      return { status: 'ok', usage: { inputTokens: 10, outputTokens: 2, thoughtTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0 } };
    };

    const qBridge = new AcpSessionBridge({ runtime: delayedRuntime, dataDir: `/tmp/acp-test-queue-${Date.now()}` });
    const events = [];
    qBridge.subscribeEvent((evt) => events.push(evt));

    const session = qBridge.createSession({ title: 'Queue Test' });
    const first = await qBridge.startTurn(session.id, { text: 'First prompt' });
    expect(first).toBeDefined();

    // Send second message while first turn is still running
    const queued = await qBridge.startTurn(session.id, { text: 'Queued prompt' });
    expect(queued).toBeDefined();
    expect(queued.text).toBe('Queued prompt');
    expect(events.some((e) => e.type === 'session.inbox.enqueued' && e.data?.inboxID === queued.id)).toBe(true);

    // Wait for both turns to finish
    await new Promise((r) => setTimeout(r, 180));
    expect(promptCount).toBe(2);
    expect(session.messages.filter((m) => m.type === 'user').map((m) => m.text)).toEqual([
      'First prompt',
      'Queued prompt',
    ]);
    const assistantTexts = session.messages
      .filter((m) => m.type === 'assistant')
      .map((m) => m.content.find((p) => p.type === 'text')?.text);
    expect(assistantTexts).toEqual(['reply-1', 'reply-2']);
  });

  it('properly formats tool parts with name, time, and completed status', async () => {
    const session = bridge.createSession({ title: 'Tool Test' });
    await bridge.startTurn(session.id, { text: 'Please use tool now' });
    await new Promise((r) => setTimeout(r, 80));

    const messages = bridge.getMessages(session.id, { order: 'asc' });
    const assistantMsg = messages.data.find((m) => m.type === 'assistant');
    expect(assistantMsg).toBeDefined();

    const toolPart = assistantMsg.content.find((p) => p.type === 'tool');
    expect(toolPart).toBeDefined();
    expect(toolPart.name).toBe('read_file');
    expect(toolPart.tool).toBe('read_file');
    expect(toolPart.executed).toBe(true);
    expect(toolPart.time.created).toBeDefined();
    expect(toolPart.time.completed).toBeDefined();
    expect(toolPart.state.status).toBe('completed');
  });

  it('respects order asc and desc in getMessages', () => {
    const session = bridge.createSession({ title: 'Order Test' });
    session.messages = [
      { id: 'msg_1', time: { created: 100 } },
      { id: 'msg_2', time: { created: 200 } },
      { id: 'msg_3', time: { created: 300 } },
    ];

    const desc = bridge.getMessages(session.id, { order: 'desc' });
    expect(desc.data.map((m) => m.id)).toEqual(['msg_3', 'msg_2', 'msg_1']);

    const asc = bridge.getMessages(session.id, { order: 'asc' });
    expect(asc.data.map((m) => m.id)).toEqual(['msg_1', 'msg_2', 'msg_3']);
  });

  it('sanitizes legacy tool parts missing time or name so projection does not crash', () => {
    const session = bridge.createSession({ title: 'Sanitize Test' });
    session.messages = [
      {
        id: 'msg_legacy_a',
        type: 'assistant',
        time: { created: 100, completed: 200 },
        content: [
          {
            id: 'call_1',
            type: 'tool',
            tool: 'read_file',
            state: { status: 'running', input: { path: 'a.txt' } },
            // missing time, missing name, missing executed
          },
        ],
      },
    ];

    const res = bridge.getMessages(session.id, { order: 'asc' });
    const part = res.data[0].content[0];
    expect(part.name).toBe('read_file');
    expect(part.tool).toBe('read_file');
    expect(part.time).toBeDefined();
    expect(part.time.ran).toBeDefined();
    expect(part.time.completed).toBeDefined();
    expect(part.executed).toBe(true);
    expect(part.state.status).toBe('completed');
  });

  it('loads and lists historical Gemini CLI sessions from conversation_summaries.db', () => {
    const historical = bridge.getGeminiHistorySessions();
    expect(Array.isArray(historical)).toBe(true);
    expect(historical.length).toBeGreaterThan(0);

    const first = historical[0];
    expect(first.id.startsWith('ses_agy_')).toBe(true);
    expect(first.agent).toBe('antigravity');
    expect(first.model.providerID).toBe('antigravity');
    expect(typeof first.time.viewed).toBe('number');
    expect(first.time.viewed).toBe(first.time.updated);

    expect(bridge.isAcpSession(first.id)).toBe(true);

    // Ensure subagent conversations either carry parentID (pointing to a listed/active parent) or are excluded if orphaned
    const db = bridge._getGeminiDb();
    if (db) {
      const subRows = db.prepare(`
        SELECT conversation_id, parent_conversation_id, nesting_depth FROM conversation_summaries
        WHERE step_count > 0 AND (parent_conversation_id != '' OR nesting_depth > 0)
        LIMIT 20
      `).all();
      const byId = new Map(historical.map((s) => [s.id, s]));
      for (const row of subRows) {
        const entry = byId.get(`ses_agy_${row.conversation_id}`);
        if (entry) {
          expect(entry.parentID).toBe(`ses_agy_${row.parent_conversation_id}`);
          expect(byId.has(entry.parentID)).toBe(true);
        }
      }
    }
  });

  it('lazy-loads transcript messages for historical Gemini session', () => {
    const convId = '2f243661-e209-4f76-beaa-86d65bf0683a';
    const sessionId = `ses_agy_${convId}`;
    const session = bridge.getSession(sessionId);

    expect(session).toBeDefined();
    expect(session.id).toBe(sessionId);
    expect(session.agent).toBe('antigravity');
    expect(typeof session.time.viewed).toBe('number');
    expect(session.time.viewed).toBe(session.time.updated);
    expect(Array.isArray(session.messages)).toBe(true);
    expect(session.messages.length).toBeGreaterThan(0);

    const firstMsg = session.messages[0];
    expect(firstMsg.type).toBe('user');
    expect(firstMsg.content[0].type).toBe('text');

    const asstMsg = session.messages.find((m) => m.type === 'assistant');
    if (asstMsg) {
      expect(asstMsg.role).toBe('assistant');
      expect(asstMsg.model).toBeDefined();
      expect(asstMsg.model.providerID).toBe('antigravity');
      expect(asstMsg.model.id).toBe('gemini-4-neon-high');
    }
  });

  it('guarantees historical messages project cleanly with projection.projectMessages', async () => {
    const { projectMessages } = await import('../../../../ui/src/lib/opencode/projection.ts');
    const convId = '2f243661-e209-4f76-beaa-86d65bf0683a';
    const sessionId = `ses_agy_${convId}`;
    const session = bridge.getSession(sessionId);
    expect(session).toBeDefined();

    const projected = projectMessages(session.messages, session.id);
    expect(Array.isArray(projected)).toBe(true);
    expect(projected.length).toBe(session.messages.length);
    for (const item of projected) {
      expect(item.message.id).toBeDefined();
      expect(Array.isArray(item.parts)).toBe(true);
    }
  });

  it('records real token usage from the prompt result', async () => {
    const session = bridge.createSession({ title: 'Usage' });
    await bridge.startTurn(session.id, { text: 'hi' });
    await new Promise((r) => setTimeout(r, 80));
    const asst = session.messages.find((m) => m.type === 'assistant');
    expect(asst.tokens).toEqual({ input: 100, output: 7, reasoning: 3, cache: { read: 50, write: 0 } });
    expect(session.tokens.input).toBe(100);
  });

  it('maps the reasoning variant to the agy model tier', async () => {
    const session = bridge.createSession({ title: 'Variant' });
    bridge.switchModel(session.id, { id: 'gemini-4-argon', providerID: 'antigravity', variant: 'high' });
    await bridge.startTurn(session.id, { text: 'hi' });
    await new Promise((r) => setTimeout(r, 80));
    expect(mockRuntime.models).toContain('gemini-4-argon-high');
  });

  it('resumes historical sessions natively via the conversation id', async () => {
    const session = bridge.createSession({ title: 'Resume' });
    session.geminiConvId = 'conv-123';
    await bridge.startTurn(session.id, { text: 'hi' });
    await new Promise((r) => setTimeout(r, 80));
    expect(mockRuntime.lastResume).toBe('conv-123');
  });

  it('builds ACP blocks for image and text attachments when the agent advertises them', () => {
    const blocks = buildPromptBlocks('see', [
      { mime: 'image/png', url: 'data:image/png;base64,AAAA' },
      { mime: 'text/plain', filename: 'a.txt', url: `data:text/plain;base64,${Buffer.from('hello').toString('base64')}` },
    ], { image: true, embeddedContext: true });
    expect(blocks[0]).toEqual({ type: 'text', text: 'see' });
    expect(blocks[1]).toEqual({ type: 'image', data: 'AAAA', mimeType: 'image/png' });
    expect(blocks[2].resource.text).toBe('hello');
  });

  it('never sends an image block to an agent that did not advertise image support', () => {
    // ACP treats an omitted prompt capability as UNSUPPORTED, so this agent may
    // only receive text and resource_link blocks.
    const { blocks, notices } = buildPromptPayload('see', [
      { mime: 'image/png', filename: 'shot.png', url: 'data:image/png;base64,AAAA' },
    ], {});
    expect(blocks).toEqual([
      { type: 'text', text: 'see' },
      { type: 'text', text: '[Image attachment "shot.png" omitted: the agent did not advertise the "image" prompt capability.]' },
    ]);
    expect(blocks.some((block) => block.type === 'image')).toBe(false);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ capability: 'image', name: 'shot.png' });
  });

  it('degrades an embedded resource to a text reference without embeddedContext', () => {
    const { blocks, notices } = buildPromptPayload('see', [
      { mime: 'text/plain', filename: 'a.txt', url: `data:text/plain;base64,${Buffer.from('hello').toString('base64')}` },
    ], { image: true });
    expect(blocks.some((block) => block.type === 'resource')).toBe(false);
    expect(notices[0]).toMatchObject({ capability: 'embeddedContext', kind: 'File' });
    expect(blocks[1].text).toContain('"embeddedContext" prompt capability');
  });

  it('gates audio on its own capability and keeps resource_link as the baseline', () => {
    const withoutAudio = buildPromptPayload('see', [
      { mime: 'audio/wav', filename: 'clip.wav', url: 'data:audio/wav;base64,AAAA' },
      { uri: 'file:///repo/notes.md', name: 'notes.md' },
    ], { image: true, embeddedContext: true });
    expect(withoutAudio.blocks.some((block) => block.type === 'audio')).toBe(false);
    expect(withoutAudio.notices[0]).toMatchObject({ capability: 'audio' });
    // URL-only attachments need no capability at all.
    expect(withoutAudio.blocks).toContainEqual({ type: 'resource_link', uri: 'file:///repo/notes.md', name: 'notes.md' });

    const withAudio = buildPromptPayload('see', [
      { mime: 'audio/wav', filename: 'clip.wav', url: 'data:audio/wav;base64,AAAA' },
    ], { audio: true });
    expect(withAudio.blocks).toContainEqual({ type: 'audio', data: 'AAAA', mimeType: 'audio/wav' });
    expect(withAudio.notices).toHaveLength(0);
  });

  it('supports general multi-agent ACP configurations (e.g. claude-code) and catalog augmentation', async () => {
    expect(bridge.isAcpAgent('antigravity')).toBe(true);
    expect(bridge.isAcpAgent('claude-code')).toBe(true);
    expect(bridge.isAcpProvider('claude-code')).toBe(true);
    expect(bridge.resolveAcpAgent({ agent: 'claude-code' })?.id).toBe('claude-code');

    const session = bridge.createSession({ agent: 'claude-code' });
    expect(session.id.startsWith('ses_acp_claude-code_')).toBe(true);
    expect(session.agent).toBe('claude-code');
    expect(session.model).toEqual({ id: 'claude-sonnet-4-6', providerID: 'claude-code' });

    await bridge.startTurn(session.id, { text: 'Hello Claude ACP' });
    await new Promise((r) => setTimeout(r, 80));

    expect(mockRuntime.lastAgentId).toBe('claude-code');
    const asst = session.messages.find((m) => m.type === 'assistant');
    expect(asst.agent).toBe('claude-code');
    expect(asst.model.providerID).toBe('claude-code');

    const aug = bridge.getCatalogAugmentation();
    expect(aug.agents.some((a) => a.id === 'antigravity')).toBe(true);
    expect(aug.providers.some((p) => p.id === 'antigravity')).toBe(true);
    expect(aug.models.some((m) => m.id === 'antigravity/gemini-4-neon-high' && m.variants.length === 3)).toBe(true);
  });

  it('emits wire events with id, created, and location that pass the UI event-pipeline wireEventSchema', async () => {
    const { classifyStreamPayload } = await import('../../../../ui/src/sync/event-pipeline.ts');
    const captured = [];
    const injected = [];
    bridge.setEventHub({
      injectEvent(evt) {
        injected.push(evt);
      },
    });
    bridge.subscribeEvent((evt) => captured.push(evt));

    const session = bridge.createSession({ title: 'Live Wire Test', directory: '/repo/test' });
    await bridge.startTurn(session.id, { text: 'use tool please', directory: '/repo/test' });
    await new Promise((r) => setTimeout(r, 90));

    expect(injected.length).toBeGreaterThan(0);
    expect(injected.every((e) => e.spaceId === 'acp')).toBe(true);

    const syncEvents = [];
    for (const wire of captured) {
      expect(typeof wire.id).toBe('string');
      expect(wire.id.startsWith('evt_')).toBe(true);
      const classified = classifyStreamPayload(wire, '/repo/test');
      if (classified.kind === 'events') {
        syncEvents.push(...classified.events.map((e) => e.event));
      }
    }

    const syncTypes = syncEvents.map((e) => e.type);
    expect(syncTypes).toContain('session.created');
    expect(syncTypes).toContain('session.status');
    expect(syncTypes).toContain('message.updated');
    expect(syncTypes).toContain('message.part.updated');
    expect(syncTypes).toContain('message.part.delta');
    expect(syncTypes).toContain('message.tool.transition');
    expect(syncTypes).toContain('message.patched');
    expect(syncTypes).toContain('session.idle');
  });
});

describe('AcpSessionBridge permission prompts', () => {
  let bridge;
  let runtime;
  let broadcasts;

  const permissionRequest = (overrides = {}) => ({
    requestId: 'perm_1',
    sessionId: 'mock_acp_child',
    toolCall: { toolCallId: 'call_1', title: 'Run the tests', kind: 'execute' },
    options: [
      { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once', consent: true },
      { optionId: 'reject-once', name: 'Reject', kind: 'reject_once', consent: false },
    ],
    createdAt: 1,
    settle: () => true,
    ...overrides,
  });

  beforeEach(() => {
    runtime = new MockRuntime();
    const answers = [];
    runtime.answers = answers;
    runtime.respondToPermission = (acpSessionId, requestId, optionId) => {
      answers.push({ acpSessionId, requestId, optionId });
      return { requestId, outcome: optionId === null ? 'cancelled' : 'selected', ...(optionId === null ? {} : { optionId }) };
    };
    const cancellations = [];
    runtime.cancellations = cancellations;
    runtime.cancelPendingPermissions = (acpSessionId) => { cancellations.push(acpSessionId); return 1; };

    bridge = new AcpSessionBridge({ runtime, dataDir: `/tmp/acp-perm-test-${Date.now()}-${Math.random().toString(36).slice(2, 6)}` });
    broadcasts = [];
    bridge.setUiBroadcaster((payload) => broadcasts.push(payload));
  });

  const seedSession = () => {
    const session = bridge.createSession({ id: 'ses_ui_1', directory: '/repo', agent: 'antigravity' });
    session.acpSessionId = 'mock_acp_child';
    return session;
  };

  it('announces the request to the UI and keeps it bound to the OpenChamber session', () => {
    seedSession();
    runtime.emit('permission_request', permissionRequest());

    expect(broadcasts).toHaveLength(1);
    expect(broadcasts[0]).toMatchObject({
      type: 'openchamber:acp-permission-asked',
      properties: {
        sessionID: 'ses_ui_1',
        requestId: 'perm_1',
        directory: '/repo',
        toolCall: { toolCallId: 'call_1', title: 'Run the tests' },
      },
    });
    expect(broadcasts[0].properties.options[0]).toMatchObject({ optionId: 'allow-once', consent: true });
    expect(bridge.listPendingPermissions('ses_ui_1')).toHaveLength(1);
  });

  it('answers through the ACP session id the runtime knows, not the UI session id', () => {
    seedSession();
    runtime.emit('permission_request', permissionRequest());

    const result = bridge.respondToPermission('ses_ui_1', 'perm_1', 'allow-once');
    expect(result).toMatchObject({ outcome: 'selected', optionId: 'allow-once' });
    expect(runtime.answers).toEqual([{ acpSessionId: 'mock_acp_child', requestId: 'perm_1', optionId: 'allow-once' }]);
  });

  it('dismissing sends the cancelled answer', () => {
    seedSession();
    runtime.emit('permission_request', permissionRequest());

    expect(bridge.respondToPermission('ses_ui_1', 'perm_1', null)).toMatchObject({ outcome: 'cancelled' });
    expect(runtime.answers).toEqual([{ acpSessionId: 'mock_acp_child', requestId: 'perm_1', optionId: null }]);
  });

  it('rejects a reply bound to another session or an unknown request', () => {
    seedSession();
    runtime.emit('permission_request', permissionRequest());

    expect(() => bridge.respondToPermission('ses_other', 'perm_1', 'allow-once')).toThrow(/not pending/);
    expect(() => bridge.respondToPermission('ses_ui_1', 'perm_404', 'allow-once')).toThrow(/not pending/);
    expect(runtime.answers).toEqual([]);
  });

  it('settling clears the prompt and announces how it ended', () => {
    seedSession();
    runtime.emit('permission_request', permissionRequest());
    runtime.emit('permission_settled', {
      requestId: 'perm_1',
      sessionId: 'mock_acp_child',
      outcome: { outcome: { outcome: 'selected', optionId: 'allow-once' } },
    });

    expect(bridge.listPendingPermissions('ses_ui_1')).toEqual([]);
    expect(broadcasts.at(-1)).toEqual({
      type: 'openchamber:acp-permission-settled',
      properties: {
        sessionID: 'ses_ui_1',
        requestId: 'perm_1',
        acpSessionId: 'mock_acp_child',
        outcome: 'selected',
        optionId: 'allow-once',
      },
    });
  });

  it('cancels a request that has no UI session rather than leaving the agent blocked', () => {
    runtime.emit('permission_request', permissionRequest({ sessionId: 'acp_headless' }));

    expect(runtime.cancellations).toEqual(['acp_headless']);
    expect(bridge.pendingPermissions.size).toBe(0);
    expect(broadcasts).toEqual([]);
  });
});

describe('AcpSessionBridge P0/P1 fixes', () => {
  const makeTestDir = () => `/tmp/acp-p0p1-test-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

  it('finalizes reasoning and text parts and sets session.outcome on failure and abort', async () => {
    const events = [];
    const failRuntime = {
      getRegisteredAgents: () => [{ id: 'antigravity', providerId: 'antigravity', defaultModel: 'gemini-3.8-flash' }],
      createSession: async () => ({ sessionId: 'acp_fail_1', promptCapabilities: {} }),
      isSessionAlive: () => true,
      getSession: () => ({ sessionId: 'acp_fail_1', promptCapabilities: {} }),
      setModel: async () => ({}),
      cancel: async () => ({}),
      prompt: async (_id, _blocks, onChunk) => {
        onChunk({ type: 'thought', delta: 'thinking before crash' });
        throw new Error('Upstream exploded');
      },
    };
    const bridge = new AcpSessionBridge({ runtime: failRuntime, dataDir: makeTestDir() });
    bridge.subscribeEvent((e) => events.push(e));
    const ses = bridge.createSession({ id: 'ses_fail', directory: '/repo', agent: 'antigravity' });
    await bridge.startTurn(ses.id, { text: 'crash' });
    await new Promise((r) => setTimeout(r, 40));

    expect(ses.outcome).toBe('failed');
    expect(ses.error?.message).toBe('Upstream exploded');
    const aMsg = ses.messages.find((m) => m.type === 'assistant');
    const rPart = aMsg.content.find((p) => p.type === 'reasoning');
    expect(typeof rPart.time.end).toBe('number');
    expect(events.some((e) => e.type === 'session.reasoning.ended' && e.data?.ordinal === 0)).toBe(true);
    expect(events.some((e) => e.type === 'session.idle' && e.properties?.outcome === 'failed')).toBe(true);

    // Abort case while streaming both reasoning and text
    events.length = 0;
    let triggerChunk;
    const abortRuntime = {
      getRegisteredAgents: () => [{ id: 'antigravity', providerId: 'antigravity', defaultModel: 'gemini-3.8-flash' }],
      createSession: async () => ({ sessionId: 'acp_abort_1', promptCapabilities: {} }),
      isSessionAlive: () => true,
      getSession: () => ({ sessionId: 'acp_abort_1', promptCapabilities: {} }),
      setModel: async () => ({}),
      cancel: async () => ({}),
      prompt: (_id, _blocks, onChunk) => new Promise((resolve) => {
        triggerChunk = () => {
          onChunk({ type: 'text', delta: 'partial answer' });
        };
        setTimeout(() => resolve({ usage: {} }), 500);
      }),
    };
    const bridge2 = new AcpSessionBridge({ runtime: abortRuntime, dataDir: makeTestDir() });
    bridge2.subscribeEvent((e) => events.push(e));
    const ses2 = bridge2.createSession({ id: 'ses_abort', directory: '/repo', agent: 'antigravity' });
    await bridge2.startTurn(ses2.id, { text: 'abort me' });
    await new Promise((r) => setTimeout(r, 20));
    triggerChunk();
    expect(bridge2.abortTurn(ses2.id)).toBe(true);

    expect(ses2.outcome).toBe('interrupted');
    const aMsg2 = ses2.messages.find((m) => m.type === 'assistant');
    const tPart2 = aMsg2.content.find((p) => p.type === 'text');
    expect(typeof tPart2.time.end).toBe('number');
    expect(events.some((e) => e.type === 'session.text.ended' && e.data?.ordinal === 0 && e.data?.text === 'partial answer')).toBe(true);
  });

  it('does not clobber session.model in switchAgent when providerID already matches', () => {
    const bridge = new AcpSessionBridge({
      runtime: { getRegisteredAgents: () => [{ id: 'antigravity', providerId: 'antigravity', defaultModel: 'gemini-3.8-flash' }] },
      dataDir: makeTestDir(),
    });
    const ses = bridge.createSession({ id: 'ses_sw', directory: '/repo', agent: 'antigravity' });
    bridge.switchModel(ses.id, { id: 'gemini-4-argon', providerID: 'antigravity', variant: 'high' });
    bridge.switchAgent(ses.id, 'antigravity');
    expect(ses.model).toEqual({ id: 'gemini-4-argon', providerID: 'antigravity', variant: 'high' });
  });

  it('preserves ACP tool identity, handles in_progress updates, and serializes diff blocks', async () => {
    const events = [];
    const runtime = {
      getRegisteredAgents: () => [{ id: 'antigravity', providerId: 'antigravity', defaultModel: 'gemini-3.8-flash' }],
      createSession: async () => ({ sessionId: 'acp_tool_1', promptCapabilities: {} }),
      isSessionAlive: () => true,
      getSession: () => ({ sessionId: 'acp_tool_1', promptCapabilities: {} }),
      setModel: async () => ({}),
      prompt: async (_id, _blocks, onChunk) => {
        onChunk({
          type: 'tool',
          tool: {
            toolCallId: 'call_edit_1',
            kind: 'edit',
            title: 'Edit src/app.ts',
            locations: [{ path: 'src/app.ts', line: 10 }],
            rawInput: { path: 'src/app.ts' },
          },
        });
        onChunk({
          type: 'tool_update',
          update: {
            toolCallId: 'call_edit_1',
            status: 'in_progress',
            title: 'Editing src/app.ts...',
          },
        });
        onChunk({
          type: 'tool_update',
          update: {
            toolCallId: 'call_edit_1',
            status: 'completed',
            content: [{ type: 'diff', path: 'src/app.ts', oldText: 'const a = 1;', newText: 'const a = 2;' }],
          },
        });
        return { usage: {} };
      },
    };
    const bridge = new AcpSessionBridge({ runtime, dataDir: makeTestDir() });
    bridge.subscribeEvent((e) => events.push(e));
    const ses = bridge.createSession({ id: 'ses_tool', directory: '/repo', agent: 'antigravity' });
    await bridge.startTurn(ses.id, { text: 'edit file' });
    await new Promise((r) => setTimeout(r, 40));

    const aMsg = ses.messages.find((m) => m.type === 'assistant');
    const toolPart = aMsg.content.find((p) => p.type === 'tool');
    expect(toolPart.name).toBe('edit');
    expect(toolPart.kind).toBe('edit');
    expect(toolPart.title).toBe('Editing src/app.ts...');
    expect(toolPart.locations).toEqual([{ path: 'src/app.ts', line: 10 }]);
    expect(toolPart.rawInput).toEqual({ path: 'src/app.ts' });
    expect(toolPart.state.output).toContain('--- a/src/app.ts');
    expect(toolPart.state.output).toContain('-const a = 1;');
    expect(toolPart.state.output).toContain('+const a = 2;');
    expect(toolPart.state.metadata.filediff).toEqual({
      file: 'src/app.ts',
      before: 'const a = 1;',
      after: 'const a = 2;',
    });
    expect(events.some((e) => e.type === 'session.tool.progress' && e.data?.status === 'in_progress')).toBe(true);
  });

  it('tracks dynamic reasoningOrdinal and textOrdinal across tool calls', async () => {
    const events = [];
    const runtime = {
      getRegisteredAgents: () => [{ id: 'antigravity', providerId: 'antigravity', defaultModel: 'gemini-3.8-flash' }],
      createSession: async () => ({ sessionId: 'acp_ord_1', promptCapabilities: {} }),
      isSessionAlive: () => true,
      getSession: () => ({ sessionId: 'acp_ord_1', promptCapabilities: {} }),
      setModel: async () => ({}),
      prompt: async (_id, _blocks, onChunk) => {
        onChunk({ type: 'thought', delta: 'think 0' });
        onChunk({ type: 'text', delta: 'text 0' });
        onChunk({ type: 'tool', tool: { toolCallId: 'c1', kind: 'read', title: 'Read' } });
        onChunk({ type: 'tool_update', update: { toolCallId: 'c1', status: 'completed', content: ['ok'] } });
        onChunk({ type: 'thought', delta: 'think 1' });
        onChunk({ type: 'text', delta: 'text 1' });
        return { usage: {} };
      },
    };
    const bridge = new AcpSessionBridge({ runtime, dataDir: makeTestDir() });
    bridge.subscribeEvent((e) => events.push(e));
    const ses = bridge.createSession({ id: 'ses_ord', directory: '/repo', agent: 'antigravity' });
    await bridge.startTurn(ses.id, { text: 'multi-step' });
    await new Promise((r) => setTimeout(r, 40));

    const aMsg = ses.messages.find((m) => m.type === 'assistant');
    const reasonings = aMsg.content.filter((p) => p.type === 'reasoning');
    const texts = aMsg.content.filter((p) => p.type === 'text');
    expect(reasonings.map((r) => r.id)).toEqual([`${aMsg.id}:reasoning:0`, `${aMsg.id}:reasoning:1`]);
    expect(texts.map((t) => t.id)).toEqual([`${aMsg.id}:text:0`, `${aMsg.id}:text:1`]);
    expect(events.filter((e) => e.type === 'session.reasoning.started').map((e) => e.data.ordinal)).toEqual([0, 1]);
    expect(events.filter((e) => e.type === 'session.text.started').map((e) => e.data.ordinal)).toEqual([0, 1]);
  });

  it('wires setConfigOption for model/thought_level/mode, forwards openchamber:acp-* chunks, and prepends synthetic context', async () => {
    const events = [];
    const configCalls = [];
    let capturedPromptBlocks = null;
    const runtime = {
      getRegisteredAgents: () => [{ id: 'antigravity', providerId: 'antigravity', defaultModel: 'gemini-3.8-flash' }],
      createSession: async () => ({
        sessionId: 'acp_cfg_1',
        promptCapabilities: {},
        configOptions: [{ id: 'mode', currentValue: 'code', options: [{ value: 'code', name: 'Code' }] }],
      }),
      isSessionAlive: () => true,
      getSession: () => ({ sessionId: 'acp_cfg_1', promptCapabilities: {} }),
      setConfigOption: async (sid, cid, val) => {
        configCalls.push({ sid, cid, val });
        return { success: true, configOptions: [{ id: cid, currentValue: val }] };
      },
      setModel: async () => ({}),
      prompt: async (_id, blocks, onChunk) => {
        capturedPromptBlocks = blocks;
        onChunk({ type: 'plan', entries: [{ content: 'Step 1', priority: 'high', status: 'in_progress' }] });
        onChunk({ type: 'mode', modeId: 'architect' });
        onChunk({ type: 'config_options', configOptions: [{ id: 'thought_level', currentValue: 'high' }] });
        onChunk({ type: 'commands', availableCommands: [{ name: 'plan', description: 'Create plan' }] });
        onChunk({ type: 'text', delta: 'done' });
        return { usage: {} };
      },
    };
    const bridge = new AcpSessionBridge({ runtime, dataDir: makeTestDir() });
    bridge.subscribeEvent((e) => events.push(e));
    const ses = bridge.createSession({ id: 'ses_cfg', directory: '/repo', agent: 'antigravity' });
    bridge.switchModel(ses.id, { id: 'gemini-4-argon', providerID: 'antigravity', variant: 'high' });
    const syn = bridge.addSyntheticContext(ses.id, { id: 'syn_1', text: 'System reminder: follow rules.' });
    expect(syn).toEqual({ ok: true, id: 'syn_1', sessionID: ses.id });

    await bridge.startTurn(ses.id, { text: 'hello' });
    await new Promise((r) => setTimeout(r, 40));

    expect(configCalls).toContainEqual({ sid: 'acp_cfg_1', cid: 'model', val: 'gemini-4-argon' });
    expect(configCalls).toContainEqual({ sid: 'acp_cfg_1', cid: 'thought_level', val: 'high' });
    expect(capturedPromptBlocks[0]).toEqual({ type: 'text', text: 'System reminder: follow rules.' });
    expect(capturedPromptBlocks[1]).toEqual({ type: 'text', text: 'hello' });
    expect(ses.pendingSyntheticContext).toEqual([]);
    expect(ses.acpPlan).toEqual([{ content: 'Step 1', priority: 'high', status: 'in_progress' }]);
    expect(ses.currentModeId).toBe('architect');
    expect(ses.availableCommands).toEqual([{ name: 'plan', description: 'Create plan' }]);
    expect(events.some((e) => e.type === 'openchamber:acp-plan' && e.properties?.sessionID === ses.id)).toBe(true);
    expect(events.some((e) => e.type === 'openchamber:acp-mode' && e.properties?.modeId === 'architect')).toBe(true);
    expect(events.some((e) => e.type === 'openchamber:acp-config-options')).toBe(true);
    expect(events.some((e) => e.type === 'openchamber:acp-commands')).toBe(true);
  });
});

describe('AcpSessionBridge interactive ask_question -> form.created/settled', () => {
  const makeTestDir = () => `/tmp/acp-q-bridge-test-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

  const questionRequest = (overrides = {}) => ({
    requestId: 'qst_1',
    sessionId: 'mock_acp_q',
    method: 'elicitation/create',
    title: 'Confirm environment',
    fields: [
      {
        key: 'env',
        type: 'string',
        title: 'Environment',
        required: true,
        options: [{ value: 'staging', label: 'Staging' }, { value: 'prod', label: 'Prod' }],
      },
    ],
    rawParams: {},
    createdAt: 1,
    settle: () => true,
    ...overrides,
  });

  it('emits form.created and form.replied wire events that pass UI classifyStreamPayload', async () => {
    const { classifyStreamPayload } = await import('../../../../ui/src/sync/event-pipeline.ts');
    const runtime = new MockRuntime();
    const answers = [];
    runtime.respondToQuestion = (acpSessionId, requestId, answer) => {
      answers.push({ acpSessionId, requestId, answer });
      return { requestId, outcome: answer === null ? 'cancelled' : 'accepted', ...(answer ? { answer } : {}) };
    };
    runtime.cancelPendingQuestions = () => 1;

    const bridge = new AcpSessionBridge({ runtime, dataDir: makeTestDir() });
    const captured = [];
    bridge.subscribeEvent((evt) => captured.push(evt));

    const ses = bridge.createSession({ id: 'ses_ui_q', directory: '/repo/q', agent: 'antigravity' });
    ses.acpSessionId = 'mock_acp_q';

    runtime.emit('question_request', questionRequest());
    expect(bridge.listPendingForms('ses_ui_q')).toHaveLength(1);
    const form = bridge.listPendingForms('ses_ui_q')[0];
    expect(form.id.startsWith('frm_')).toBe(true);
    expect(form.sessionID).toBe('ses_ui_q');

    const createdWire = captured.find((e) => e.type === 'form.created');
    expect(createdWire).toBeDefined();
    const classifiedCreated = classifyStreamPayload(createdWire, '/repo/q');
    expect(classifiedCreated.kind).toBe('events');
    expect(classifiedCreated.events[0].event.type).toBe('form.created');

    const replyRes = bridge.respondToQuestion('ses_ui_q', form.id, { env: 'staging' });
    expect(replyRes).toMatchObject({ outcome: 'accepted', answer: { env: 'staging' } });
    expect(answers).toEqual([{ acpSessionId: 'mock_acp_q', requestId: 'qst_1', answer: { env: 'staging' } }]);

    runtime.emit('question_settled', {
      requestId: 'qst_1',
      sessionId: 'mock_acp_q',
      outcome: { action: 'accept', content: { env: 'staging' } },
    });
    expect(bridge.listPendingForms('ses_ui_q')).toEqual([]);

    const repliedWire = captured.find((e) => e.type === 'form.replied');
    expect(repliedWire).toBeDefined();
    const classifiedSettled = classifyStreamPayload(repliedWire, '/repo/q');
    expect(classifiedSettled.events[0].event).toEqual({
      type: 'form.settled',
      properties: { sessionID: 'ses_ui_q', formID: form.id, disposition: 'replied' },
    });
  });

  it('emits form.cancelled on dismissal and cancels orphaned requests with no UI session', () => {
    const runtime = new MockRuntime();
    const cancellations = [];
    runtime.cancelPendingQuestions = (acpId) => { cancellations.push(acpId); return 1; };
    runtime.respondToQuestion = (acpSessionId, requestId, answer) => ({
      requestId,
      outcome: answer === null ? 'cancelled' : 'accepted',
    });

    const bridge = new AcpSessionBridge({ runtime, dataDir: makeTestDir() });
    const captured = [];
    bridge.subscribeEvent((evt) => captured.push(evt));

    runtime.emit('question_request', questionRequest({ sessionId: 'acp_unknown' }));
    expect(cancellations).toEqual(['acp_unknown']);
    expect(bridge.pendingQuestions.size).toBe(0);

    const ses = bridge.createSession({ id: 'ses_ui_q2', directory: '/repo/q2', agent: 'antigravity' });
    ses.acpSessionId = 'mock_acp_q';
    runtime.emit('question_request', questionRequest({ requestId: 'qst_2' }));
    const form = bridge.listPendingForms('ses_ui_q2')[0];

    expect(bridge.respondToQuestion('ses_ui_q2', form.id, null)).toMatchObject({ outcome: 'cancelled' });
    runtime.emit('question_settled', {
      requestId: 'qst_2',
      sessionId: 'mock_acp_q',
      outcome: { action: 'cancel' },
    });
    expect(captured.some((e) => e.type === 'form.cancelled' && e.data?.id === form.id)).toBe(true);
  });
});

describe('AcpSessionBridge synthetic resume', () => {
  const makeTestDir = () => `/tmp/acp-syn-bridge-test-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const trackPrompts = (runtime) => {
    const calls = [];
    const orig = runtime.prompt.bind(runtime);
    runtime.prompt = async (acpSessionId, blocks, onChunk) => {
      calls.push({ acpSessionId, blocks });
      return orig(acpSessionId, blocks, onChunk);
    };
    return calls;
  };

  it('records synthetic message, emits UI-compatible event, and runs ACP turn without a user bubble when resume is true', async () => {
    const { translateWireEvent } = await import('../../../../ui/src/lib/opencode/events.ts');
    const { wireEventSchema } = await import('../../../../ui/src/lib/opencode/wire-admission.ts');
    const runtime = new MockRuntime();
    const promptCalls = trackPrompts(runtime);
    const bridge = new AcpSessionBridge({ runtime, dataDir: makeTestDir() });
    const captured = [];
    bridge.subscribeEvent((evt) => captured.push(evt));

    const ses = bridge.createSession({ id: 'ses_agy_syn1', directory: '/repo/syn', agent: 'antigravity' });
    const metadata = {
      openchamberUiBlockAnswer: {
        messageId: 'msg_assistant_1',
        block: 'block_1',
        answer: { choice: 'proceed' },
      },
    };

    const res = bridge.addSyntheticContext(ses.id, {
      id: 'msg_syn_1',
      text: 'Selected option: proceed',
      metadata,
      resume: true,
    });

    expect(res).toEqual({ ok: true, id: 'msg_syn_1', sessionID: ses.id });

    await new Promise((r) => setTimeout(r, 80));

    const messages = bridge.getMessages(ses.id, { order: 'asc' }).data;
    expect(messages.some((m) => m.role === 'user')).toBe(false);

    const synMsg = messages.find((m) => m.id === 'msg_syn_1');
    expect(synMsg).toBeDefined();
    expect(synMsg.role).toBe('synthetic');
    expect(synMsg.type).toBe('synthetic');
    expect(synMsg.sessionID).toBe(ses.id);
    expect(typeof synMsg.time?.created).toBe('number');
    expect(synMsg.text).toBe('Selected option: proceed');
    expect(synMsg.metadata).toEqual(metadata);

    const synWire = captured.find((e) => e.type === 'session.synthetic' && e.id === 'msg_syn_1');
    expect(synWire).toBeDefined();
    expect(wireEventSchema.safeParse(synWire).success).toBe(true);
    const translated = translateWireEvent(synWire);
    expect(translated).toHaveLength(1);
    expect(translated[0]).toMatchObject({
      type: 'message.updated',
      properties: {
        info: {
          id: 'msg_syn_1',
          sessionID: ses.id,
          role: 'synthetic',
          text: 'Selected option: proceed',
          metadata,
        },
      },
    });

    expect(promptCalls.length).toBe(1);
    expect(promptCalls[0].blocks).toEqual([{ type: 'text', text: 'Selected option: proceed' }]);
    expect(messages.some((m) => m.role === 'assistant')).toBe(true);
  });

  it('is idempotent when called again with the same id', async () => {
    const runtime = new MockRuntime();
    const promptCalls = trackPrompts(runtime);
    const bridge = new AcpSessionBridge({ runtime, dataDir: makeTestDir() });
    const ses = bridge.createSession({ id: 'ses_agy_syn2', directory: '/repo/syn', agent: 'antigravity' });

    const first = bridge.addSyntheticContext(ses.id, {
      id: 'msg_syn_dup',
      text: 'First answer',
      metadata: { openchamberUiBlockAnswer: { messageId: 'm1', block: 'b1', answer: 'yes' } },
      resume: true,
    });
    const second = bridge.addSyntheticContext(ses.id, {
      id: 'msg_syn_dup',
      text: 'First answer',
      metadata: { openchamberUiBlockAnswer: { messageId: 'm1', block: 'b1', answer: 'yes' } },
      resume: true,
    });

    expect(first).toEqual({ ok: true, id: 'msg_syn_dup', sessionID: ses.id });
    expect(second).toEqual({ ok: true, id: 'msg_syn_dup', sessionID: ses.id });

    await new Promise((r) => setTimeout(r, 80));

    expect(promptCalls.length).toBe(1);
    const synMsgs = bridge.getMessages(ses.id, { order: 'asc' }).data.filter((m) => m.id === 'msg_syn_dup');
    expect(synMsgs).toHaveLength(1);
  });

  it('queues synthetic resume turn behind an active turn without creating a user bubble', async () => {
    const runtime = new MockRuntime();
    const promptCalls = [];
    let resolveFirstTurn;
    const origPrompt = runtime.prompt.bind(runtime);
    let callIdx = 0;
    runtime.prompt = async (acpSessionId, blocks, onChunk) => {
      callIdx += 1;
      promptCalls.push({ acpSessionId, blocks });
      if (callIdx === 1) {
        await new Promise((r) => { resolveFirstTurn = r; });
        onChunk({ type: 'text', delta: 'First done' });
        return { stopReason: 'end_turn' };
      }
      return origPrompt(acpSessionId, blocks, onChunk);
    };

    const bridge = new AcpSessionBridge({ runtime, dataDir: makeTestDir() });
    const ses = bridge.createSession({ id: 'ses_agy_syn3', directory: '/repo/syn', agent: 'antigravity' });

    await bridge.startTurn(ses.id, { text: 'Initial prompt', directory: '/repo/syn' });
    await new Promise((r) => setTimeout(r, 20));
    expect(bridge.activeTurns.has(ses.id)).toBe(true);

    const synRes = bridge.addSyntheticContext(ses.id, {
      id: 'msg_syn_queued',
      text: 'Queued synthetic answer',
      metadata: { openchamberUiBlockAnswer: { messageId: 'm2', block: 'b2', answer: 'ok' } },
      resume: true,
    });
    expect(synRes).toEqual({ ok: true, id: 'msg_syn_queued', sessionID: ses.id });
    expect(bridge.pendingTurns.get(ses.id)?.length).toBe(1);

    // Retry while still queued should be idempotent
    const retryRes = bridge.addSyntheticContext(ses.id, {
      id: 'msg_syn_queued',
      text: 'Queued synthetic answer',
      resume: true,
    });
    expect(retryRes).toEqual({ ok: true, id: 'msg_syn_queued', sessionID: ses.id });
    expect(bridge.pendingTurns.get(ses.id)?.length).toBe(1);

    resolveFirstTurn();
    await new Promise((r) => setTimeout(r, 80));

    expect(promptCalls.length).toBe(2);
    expect(promptCalls[1].blocks).toEqual([{ type: 'text', text: 'Queued synthetic answer' }]);

    const messages = bridge.getMessages(ses.id, { order: 'asc' }).data;
    const userMessages = messages.filter((m) => m.role === 'user');
    expect(userMessages).toHaveLength(1);
    expect(userMessages[0].text).toBe('Initial prompt');
    expect(messages.some((m) => m.id === 'msg_syn_queued' && m.role === 'synthetic')).toBe(true);
  });

  it('preserves pendingSyntheticContext behavior when resume is falsy', () => {
    const runtime = new MockRuntime();
    const promptCalls = trackPrompts(runtime);
    const bridge = new AcpSessionBridge({ runtime, dataDir: makeTestDir() });
    const ses = bridge.createSession({ id: 'ses_agy_syn4', directory: '/repo/syn', agent: 'antigravity' });

    const res = bridge.addSyntheticContext(ses.id, {
      id: 'syn_ctx_1',
      text: 'Background note',
      resume: false,
    });

    expect(res).toEqual({ ok: true, id: 'syn_ctx_1', sessionID: ses.id });
    expect(ses.pendingSyntheticContext).toHaveLength(1);
    expect(ses.pendingSyntheticContext[0].text).toBe('Background note');
    expect(bridge.getMessages(ses.id).data).toHaveLength(0);
    expect(promptCalls.length).toBe(0);
  });
});

describe('AcpSessionBridge invoke_subagent and rawOutput fallback', () => {
  it('falls back to JSON.stringify or string when rawOutput has no output field', async () => {
    const runtime = new MockRuntime();
    runtime.prompt = async (_acpSessionId, _blocks, onChunk) => {
      onChunk({
        type: 'tool',
        tool: {
          toolCallId: 'call_raw_obj',
          name: 'custom_tool',
          rawInput: { foo: 'bar' },
        },
      });
      onChunk({
        type: 'tool_update',
        update: {
          toolCallId: 'call_raw_obj',
          status: 'completed',
          rawOutput: { status: 'launched', count: 2 },
        },
      });
      onChunk({
        type: 'tool',
        tool: {
          toolCallId: 'call_raw_str',
          name: 'custom_tool',
          rawInput: { foo: 'baz' },
        },
      });
      onChunk({
        type: 'tool_update',
        update: {
          toolCallId: 'call_raw_str',
          status: 'completed',
          rawOutput: 'plain string output',
        },
      });
      return { stopReason: 'end_turn' };
    };

    const bridge = new AcpSessionBridge({ runtime, dataDir: `/tmp/acp-test-raw-${Date.now()}` });
    const ses = bridge.createSession({ id: 'ses_agy_raw_fallback', directory: '/repo/raw', agent: 'antigravity' });
    await bridge.startTurn(ses.id, { text: 'test rawOutput', directory: '/repo/raw' });
    await new Promise((r) => setTimeout(r, 80));

    const messages = bridge.getMessages(ses.id, { order: 'asc' }).data;
    const assistant = messages.find((m) => m.role === 'assistant');
    const objTool = assistant.content.find((p) => p.callID === 'call_raw_obj');
    const strTool = assistant.content.find((p) => p.callID === 'call_raw_str');

    expect(objTool.state.output).toBe(JSON.stringify({ status: 'launched', count: 2 }, null, 2));
    expect(strTool.state.output).toBe('plain string output');
  });

  it('normalizes invoke_subagent to subagent, sets metadata.sessionID, and registers child session', async () => {
    const runtime = new MockRuntime();
    runtime.prompt = async (_acpSessionId, _blocks, onChunk) => {
      onChunk({
        type: 'tool',
        tool: {
          toolCallId: 'call_sub_1',
          name: 'invoke_subagent',
          rawInput: {
            Prompt: 'Inspect the bridge',
            Role: 'Codebase Researcher',
            TypeName: 'explore',
          },
        },
      });
      onChunk({
        type: 'tool_update',
        update: {
          toolCallId: 'call_sub_1',
          status: 'in_progress',
          rawOutput: {
            conversationId: 'child-conv-123',
            status: 'running',
          },
        },
      });
      onChunk({
        type: 'tool_update',
        update: {
          toolCallId: 'call_sub_1',
          status: 'completed',
          rawOutput: {
            conversationId: 'child-conv-123',
            status: 'done',
          },
        },
      });
      return { stopReason: 'end_turn' };
    };

    const bridge = new AcpSessionBridge({ runtime, dataDir: `/tmp/acp-test-sub-${Date.now()}` });
    const events = [];
    bridge.on('event', (ev) => events.push(ev));

    const ses = bridge.createSession({ id: 'ses_agy_parent_1', directory: '/repo/sub', agent: 'antigravity' });
    await bridge.startTurn(ses.id, { text: 'spawn subagent', directory: '/repo/sub' });
    await new Promise((r) => setTimeout(r, 80));

    const messages = bridge.getMessages(ses.id, { order: 'asc' }).data;
    const assistant = messages.find((m) => m.role === 'assistant');
    const subPart = assistant.content.find((p) => p.callID === 'call_sub_1');

    expect(subPart.name).toBe('subagent');
    expect(subPart.tool).toBe('subagent');
    expect(subPart.state.input).toEqual({
      Prompt: 'Inspect the bridge',
      Role: 'Codebase Researcher',
      TypeName: 'explore',
      prompt: 'Inspect the bridge',
      description: 'Codebase Researcher',
      subagent_type: 'explore',
      agent: 'explore',
    });
    expect(subPart.state.metadata.sessionID).toBe('ses_agy_child-conv-123');

    const childSession = bridge.sessions.get('ses_agy_child-conv-123');
    expect(childSession).toBeDefined();
    expect(childSession.parentID).toBe('ses_agy_parent_1');
    expect(childSession.title).toBe('Codebase Researcher');
    expect(childSession.agent).toBe('explore');
    expect(childSession.location).toEqual({ directory: '/repo/sub' });

    const childCreatedEvents = events.filter(
      (e) => e.type === 'session.created' && e.properties?.info?.id === 'ses_agy_child-conv-123',
    );
    expect(childCreatedEvents).toHaveLength(1);
    expect(childCreatedEvents[0].properties.info.parentID).toBe('ses_agy_parent_1');
    expect(typeof childCreatedEvents[0].created).toBe('number');
    expect(Number.isFinite(childCreatedEvents[0].created)).toBe(true);
    expect(childCreatedEvents[0].created).toBe(childSession.time.created);

    const toolProgress = events.find(
      (e) => e.type === 'session.tool.progress' && e.data?.id === 'call_sub_1',
    );
    expect(toolProgress.data.metadata.sessionID).toBe('ses_agy_child-conv-123');

    const toolSuccess = events.find(
      (e) => e.type === 'session.tool.success' && e.data?.id === 'call_sub_1',
    );
    expect(toolSuccess.data.metadata.sessionID).toBe('ses_agy_child-conv-123');
  });

  it('extracts conversationId from "Created the following subagent:" text output in tool_update', async () => {
    const runtime = new MockRuntime();
    runtime.prompt = async (_acpSessionId, _blocks, onChunk) => {
      onChunk({
        type: 'tool',
        tool: {
          toolCallId: 'call_sub_text_1',
          name: 'invoke_subagent',
          rawInput: {
            Prompt: 'Check logs',
            Role: 'Log Inspector',
            TypeName: 'explore',
          },
        },
      });
      onChunk({
        type: 'tool_update',
        update: {
          toolCallId: 'call_sub_text_1',
          status: 'completed',
          content: [
            {
              type: 'content',
              content: {
                type: 'text',
                text: 'Created the following subagent:\n{\n  "conversationId": "conv-from-text-456"\n}',
              },
            },
          ],
        },
      });
      return { stopReason: 'end_turn' };
    };

    const bridge = new AcpSessionBridge({ runtime, dataDir: `/tmp/acp-test-subtext-${Date.now()}` });
    const ses = bridge.createSession({ id: 'ses_agy_parent_text', directory: '/repo/sub', agent: 'antigravity' });
    await bridge.startTurn(ses.id, { text: 'spawn subagent', directory: '/repo/sub' });
    await new Promise((r) => setTimeout(r, 80));

    const messages = bridge.getMessages(ses.id, { order: 'asc' }).data;
    const assistant = messages.find((m) => m.role === 'assistant');
    const subPart = assistant.content.find((p) => p.callID === 'call_sub_text_1');

    expect(subPart.name).toBe('subagent');
    expect(subPart.state.metadata.sessionID).toBe('ses_agy_conv-from-text-456');
  });

  it('normalizes invoke_subagent and sets metadata.sessionID when loading historical Gemini transcript', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const os = await import('node:os');

    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-hist-home-'));
    const convId = 'hist-sub-conv-789';
    const logsDir = path.join(tmpHome, '.gemini', 'antigravity-cli', 'brain', convId, '.system_generated', 'logs');
    fs.mkdirSync(logsDir, { recursive: true });
    const transcriptLines = [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-12-08T00:00:00Z',
        content: '<USER_REQUEST>Run a subagent</USER_REQUEST>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        created_at: '2026-12-08T00:00:01Z',
        tool_calls: [
          {
            name: 'invoke_subagent',
            args: {
              Prompt: 'Analyze module',
              Role: 'Module Analyzer',
              TypeName: 'explore',
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        created_at: '2026-12-08T00:00:02Z',
        content: 'Created the following subagent:\n{\n  "conversationId": "child-hist-999"\n}',
      }),
    ];
    fs.writeFileSync(path.join(logsDir, 'transcript.jsonl'), transcriptLines.join('\n'), 'utf8');

    const prevHome = process.env.HOME;
    process.env.HOME = tmpHome;
    try {
      const bridge = new AcpSessionBridge({ runtime: new MockRuntime(), dataDir: path.join(tmpHome, 'data') });
      const msgs = bridge.loadTranscriptMessages(convId, `ses_agy_${convId}`);
      const asst = msgs.find((m) => m.role === 'assistant');
      expect(asst).toBeDefined();
      const toolPart = asst.content.find((p) => p.type === 'tool');
      expect(toolPart).toBeDefined();
      expect(toolPart.name).toBe('subagent');
      expect(toolPart.tool).toBe('subagent');
      expect(toolPart.state.input).toEqual({
        Prompt: 'Analyze module',
        Role: 'Module Analyzer',
        TypeName: 'explore',
        prompt: 'Analyze module',
        description: 'Module Analyzer',
        subagent_type: 'explore',
        agent: 'explore',
      });
      expect(toolPart.state.metadata?.sessionID).toBe('ses_agy_child-hist-999');
    } finally {
      process.env.HOME = prevHome;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('falls back to conversation_summaries.db when tool_update has empty content & rawOutput and links parentID to session.id', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        preview TEXT,
        last_modified_time TEXT,
        workspace_uris TEXT,
        step_count INTEGER,
        parent_conversation_id TEXT,
        nesting_depth INTEGER
      );
    `);

    const nowMs = Date.now();
    // Already-linked child from an earlier tool part
    db.prepare(`
      INSERT INTO conversation_summaries (conversation_id, title, last_modified_time, step_count, parent_conversation_id, nesting_depth)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run('child-already-linked', 'First Child', String(nowMs - 2000), 3, 'gemini-parent-conv-1', 1);
    // Unlinked child created for the current tool call
    db.prepare(`
      INSERT INTO conversation_summaries (conversation_id, title, last_modified_time, step_count, parent_conversation_id, nesting_depth)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run('child-db-fallback-2', 'Second Child', String(nowMs + 500), 2, 'gemini-parent-conv-1', 1);

    const runtime = new MockRuntime();
    runtime.prompt = async (_acpSessionId, _blocks, onChunk) => {
      onChunk({
        type: 'tool',
        tool: {
          toolCallId: 'call_sub_empty_1',
          name: 'invoke_subagent',
          rawInput: {
            Prompt: 'Investigate DB fallback',
            Role: 'DB Fallback Inspector',
            TypeName: 'explore',
          },
        },
      });
      onChunk({
        type: 'tool_update',
        update: {
          toolCallId: 'call_sub_empty_1',
          status: 'in_progress',
          content: [],
        },
      });
      onChunk({
        type: 'tool_update',
        update: {
          toolCallId: 'call_sub_empty_1',
          status: 'completed',
          content: [],
        },
      });
      return { stopReason: 'end_turn' };
    };

    const bridge = new AcpSessionBridge({
      runtime,
      dataDir: `/tmp/acp-test-subdb-${Date.now()}`,
      getGeminiDb: () => db,
    });
    const events = [];
    bridge.on('event', (ev) => events.push(ev));

    const ses = bridge.createSession({
      id: 'ses_dac9_parent_1',
      directory: '/repo/subdb',
      agent: 'antigravity',
    });
    ses.geminiConvId = 'gemini-parent-conv-1';
    // Seed an earlier assistant message with an already-linked subagent tool part
    ses.messages.push({
      id: 'msg_prev_1',
      role: 'assistant',
      type: 'assistant',
      content: [
        {
          type: 'tool',
          id: 'call_prev_1',
          callID: 'call_prev_1',
          name: 'subagent',
          tool: 'subagent',
          state: {
            status: 'completed',
            metadata: { sessionID: 'ses_agy_child-already-linked' },
          },
        },
      ],
    });

    await bridge.startTurn(ses.id, { text: 'spawn subagent', directory: '/repo/subdb' });
    await new Promise((r) => setTimeout(r, 80));

    const messages = bridge.getMessages(ses.id, { order: 'asc' }).data;
    const assistant = messages.find((m) => m.id !== 'msg_prev_1' && m.role === 'assistant');
    const subPart = assistant.content.find((p) => p.callID === 'call_sub_empty_1');

    expect(subPart.state.metadata.sessionID).toBe('ses_agy_child-db-fallback-2');

    const childSession = bridge.sessions.get('ses_agy_child-db-fallback-2');
    expect(childSession).toBeDefined();
    expect(childSession.parentID).toBe('ses_dac9_parent_1');

    const toolProgress = events.find(
      (e) => e.type === 'session.tool.progress' && e.data?.id === 'call_sub_empty_1',
    );
    expect(toolProgress.data.metadata.sessionID).toBe('ses_agy_child-db-fallback-2');

    const toolSuccess = events.find(
      (e) => e.type === 'session.tool.success' && e.data?.id === 'call_sub_empty_1',
    );
    expect(toolSuccess.data.metadata.sessionID).toBe('ses_agy_child-db-fallback-2');
    db.close();
  });

  it('getGeminiHistorySessions resolves parentID to an existing OpenChamber session id via geminiConvId', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        preview TEXT,
        last_modified_time TEXT,
        workspace_uris TEXT,
        step_count INTEGER,
        parent_conversation_id TEXT,
        nesting_depth INTEGER
      );
    `);

    db.prepare(`
      INSERT INTO conversation_summaries (conversation_id, title, last_modified_time, workspace_uris, step_count, parent_conversation_id, nesting_depth)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      'hist-child-of-dac9',
      'Historical Child',
      '2026-12-08T05:00:00Z',
      JSON.stringify(['file:///repo/subdb']),
      4,
      'gemini-conv-dac9',
      1,
    );

    const bridge = new AcpSessionBridge({
      runtime: new MockRuntime(),
      dataDir: `/tmp/acp-test-histparent-${Date.now()}`,
      getGeminiDb: () => db,
    });

    const parentSession = bridge.createSession({
      id: 'ses_dac9_live_parent',
      directory: '/repo/subdb',
      agent: 'antigravity',
    });
    parentSession.geminiConvId = 'gemini-conv-dac9';

    const historical = bridge.getGeminiHistorySessions();
    const childEntry = historical.find((s) => s.id === 'ses_agy_hist-child-of-dac9');
    expect(childEntry).toBeDefined();
    expect(childEntry.parentID).toBe('ses_dac9_live_parent');
    db.close();
  });

  it('falls back to session.acpSessionId when geminiConvId is undefined on tool_update and in getGeminiHistorySessions', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        preview TEXT,
        last_modified_time TEXT,
        workspace_uris TEXT,
        step_count INTEGER,
        parent_conversation_id TEXT,
        nesting_depth INTEGER
      );
    `);

    const nowMs = Date.now();
    db.prepare(`
      INSERT INTO conversation_summaries (conversation_id, title, last_modified_time, workspace_uris, step_count, parent_conversation_id, nesting_depth)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      'child-acp-fallback-1',
      'ACP Fallback Child',
      String(nowMs + 500),
      JSON.stringify(['file:///repo/subdb']),
      2,
      'acp-parent-conv-1',
      1,
    );
    db.prepare(`
      INSERT INTO conversation_summaries (conversation_id, title, last_modified_time, workspace_uris, step_count, parent_conversation_id, nesting_depth)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      'hist-child-acp-parent',
      'Historical ACP Child',
      '2026-12-08T05:10:00Z',
      JSON.stringify(['file:///repo/subdb']),
      3,
      'acp-parent-conv-1',
      1,
    );

    const runtime = new MockRuntime();
    runtime.createSession = async ({ agentId, cwd }) => {
      runtime.sessions.set('acp-parent-conv-1', { agentId, cwd });
      return { sessionId: 'acp-parent-conv-1', agentId };
    };
    runtime.prompt = async (_acpSessionId, _blocks, onChunk) => {
      onChunk({
        type: 'tool',
        tool: {
          toolCallId: 'call_sub_acp_1',
          name: 'invoke_subagent',
          rawInput: {
            Prompt: 'Investigate ACP fallback',
            Role: 'ACP Fallback Inspector',
            TypeName: 'explore',
          },
        },
      });
      onChunk({
        type: 'tool_update',
        update: {
          toolCallId: 'call_sub_acp_1',
          status: 'completed',
          content: [],
        },
      });
      return { stopReason: 'end_turn' };
    };

    const bridge = new AcpSessionBridge({
      runtime,
      dataDir: `/tmp/acp-test-acpid-${Date.now()}`,
      getGeminiDb: () => db,
    });

    const ses = bridge.createSession({
      id: 'ses_live_acp_parent_1',
      directory: '/repo/subdb',
      agent: 'antigravity',
    });
    ses.acpSessionId = 'acp-parent-conv-1';
    expect(ses.geminiConvId).toBeUndefined();

    // Verify getGeminiHistorySessions resolves parentID via acpSessionId before tool_update creates child-acp-fallback-1
    const historical = bridge.getGeminiHistorySessions();
    const histChild = historical.find((s) => s.id === 'ses_agy_hist-child-acp-parent');
    expect(histChild).toBeDefined();
    expect(histChild.parentID).toBe('ses_live_acp_parent_1');

    // Verify tool_update resolves metadata.sessionID from conversation_summaries.db via acpSessionId
    await bridge.startTurn(ses.id, { text: 'spawn subagent', directory: '/repo/subdb' });
    await new Promise((r) => setTimeout(r, 80));

    const messages = bridge.getMessages(ses.id, { order: 'asc' }).data;
    const assistant = messages.find((m) => m.role === 'assistant');
    const subPart = assistant.content.find((p) => p.callID === 'call_sub_acp_1');

    expect(subPart.state.metadata.sessionID).toBe('ses_agy_child-acp-fallback-1');
    const childSession = bridge.sessions.get('ses_agy_child-acp-fallback-1');
    expect(childSession).toBeDefined();
    expect(childSession.parentID).toBe('ses_live_acp_parent_1');
    db.close();
  });
});

describe('AcpSessionBridge time.viewed persistence', () => {
  it('initializes time.viewed in createSession, persists updates in updateSession, and backfills legacy sessions on loadFromDisk', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const os = await import('node:os');

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-viewed-'));
    try {
      const bridge = new AcpSessionBridge({ runtime: new MockRuntime(), dataDir });
      const created = bridge.createSession({ id: 'ses_agy_viewed_1', directory: '/repo/v', agent: 'antigravity' });
      expect(typeof created.time.viewed).toBe('number');
      expect(created.time.viewed).toBe(created.time.created);

      const newViewed = created.time.created + 50000;
      const ok = bridge.updateSession(created.id, { time: { viewed: newViewed } });
      expect(ok).toBe(true);
      expect(bridge.sessions.get(created.id).time.viewed).toBe(newViewed);
      await bridge.flushToDisk();

      // Reload from disk and verify viewed persisted
      const bridgeReloaded = new AcpSessionBridge({ runtime: new MockRuntime(), dataDir });
      expect(bridgeReloaded.sessions.get(created.id).time.viewed).toBe(newViewed);

      // Write a legacy session without time.viewed and verify loadFromDisk backfills viewed = idle
      const sessionsFile = path.join(dataDir, 'acp-sessions.json');
      const existing = JSON.parse(fs.readFileSync(sessionsFile, 'utf8'));
      existing.push({
        id: 'ses_agy_legacy_1',
        title: 'Legacy Session',
        directory: '/repo/legacy',
        location: { directory: '/repo/legacy' },
        agent: 'antigravity',
        time: { created: 1000, updated: 2000, idle: 3000 },
        messages: [],
      });
      fs.writeFileSync(sessionsFile, JSON.stringify(existing), 'utf8');

      const bridgeLegacy = new AcpSessionBridge({ runtime: new MockRuntime(), dataDir });
      expect(bridgeLegacy.sessions.get('ses_agy_legacy_1').time.viewed).toBe(3000);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('lazy-loads subagent stub transcript on getMessages(childSessionId)', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const os = await import('node:os');

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-subagent-lazy-'));
    try {
      const bridge = new AcpSessionBridge({ runtime: new MockRuntime(), dataDir });
      const childId = 'ses_agy_child_lazy_1';
      bridge.sessions.set(childId, {
        id: childId,
        parentID: 'ses_agy_parent_1',
        title: 'Lazy Subagent',
        directory: '/repo/lazy',
        location: { directory: '/repo/lazy' },
        agent: 'antigravity',
        time: { created: 1000, updated: 1000 },
        geminiConvId: 'child_lazy_1',
        isHistoricalGemini: true,
        messages: [],
      });

      const originalLoad = bridge.loadTranscriptMessages.bind(bridge);
      let loadCalls = 0;
      bridge.loadTranscriptMessages = (convId, sesId) => {
        loadCalls += 1;
        if (convId === 'child_lazy_1' && sesId === childId) {
          return [
            { id: 'msg_child_1', sessionID: childId, type: 'assistant', role: 'assistant', time: { created: 1001 }, content: [{ type: 'text', text: 'Subagent result' }] },
          ];
        }
        return originalLoad(convId, sesId);
      };

      const res = bridge.getMessages(childId, { order: 'asc' });
      expect(loadCalls).toBe(1);
      expect(res.data).toHaveLength(1);
      expect(res.data[0].content[0].text).toBe('Subagent result');
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('exposes getPendingInbox during mid-turn queue and updates time.viewed on startTurn', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const os = await import('node:os');

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-inbox-viewed-'));
    try {
      const delayedRuntime = new MockRuntime();
      let resolveFirst;
      delayedRuntime.prompt = () => new Promise((resolve) => {
        resolveFirst = () => resolve({ status: 'ok', usage: { inputTokens: 1, outputTokens: 1, thoughtTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0 } });
      });

      const bridge = new AcpSessionBridge({ runtime: delayedRuntime, dataDir });
      const events = [];
      bridge.subscribeEvent((evt) => events.push(evt));

      const session = bridge.createSession({ id: 'ses_agy_inbox_1', directory: '/repo/inbox', agent: 'antigravity' });
      session.time.viewed = 1;

      const first = await bridge.startTurn(session.id, { id: 'msg_first_1', text: 'First prompt' });
      expect(first.delivery).toBe('express');
      expect(session.time.viewed).toBeGreaterThan(1);

      const queued = await bridge.startTurn(session.id, { id: 'msg_queued_2', text: 'Second queued prompt' });
      expect(queued.delivery).toBe('queue');

      const inbox = bridge.getPendingInbox(session.id);
      expect(inbox).toHaveLength(1);
      expect(inbox[0]).toMatchObject({
        id: queued.id,
        sessionID: session.id,
        type: 'user',
        payload: { text: 'Second queued prompt' },
        delivery: 'queue',
      });

      const queuedEvt = events.find((e) => e.type === 'session.inbox.enqueued' && e.data?.inboxID === queued.id);
      expect(queuedEvt?.data?.item).toMatchObject({
        type: 'user',
        delivery: 'queue',
        payload: { text: 'Second queued prompt' },
      });

      if (resolveFirst) resolveFirst();
      await new Promise((r) => setTimeout(r, 40));
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('steers immediately on antigravity when a turn is already inPrompt and routes late tool_update to the earlier message', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const os = await import('node:os');

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-steer-'));
    try {
      const runtime = new MockRuntime();
      const cancelCalls = [];
      runtime.cancel = async (sid) => { cancelCalls.push(sid); };
      const prompts = [];
      runtime.prompt = (_sid, blocks, onChunk) => new Promise((resolve, reject) => {
        const text = blocks.map((b) => b.text || '').join('');
        prompts.push({ text, onChunk, resolve, reject });
      });

      const bridge = new AcpSessionBridge({ runtime, dataDir });
      const events = [];
      bridge.subscribeEvent((evt) => events.push(evt));

      const session = bridge.createSession({ id: 'ses_agy_steer_1', directory: '/repo/steer', agent: 'antigravity' });
      const first = await bridge.startTurn(session.id, { text: 'Start background task' });
      expect(first.delivery).toBe('express');
      await new Promise((r) => setTimeout(r, 15));
      expect(prompts).toHaveLength(1);

      // Start a tool call in Turn 1
      prompts[0].onChunk({ type: 'tool', tool: { toolCallId: 'bg_tool_1', kind: 'execute', title: 'sleep 4' } });
      const asst1 = session.messages.find((m) => m.type === 'assistant');
      expect(asst1).toBeDefined();

      // Send Turn 2 mid-turn while Turn 1 is inPrompt
      const second = await bridge.startTurn(session.id, { text: 'Quick question?' });
      expect(second.delivery).toBe('steer');
      expect(second.id).not.toBe(first.id);
      expect(cancelCalls).toEqual([]);
      expect(events.some((e) => e.type === 'session.inbox.enqueued' && e.data?.inboxID === second.id && e.data?.item?.delivery === 'steer')).toBe(true);
      await new Promise((r) => setTimeout(r, 15));
      expect(prompts).toHaveLength(2);

      // Turn 1 resolves (preempted by agy) — must NOT emit session.idle or clear activeTurns/busy
      prompts[0].resolve({ stopReason: 'end_turn', usage: {} });
      await new Promise((r) => setTimeout(r, 15));
      expect(bridge.activeTurns.has(session.id)).toBe(true);
      expect(session.time.busy).toBeDefined();
      expect(events.some((e) => e.type === 'session.idle')).toBe(false);

      // Late tool_update arrives during Turn 2 for Turn 1's tool
      prompts[1].onChunk({ type: 'tool_update', update: { toolCallId: 'bg_tool_1', status: 'completed', content: ['DONE'] } });
      const toolPart = asst1.content.find((p) => p.callID === 'bg_tool_1');
      expect(toolPart?.state?.status).toBe('completed');
      expect(events.some((e) => e.type === 'session.tool.success' && e.data?.id === 'bg_tool_1' && e.data?.assistantMessageID === asst1.id)).toBe(true);

      // Turn 2 completes cleanly
      prompts[1].onChunk({ type: 'text', delta: '4' });
      prompts[1].resolve({ stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 2, thoughtTokens: 0, cachedReadTokens: 0, cachedWriteTokens: 0 } });
      await new Promise((r) => setTimeout(r, 15));
      expect(bridge.activeTurns.has(session.id)).toBe(false);
      expect(session.time.busy).toBeUndefined();
      expect(session.outcome).toBe('succeeded');
      expect(events.filter((e) => e.type === 'session.idle')).toHaveLength(1);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('prevents stale/superseded turn errors and late abort settlements from clobbering a newer turn', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const os = await import('node:os');

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-stale-clobber-'));
    try {
      const runtime = new MockRuntime();
      const prompts = [];
      runtime.prompt = (_sid, blocks, onChunk) => new Promise((resolve, reject) => {
        prompts.push({ text: blocks.map((b) => b.text || '').join(''), onChunk, resolve, reject });
      });

      const bridge = new AcpSessionBridge({ runtime, dataDir });
      const events = [];
      bridge.subscribeEvent((evt) => events.push(evt));

      const session = bridge.createSession({ id: 'ses_agy_stale_1', directory: '/repo/stale', agent: 'antigravity' });

      // Rapid steer + error in superseded turn
      const u1 = await bridge.startTurn(session.id, { text: 't1' });
      await new Promise((r) => setTimeout(r, 15));
      const u2 = await bridge.startTurn(session.id, { text: 't2' });
      const u3 = await bridge.startTurn(session.id, { text: 't3' });
      expect(new Set([u1.id, u2.id, u3.id]).size).toBe(3);

      prompts[0].reject(new Error('late t1 error'));
      await new Promise((r) => setTimeout(r, 15));
      expect(bridge.activeTurns.has(session.id)).toBe(true);
      expect(session.outcome).toBeUndefined();
      expect(events.some((e) => e.type === 'session.execution.failed')).toBe(false);

      // Abort current turn and immediately start a new turn
      expect(bridge.abortTurn(session.id)).toBe(true);
      const u4 = await bridge.startTurn(session.id, { text: 't4' });
      await new Promise((r) => setTimeout(r, 15));
      const activeAfterU4 = bridge.activeTurns.get(session.id);
      expect(activeAfterU4).toBeDefined();

      // Aborted prompt settles later — must NOT delete u4 from activeTurns
      prompts[prompts.length - 2]?.resolve({ stopReason: 'cancelled' });
      await new Promise((r) => setTimeout(r, 15));
      expect(bridge.activeTurns.get(session.id)).toBe(activeAfterU4);
      expect(session.time.busy).toBeDefined();

      // Finish u4
      prompts[prompts.length - 1].onChunk({ type: 'text', delta: 'ok' });
      prompts[prompts.length - 1].resolve({ stopReason: 'end_turn', usage: {} });
      await new Promise((r) => setTimeout(r, 15));
      expect(u4.id).toBeDefined();
      expect(bridge.activeTurns.has(session.id)).toBe(false);
      expect(session.time.busy).toBeUndefined();
      expect(session.outcome).toBe('succeeded');
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('keeps queueing mid-turn prompts for non-antigravity ACP agents even while inPrompt', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const os = await import('node:os');

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-claude-queue-'));
    try {
      const runtime = new MockRuntime();
      const prompts = [];
      runtime.prompt = (_sid, blocks, onChunk) => new Promise((resolve) => {
        prompts.push({ text: blocks.map((b) => b.text || '').join(''), onChunk, resolve });
      });

      const bridge = new AcpSessionBridge({ runtime, dataDir });
      const session = bridge.createSession({ id: 'ses_acp_claude-code_q1', directory: '/repo/c', agent: 'claude-code' });
      const first = await bridge.startTurn(session.id, { text: 'First' });
      expect(first.delivery).toBe('express');
      await new Promise((r) => setTimeout(r, 15));
      expect(prompts).toHaveLength(1);

      const second = await bridge.startTurn(session.id, { text: 'Second' });
      expect(second.delivery).toBe('queue');
      expect(bridge.getPendingInbox(session.id)).toHaveLength(1);
      expect(prompts).toHaveLength(1);

      prompts[0].resolve({ usage: {} });
      await new Promise((r) => setTimeout(r, 20));
      expect(prompts).toHaveLength(2);
      prompts[1].resolve({ usage: {} });
      await new Promise((r) => setTimeout(r, 15));
      expect(bridge.activeTurns.has(session.id)).toBe(false);
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('AcpSessionBridge async atomic persistence & compaction', () => {
  it('compacts duplicate tool diff/rawInput/content fields and caps huge outputs without mutating live memory', () => {
    const hugeOutput = 'x'.repeat(40 * 1024);
    const liveSession = {
      id: 'ses_compact_1',
      agent: 'antigravity',
      messages: [
        {
          id: 'msg_1',
          role: 'assistant',
          content: [
            {
              type: 'tool',
              tool: 'edit_file',
              rawInput: { Path: '/a.ts', Target: 'old', Replacement: 'new' },
              state: {
                status: 'completed',
                input: { Path: '/a.ts', Target: 'old', Replacement: 'new' },
                output: '--- a/a.ts\n+++ b/a.ts\n-old\n+new',
                content: [{ type: 'text', text: '--- a/a.ts\n+++ b/a.ts\n-old\n+new' }],
                metadata: {
                  title: 'edit_file',
                  rawInput: { Path: '/a.ts', Target: 'old', Replacement: 'new' },
                  diffs: [{ path: '/a.ts', oldText: 'old', newText: 'new', unified: '--- a/a.ts\n+++ b/a.ts\n-old\n+new' }],
                  diff: '--- a/a.ts\n+++ b/a.ts\n-old\n+new',
                  filediff: { file: '/a.ts', before: 'old', after: 'new' },
                },
              },
            },
            {
              type: 'tool',
              tool: 'run_command',
              state: {
                status: 'completed',
                output: hugeOutput,
              },
            },
          ],
        },
      ],
    };

    const compacted = serializeSessionForDisk(liveSession);
    const editDisk = compacted.messages[0].content[0];
    expect(editDisk.rawInput).toBeUndefined();
    expect(editDisk.state.content).toBeUndefined();
    expect(editDisk.state.metadata.rawInput).toBeUndefined();
    expect(editDisk.state.metadata.diffs).toBeUndefined();
    expect(editDisk.state.metadata.diff).toBeUndefined();
    expect(editDisk.state.metadata.filediff).toBeUndefined();
    expect(editDisk.state.metadata.title).toBe('edit_file');
    expect(editDisk.state.output).toContain('--- a/a.ts');

    const cmdDisk = compacted.messages[0].content[1];
    expect(cmdDisk.state.output.length).toBeLessThan(hugeOutput.length);
    expect(cmdDisk.state.output).toContain('truncated');

    // Live in-memory session must remain completely intact for UI diff viewer
    const editLive = liveSession.messages[0].content[0];
    expect(editLive.state.metadata.filediff).toEqual({ file: '/a.ts', before: 'old', after: 'new' });
    expect(editLive.state.metadata.diffs).toHaveLength(1);
    expect(editLive.state.content).toHaveLength(1);
    expect(liveSession.messages[0].content[1].state.output.length).toBe(hugeOutput.length);
  });

  it('writes atomically via async debounce and leaves no temp files behind', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const os = await import('node:os');

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-atomic-save-'));
    try {
      const bridge = new AcpSessionBridge({ runtime: new MockRuntime(), dataDir });
      const created = bridge.createSession({ id: 'ses_atomic_1', directory: '/repo/a', agent: 'antigravity' });
      bridge.updateSession(created.id, { title: 'Updated Title' });
      await bridge.flushToDisk();

      const files = fs.readdirSync(dataDir);
      expect(files).toContain('acp-sessions.json');
      expect(files.filter((f) => f.endsWith('.tmp'))).toHaveLength(0);

      const savedRaw = fs.readFileSync(path.join(dataDir, 'acp-sessions.json'), 'utf8');
      // Compact JSON (no pretty-print newlines)
      expect(savedRaw.includes('\n')).toBe(false);
      const parsed = JSON.parse(savedRaw);
      expect(parsed).toHaveLength(1);
      expect(parsed[0].title).toBe('Updated Title');
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('falls back to acpSessionId when lazy-loading transcript.jsonl in getSession', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const os = await import('node:os');

    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-lazy-home-'));
    const dataDir = path.join(tmpHome, 'data');
    const convId = 'test-conv-lazy-123';
    const logsDir = path.join(tmpHome, '.gemini', 'antigravity-cli', 'brain', convId, '.system_generated', 'logs');
    const prevHome = process.env.HOME;
    process.env.HOME = tmpHome;
    try {
      fs.mkdirSync(logsDir, { recursive: true });
      fs.writeFileSync(
        path.join(logsDir, 'transcript.jsonl'),
        [
          JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: '2026-12-08T00:00:00Z', content: '<USER_REQUEST>hello from gemini</USER_REQUEST>' }),
          JSON.stringify({ step_index: 1, source: 'MODEL', created_at: '2026-12-08T00:00:01Z', content: 'hi back' }),
        ].join('\n'),
        'utf8',
      );

      const bridge = new AcpSessionBridge({ runtime: new MockRuntime(), dataDir });
      bridge.sessions.set('ses_lazy_acp_1', {
        id: 'ses_lazy_acp_1',
        acpSessionId: convId,
        title: 'Lazy Session',
        agent: 'antigravity',
        directory: '/repo/l',
        location: { directory: '/repo/l' },
        time: { created: 1, updated: 1 },
        messages: [],
      });

      const loaded = bridge.getSession('ses_lazy_acp_1');
      expect(loaded).not.toBeNull();
      expect(loaded.messages.length).toBeGreaterThanOrEqual(2);
    } finally {
      process.env.HOME = prevHome;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('populates sessionID, messageID, and state.time on historical transcript tool parts', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const os = await import('node:os');

    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-transcript-tool-'));
    const dataDir = path.join(tmpHome, 'data');
    const convId = 'test-conv-tool-schema';
    const logsDir = path.join(tmpHome, '.gemini', 'antigravity-cli', 'brain', convId, '.system_generated', 'logs');
    const prevHome = process.env.HOME;
    process.env.HOME = tmpHome;
    try {
      fs.mkdirSync(logsDir, { recursive: true });
      const tStart = '2026-12-10T01:00:00Z';
      const tEnd = '2026-12-10T01:00:05Z';
      fs.writeFileSync(
        path.join(logsDir, 'transcript.jsonl'),
        [
          JSON.stringify({ step_index: 0, type: 'USER_INPUT', created_at: tStart, content: '<USER_REQUEST>run subagent</USER_REQUEST>' }),
          JSON.stringify({
            step_index: 1,
            source: 'MODEL',
            created_at: tStart,
            tool_calls: [{ name: 'invoke_subagent', args: { Role: 'Explorer', TypeName: 'explore', Prompt: 'inspect' } }],
          }),
          JSON.stringify({
            step_index: 2,
            source: 'MODEL',
            type: 'GENERIC',
            created_at: tEnd,
            content: 'Created the following subagent:\n{\n  "conversationId": "child-hist-99"\n}',
          }),
        ].join('\n'),
        'utf8',
      );

      const bridge = new AcpSessionBridge({ runtime: new MockRuntime(), dataDir });
      const messages = bridge.loadTranscriptMessages(convId, 'ses_agy_parent_hist');
      const assistant = messages.find((m) => m.role === 'assistant');
      expect(assistant).toBeDefined();
      const toolPart = assistant.content.find((p) => p.type === 'tool');
      expect(toolPart).toBeDefined();
      expect(toolPart.sessionID).toBe('ses_agy_parent_hist');
      expect(toolPart.messageID).toBe(assistant.id);
      expect(toolPart.state.time).toEqual({
        start: new Date(tStart).getTime(),
        end: new Date(tEnd).getTime(),
      });
      expect(toolPart.state.metadata?.sessionID).toBe('ses_agy_child-hist-99');
    } finally {
      process.env.HOME = prevHome;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});

describe('AcpSessionBridge title sync & deduplication', () => {
  it('forwards live session_info_update titles (during and after prompt), emits session.renamed, and persists', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const os = await import('node:os');

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-title-live-'));
    try {
      const runtime = new MockRuntime();
      runtime.createSession = async ({ agentId, cwd }) => {
        runtime.sessions.set('conv-live-title-1', { agentId, cwd });
        return { sessionId: 'conv-live-title-1', agentId };
      };
      runtime.prompt = async (acpSessionId, _blocks, onChunk) => {
        // Simulate runtime firing both runtime-level session_title and onChunk title
        runtime.emit('session_title', { sessionId: acpSessionId, title: 'Coloring Remix Engagement' });
        onChunk({ type: 'title', title: 'Coloring Remix Engagement' });
        onChunk({ type: 'text', delta: 'Checked engagement.' });
        return { stopReason: 'end_turn' };
      };

      const bridge = new AcpSessionBridge({ runtime, dataDir });
      const renamedEvents = [];
      bridge.on('event', (ev) => {
        if (ev.type === 'session.renamed') renamedEvents.push(ev);
      });

      const session = bridge.createSession({
        id: 'ses_live_title_1',
        directory: '/repo/title',
        agent: 'antigravity',
      });
      await bridge.startTurn(session.id, { text: 'How is coloring remix engagement now across Pinterest and site?', directory: '/repo/title' });
      await new Promise((r) => setTimeout(r, 80));

      expect(session.title).toBe('Coloring Remix Engagement');
      // Only one session.renamed for the AI title (deduped between runtime event and onChunk)
      const aiRenames = renamedEvents.filter((e) => e.data?.title === 'Coloring Remix Engagement');
      expect(aiRenames).toHaveLength(1);
      expect(aiRenames[0].data.sessionID).toBe('ses_live_title_1');

      // Async post-turn session_info_update arrives after prompt() resolved
      runtime.emit('session_title', { sessionId: 'conv-live-title-1', title: 'Coloring Remix Engagement And Updates' });
      expect(session.title).toBe('Coloring Remix Engagement And Updates');
      expect(renamedEvents.some((e) => e.data?.title === 'Coloring Remix Engagement And Updates')).toBe(true);

      await bridge.flushToDisk();
      const reloaded = new AcpSessionBridge({ runtime: new MockRuntime(), dataDir });
      expect(reloaded.sessions.get('ses_live_title_1').title).toBe('Coloring Remix Engagement And Updates');
    } finally {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('syncs titles from conversation_summaries.db onto acpSessionId-linked sessions and deduplicates getGeminiHistorySessions while preserving child parentID', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const os = await import('node:os');
    const { DatabaseSync } = await import('node:sqlite');

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-title-db-'));
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT,
          preview TEXT,
          last_modified_time TEXT,
          workspace_uris TEXT,
          step_count INTEGER,
          parent_conversation_id TEXT,
          nesting_depth INTEGER
        );
      `);
      db.prepare(`
        INSERT INTO conversation_summaries (conversation_id, title, preview, last_modified_time, workspace_uris, step_count, parent_conversation_id, nesting_depth)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        '784f5cb8-conv',
        'Coloring Remix Engagement And Updates',
        'How is coloring remix engagement now',
        '2026-12-19T01:00:00Z',
        JSON.stringify(['file:///repo/title']),
        8,
        null,
        0,
      );
      db.prepare(`
        INSERT INTO conversation_summaries (conversation_id, title, preview, last_modified_time, workspace_uris, step_count, parent_conversation_id, nesting_depth)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        'child-of-784f5cb8',
        'Analytics Subagent Check',
        'Check analytics',
        '2026-12-19T01:01:00Z',
        JSON.stringify(['file:///repo/title']),
        3,
        '784f5cb8-conv',
        1,
      );
      db.prepare(`
        INSERT INTO conversation_summaries (conversation_id, title, preview, last_modified_time, workspace_uris, step_count, parent_conversation_id, nesting_depth)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        'standalone-hist-1',
        'Standalone Historical Session',
        'Standalone preview',
        '2026-12-19T00:30:00Z',
        JSON.stringify(['file:///repo/title']),
        5,
        null,
        0,
      );

      const bridge = new AcpSessionBridge({
        runtime: new MockRuntime(),
        dataDir,
        getGeminiDb: () => db,
      });

      const renamedEvents = [];
      bridge.on('event', (ev) => {
        if (ev.type === 'session.renamed') renamedEvents.push(ev);
      });

      const existing = bridge.createSession({
        id: 'ses_d73eba2e_live',
        directory: '/repo/title',
        agent: 'antigravity',
      });
      existing.title = 'How is coloring remix engagement now';
      existing.acpSessionId = '784f5cb8-conv';

      const listed = bridge.listSessions('/repo/title');
      // Must NOT duplicate 784f5cb8-conv as ses_agy_784f5cb8-conv
      expect(listed.some((s) => s.id === 'ses_agy_784f5cb8-conv')).toBe(false);

      const liveEntry = listed.find((s) => s.id === 'ses_d73eba2e_live');
      expect(liveEntry).toBeDefined();
      expect(liveEntry.title).toBe('Coloring Remix Engagement And Updates');

      // Standalone historical session still appears
      expect(listed.some((s) => s.id === 'ses_agy_standalone-hist-1')).toBe(true);

      // Subagent child still resolves parentID to ses_d73eba2e_live
      const childEntry = listed.find((s) => s.id === 'ses_agy_child-of-784f5cb8');
      expect(childEntry).toBeDefined();
      expect(childEntry.parentID).toBe('ses_d73eba2e_live');

      // session.renamed emitted once for the DB title sync
      expect(renamedEvents).toHaveLength(1);
      expect(renamedEvents[0].data).toEqual({
        sessionID: 'ses_d73eba2e_live',
        title: 'Coloring Remix Engagement And Updates',
      });

      // Subsequent DB title change syncs via getSession() too
      db.prepare('UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?')
        .run('Updated DB Title Via GetSession', '784f5cb8-conv');
      const fetched = bridge.getSession('ses_d73eba2e_live');
      expect(fetched.title).toBe('Updated DB Title Via GetSession');
    } finally {
      db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('marks manual rename with customTitle: true and prevents DB, session_info_update, or turn-1 stub from overwriting it', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const os = await import('node:os');
    const { DatabaseSync } = await import('node:sqlite');

    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-title-custom-'));
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT,
          preview TEXT,
          last_modified_time TEXT,
          workspace_uris TEXT,
          step_count INTEGER,
          parent_conversation_id TEXT,
          nesting_depth INTEGER
        );
      `);
      db.prepare(`
        INSERT INTO conversation_summaries (conversation_id, title, preview, last_modified_time, workspace_uris, step_count, parent_conversation_id, nesting_depth)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        'conv-custom-1',
        'AGY Auto Generated Title',
        'Some prompt',
        '2026-12-19T02:00:00Z',
        JSON.stringify(['file:///repo/custom']),
        4,
        null,
        0,
      );

      const runtime = new MockRuntime();
      runtime.createSession = async ({ agentId, cwd }) => {
        runtime.sessions.set('conv-custom-1', { agentId, cwd });
        return { sessionId: 'conv-custom-1', agentId };
      };
      runtime.prompt = async (acpSessionId, _blocks, onChunk) => {
        runtime.emit('session_title', { sessionId: acpSessionId, title: 'AGY Live Title Override Attempt' });
        onChunk({ type: 'title', title: 'AGY Chunk Title Override Attempt' });
        onChunk({ type: 'text', delta: 'ok' });
        return { stopReason: 'end_turn' };
      };

      const bridge = new AcpSessionBridge({
        runtime,
        dataDir,
        getGeminiDb: () => db,
      });

      const renamedEvents = [];
      bridge.on('event', (ev) => {
        if (ev.type === 'session.renamed') renamedEvents.push(ev);
      });

      const session = bridge.createSession({
        id: 'ses_custom_rename_1',
        directory: '/repo/custom',
        agent: 'antigravity',
      });

      const updated = bridge.updateSession(session.id, { title: 'My Handcrafted Title' });
      expect(updated).toBe(true);
      expect(session.title).toBe('My Handcrafted Title');
      expect(session.customTitle).toBe(true);
      expect(renamedEvents).toHaveLength(1);
      expect(renamedEvents[0].data).toEqual({ sessionID: 'ses_custom_rename_1', title: 'My Handcrafted Title' });

      // Start turn 1 (stub + session_info_update + post-turn DB sync must NOT overwrite customTitle)
      await bridge.startTurn(session.id, { text: 'First prompt that must not overwrite manual title', directory: '/repo/custom' });
      await new Promise((r) => setTimeout(r, 80));

      expect(session.title).toBe('My Handcrafted Title');
      expect(session.acpSessionId).toBe('conv-custom-1');

      // listSessions & getSession DB sync must NOT overwrite customTitle (and still deduplicate)
      const listed = bridge.listSessions('/repo/custom');
      expect(listed.some((s) => s.id === 'ses_agy_conv-custom-1')).toBe(false);
      expect(listed.find((s) => s.id === 'ses_custom_rename_1').title).toBe('My Handcrafted Title');
      expect(bridge.getSession('ses_custom_rename_1').title).toBe('My Handcrafted Title');

      // Post-turn runtime event must NOT overwrite customTitle
      runtime.emit('session_title', { sessionId: 'conv-custom-1', title: 'Late Override Attempt' });
      expect(session.title).toBe('My Handcrafted Title');
      // Still only the original manual rename event
      expect(renamedEvents).toHaveLength(1);

      // Verify customTitle persists across reload
      await bridge.flushToDisk();
      const reloaded = new AcpSessionBridge({ runtime: new MockRuntime(), dataDir, getGeminiDb: () => db });
      const reloadedSession = reloaded.getSession('ses_custom_rename_1');
      expect(reloadedSession.customTitle).toBe(true);
      expect(reloadedSession.title).toBe('My Handcrafted Title');
    } finally {
      db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it('updates getCatalogAugmentation and emits catalog refresh when live availableModels arrive', async () => {
    const fs = await import('fs');
    const { AcpRuntime } = await import('./acp-runtime.js');
    const runtime = new AcpRuntime({ idleTtlMs: 0 });
    const dataDir = `/tmp/acp-test-catalog-${Date.now()}`;
    const localBridge = new AcpSessionBridge({ runtime, dataDir });
    const events = [];
    localBridge.on('event', (ev) => events.push(ev));

    try {
      const updated = runtime.updateAgentModels('antigravity', [
        { modelId: 'gemini-4-neon-xhigh', name: 'Gemini Neon (XHigh)' },
        { modelId: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
      ], 'gemini-4-neon-xhigh');
      expect(updated).toBe(true);

      const aug = localBridge.getCatalogAugmentation();
      const agyModels = aug.models.filter((m) => m.providerID === 'antigravity');
      expect(agyModels.map((m) => m.modelID)).toEqual(['gemini-4-neon-xhigh', 'claude-opus-5-5-high']);
      const agyAgent = aug.agents.find((a) => a.id === 'antigravity');
      expect(agyAgent?.model).toEqual({ providerID: 'antigravity', modelID: 'gemini-4-neon-xhigh' });

      const catalogEvent = events.find((e) => e.type === 'openchamber:acp-catalog-updated');
      expect(catalogEvent).toBeDefined();
      expect(catalogEvent.properties.defaultModel).toBe('gemini-4-neon-xhigh');
    } finally {
      runtime.closeAll();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('AcpSessionBridge subagent live transcript tailing', () => {
  it('getMessages picks up new lines appended to transcript.jsonl even after initial load', async () => {
    const fs = await import('fs');
    const os = await import('os');
    const path = await import('path');
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-tail-home-'));
    const origHome = process.env.HOME;
    process.env.HOME = tmpHome;

    const convId = 'child-conv-refresh-1';
    const childSessionId = `ses_agy_${convId}`;
    const logDir = path.join(tmpHome, '.gemini', 'antigravity-cli', 'brain', convId, '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const transcriptPath = path.join(logDir, 'transcript.jsonl');

    const dataDir = path.join(tmpHome, 'oc-data');
    fs.mkdirSync(dataDir, { recursive: true });
    const bridge = new AcpSessionBridge({ runtime: new MockRuntime(), dataDir });

    try {
      bridge.sessions.set(childSessionId, {
        id: childSessionId,
        parentID: 'ses_parent_1',
        title: 'Subagent',
        directory: '/repo/tail',
        location: { directory: '/repo/tail' },
        agent: 'explore',
        time: { created: Date.now(), updated: Date.now() },
        geminiConvId: convId,
        isHistoricalGemini: true,
        messages: [],
      });

      // Initially empty
      expect(bridge.getMessages(childSessionId, { order: 'asc' }).data).toEqual([]);

      // Write first turn to transcript.jsonl
      fs.writeFileSync(
        transcriptPath,
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          content: '<USER_REQUEST>Find the bug</USER_REQUEST>',
          created_at: '2026-12-19T00:00:00.000Z',
        }) + '\n',
      );

      const firstLoad = bridge.getMessages(childSessionId, { order: 'asc' }).data;
      expect(firstLoad).toHaveLength(1);
      expect(firstLoad[0].text).toBe('Find the bug');

      // Append assistant turn later (ensure mtime/size changes)
      const prevStat = fs.statSync(transcriptPath);
      fs.appendFileSync(
        transcriptPath,
        JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'GENERIC',
          content: 'Found it in foo.ts',
          created_at: '2026-12-19T00:00:01.000Z',
        }) + '\n',
      );
      const nextTime = new Date(prevStat.mtimeMs + 2000);
      fs.utimesSync(transcriptPath, nextTime, nextTime);

      const secondLoad = bridge.getMessages(childSessionId, { order: 'asc' }).data;
      expect(secondLoad).toHaveLength(2);
      expect(secondLoad[1].type).toBe('assistant');
      expect(secondLoad[1].content.some((p) => p.type === 'text' && p.text === 'Found it in foo.ts')).toBe(true);
    } finally {
      bridge.close();
      process.env.HOME = origHome;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it('tails active ses_agy_* child transcript live, emits wire events, and stops cleanly when parent turn ends', async () => {
    const fs = await import('fs');
    const os = await import('os');
    const path = await import('path');
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'acp-tail-live-'));
    const origHome = process.env.HOME;
    process.env.HOME = tmpHome;

    const convId = 'child-conv-live-1';
    const childSessionId = `ses_agy_${convId}`;
    const logDir = path.join(tmpHome, '.gemini', 'antigravity-cli', 'brain', convId, '.system_generated', 'logs');
    fs.mkdirSync(logDir, { recursive: true });
    const transcriptPath = path.join(logDir, 'transcript.jsonl');

    const dataDir = path.join(tmpHome, 'oc-data');
    fs.mkdirSync(dataDir, { recursive: true });

    let releaseParentTurn;
    const parentGate = new Promise((resolve) => {
      releaseParentTurn = resolve;
    });

    class SubagentMockRuntime extends MockRuntime {
      async prompt(sessionId, promptText, onChunk) {
        onChunk({
          type: 'tool',
          tool: {
            toolCallId: 'call_sub_1',
            name: 'invoke_subagent',
            rawInput: { TypeName: 'explore', Role: 'Code Researcher', Prompt: 'Inspect' },
          },
        });
        onChunk({
          type: 'tool_update',
          update: {
            toolCallId: 'call_sub_1',
            status: 'in_progress',
            rawOutput: { conversationId: convId },
          },
        });
        await parentGate;
        onChunk({
          type: 'tool_update',
          update: {
            toolCallId: 'call_sub_1',
            status: 'completed',
            content: [{ type: 'text', text: `conversationId: ${convId}` }],
          },
        });
        return { stopReason: 'end_turn' };
      }
    }

    const bridge = new AcpSessionBridge({ runtime: new SubagentMockRuntime(), dataDir });
    const captured = [];
    bridge.subscribeEvent((evt) => captured.push(evt));

    try {
      const parent = bridge.createSession({ title: 'Parent', directory: '/repo/tail' });
      const turnPromise = bridge.startTurn(parent.id, { text: 'Delegate work', directory: '/repo/tail' });

      // Wait for tool_update to link child and start tailing
      await new Promise((r) => setTimeout(r, 60));
      expect(bridge._subagentTails.has(childSessionId)).toBe(true);

      // Write child user + reasoning + tool_call to transcript.jsonl
      fs.writeFileSync(
        transcriptPath,
        [
          JSON.stringify({
            step_index: 0,
            type: 'USER_INPUT',
            content: '<USER_REQUEST>Inspect</USER_REQUEST>',
            created_at: '2026-12-19T00:00:00.000Z',
          }),
          JSON.stringify({
            step_index: 1,
            source: 'MODEL',
            thinking: 'Checking files',
            tool_calls: [{ name: 'read_file', args: { Path: '/repo/tail/a.ts' } }],
            created_at: '2026-12-19T00:00:01.000Z',
          }),
        ].join('\n') + '\n',
      );

      // Wait for poller to pick up newly created transcript.jsonl and attach watcher
      await new Promise((r) => setTimeout(r, 600));

      const childEvents1 = captured.filter((e) => e.data?.sessionID === childSessionId);
      expect(childEvents1.some((e) => e.type === 'session.execution.started')).toBe(true);
      expect(childEvents1.some((e) => e.type === 'session.inbox.enqueued')).toBe(true);
      expect(childEvents1.some((e) => e.type === 'session.step.started')).toBe(true);
      expect(childEvents1.some((e) => e.type === 'session.reasoning.ended' && e.data?.text === 'Checking files')).toBe(true);
      expect(childEvents1.some((e) => e.type === 'session.tool.called')).toBe(true);

      // Append final assistant text and finish parent turn
      const prevStat = fs.statSync(transcriptPath);
      fs.appendFileSync(
        transcriptPath,
        [
          JSON.stringify({
            step_index: 2,
            source: 'MODEL',
            type: 'GENERIC',
            content: 'file contents',
            created_at: '2026-12-19T00:00:02.000Z',
          }),
          JSON.stringify({
            step_index: 3,
            source: 'MODEL',
            type: 'GENERIC',
            content: 'All done!',
            created_at: '2026-12-19T00:00:03.000Z',
          }),
        ].join('\n') + '\n',
      );
      const nextTime = new Date(prevStat.mtimeMs + 2000);
      fs.utimesSync(transcriptPath, nextTime, nextTime);

      releaseParentTurn();
      await turnPromise;
      await new Promise((r) => setTimeout(r, 60));

      // Tailer must have stopped cleanly and drained final text + idle
      expect(bridge._subagentTails.has(childSessionId)).toBe(false);

      const childEvents2 = captured.filter((e) => e.data?.sessionID === childSessionId || e.properties?.sessionID === childSessionId);
      expect(childEvents2.some((e) => e.type === 'session.text.ended' && e.data?.text === 'All done!')).toBe(true);
      expect(childEvents2.some((e) => e.type === 'session.step.ended')).toBe(true);
      expect(childEvents2.some((e) => e.type === 'session.idle')).toBe(true);

      // Verify wire events classify cleanly through UI event pipeline
      const { classifyStreamPayload } = await import('../../../../ui/src/sync/event-pipeline.ts');
      const syncEvents = [];
      for (const wire of childEvents2) {
        const classified = classifyStreamPayload(wire, '/repo/tail');
        if (classified.kind === 'events') {
          syncEvents.push(...classified.events.map((e) => e.event));
        }
      }
      const syncTypes = syncEvents.map((e) => e.type);
      expect(syncTypes).toContain('session.status');
      expect(syncTypes).toContain('message.updated');
      expect(syncTypes).toContain('message.part.updated');
      expect(syncTypes).toContain('session.idle');

      // Ensure bridge.close() is idempotent
      bridge.close();
      expect(bridge._subagentTails.size).toBe(0);
    } finally {
      bridge.close();
      process.env.HOME = origHome;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});

describe('listSessionsWithRemote M4 merge', () => {
  it('merges native session/list with local sessions and dedupes by external id', async () => {
    const runtime = new MockRuntime();
    runtime.getAvailableAgents = () => [{ id: 'mock-acp' }];
    runtime.listRemoteSessions = async () => ({ supported: true, sessions: [
      { sessionId: 'sess_dup', title: 'Dup' },
      { sessionId: 'sess_novel', title: 'Novel Remote' },
    ] });
    const fs = await import('node:fs');
    const path = await import('node:path');
    const os = await import('node:os');
    const bridge = new AcpSessionBridge({ runtime, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'acp-remote-merge-')) });
    const local = bridge.createSession({ directory: '/repo/remote-merge', agent: 'mock-acp' });
    local.acpSessionId = 'sess_dup';
    const listed = await bridge.listSessionsWithRemote('/repo/remote-merge', 'mock-acp');
    expect(listed.filter((s) => s.id === local.id || s.acpSessionId === 'sess_dup')).toHaveLength(1);
    expect(listed.some((s) => s.id === 'ses_acp_mock-acp_sess_novel' && s.title === 'Novel Remote')).toBe(true);
    expect(listed.filter((s) => s.acpSessionId === 'sess_novel')).toHaveLength(1);
    expect(bridge.getSession('ses_acp_mock-acp_sess_novel')?.acpSessionId).toBe('sess_novel');
  });
});

describe('listSessionsWithRemote replay sync', () => {
  it('copies replayed messages from runtime session into bridge session', () => {
    const bridge = new AcpSessionBridge({ runtime: new MockRuntime(), dataDir: '/tmp/acp-replay-sync-test' });
    const local = bridge.createSession({ directory: '/repo/replay-sync', agent: 'mock-acp' });
    bridge._syncAcpSessionState(local, { messages: [{ id: 'm1', role: 'user', text: 'replayed' }] });
    expect(local.messages).toEqual([{ id: 'm1', role: 'user', text: 'replayed' }]);
  });
});
