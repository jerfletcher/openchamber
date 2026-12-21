import { describe, expect, it, vi } from 'vitest';

import { createPageAnswers, createRenderPageAction, renderPageImageSources } from './render-page.js';

describe('renderPageImageSources', () => {
  it('reads a quoted path that holds a quote other than the one around it, as a folder name can', () => {
    expect(renderPageImageSources(`<img src="C:/preview/chef's/icon.png">`)).toEqual(["C:/preview/chef's/icon.png"]);
    expect(renderPageImageSources(`<script>const shot = 'C:/preview/chef"s/icon.png';</script>`)).toEqual(['C:/preview/chef"s/icon.png']);
  });

  it('needs the closing quote of the string it opened, so prose before a path is not one', () => {
    expect(renderPageImageSources("<p>Don't look at /tmp/a.png here</p>")).toEqual([]);
    expect(renderPageImageSources('<img src="/tmp/unclosed.png')).toEqual([]);
  });

  it('still reads the unquoted url() form', () => {
    expect(renderPageImageSources('<div style="background:url(/tmp/chef.png)"></div>')).toEqual(['/tmp/chef.png']);
  });
});

describe('createRenderPageAction ui validation', () => {
  const createAction = () => {
    const pageAnswers = createPageAnswers();
    const waitSpy = vi.spyOn(pageAnswers, 'wait');
    const laterOpen = vi.fn(async () => {});
    const renderPage = createRenderPageAction({
      isEnabled: async () => true,
      pageAnswers,
      hasUnreadChat: async () => false,
      laterPages: { open: laterOpen },
    });
    return { renderPage, pageAnswers, waitSpy, laterOpen };
  };

  it('accepts a valid openui-lang ui program and returns shown', async () => {
    const { renderPage, pageAnswers } = createAction();
    const ui = [
      'root = Stack([note, choice])',
      'note = Callout("Pick the deployment target.", "info")',
      'choice = Choice("target", ["Staging", "Production"], "Where should we deploy?")',
    ].join('\n');

    const ctx = {
      sessionId: 'ses_1',
      callId: 'call_1',
      onAccepted: () => pageAnswers.answer({ sessionId: 'ses_1', callId: 'call_1', drawn: true }),
    };
    await expect(renderPage({ ui, title: 'Deploy' }, ctx)).resolves.toMatchObject({
      shown: true,
      title: 'Deploy',
    });
  });

  it('rejects empty or whitespace-only ui before showing', async () => {
    const { renderPage } = createAction();

    await expect(renderPage({ ui: '   ', title: 'Empty' }))
      .rejects.toMatchObject({ statusCode: 400, message: expect.stringContaining('html or ui is required') });
  });

  it('rejects the truncated Callout ui payload fail-closed before showing or waiting', async () => {
    const { renderPage, waitSpy, laterOpen } = createAction();
    const truncated = 'root = Stack([note, choice])\nnote = Callout(';

    await expect(renderPage({ ui: truncated, title: 'Truncated' }))
      .rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining('Invalid openui-lang ui program'),
      });

    await expect(renderPage({ ui: truncated, title: 'Truncated', awaitAnswer: true }, { sessionId: 'ses_1', callId: 'call_1' }))
      .rejects.toMatchObject({ statusCode: 400 });
    await expect(renderPage({ ui: truncated, title: 'Truncated', answerLater: true }, { sessionId: 'ses_1', callId: 'call_1' }))
      .rejects.toMatchObject({ statusCode: 400 });

    expect(waitSpy).not.toHaveBeenCalled();
    expect(laterOpen).not.toHaveBeenCalled();
  });

  it.each([
    ['unclosed call parenthesis', 'root = Stack([Text("hi")', 'middle of a statement'],
    ['dangling multiline call', 'root = Stack([note]\nnote = Text("hi")', 'missing its closing parenthesis'],
    ['unclosed string quote', 'root = Stack([Text("unclosed)])', 'middle of a statement'],
    ['unclosed bracket', 'root = Stack([Text("hi")', 'middle of a statement'],
    ['unmatched closing parenthesis', 'root = Stack([Text("hi")]))', "Unexpected closing ')'"],
    ['unmatched closing bracket', 'root = Stack([Text("hi")])] ', "Unexpected closing ']'"],
    ['mismatched closing brace', 'root = Stack([Text("hi")]}', "Mismatched closing '}'"],
    ['truncated assignment rhs', 'root = Stack([Text("hi")])\nnote =', 'Incomplete or invalid expression'],
    ['stray non-statement line', 'root = Stack([Text("hi")])\nsome broken syntax', 'expected name = Component(args)'],
    ['trailing comma after statement', 'root = Stack([Text("hi")]),', 'Incomplete or invalid expression'],
    ['named argument', 'root = Stack([Choice("id", ["A", "B"], label: "Pick")])', "Named arguments aren't supported"],
    ['stray unescaped quote', 'root = Stack([Text("Press "Save" now")])', 'put a backslash before a quote'],
    ['missing Stack root', 'root = Text("hi")', 'root = Stack([...])'],
    ['unknown component', 'root = Stack([Ghost("x")])', 'Unknown component "Ghost"'],
    ['invalid prop type', 'root = Stack([Text(1)])', 'expects string'],
  ])('rejects %s with an actionable 400 error', async (_label, ui, expectedFragment) => {
    const { renderPage } = createAction();

    await expect(renderPage({ ui, title: 'Invalid' }))
      .rejects.toMatchObject({
        statusCode: 400,
        message: expect.stringContaining(expectedFragment),
      });
  });
});

describe('a share the agent wrote outside share', () => {
  // From a real turn: the model called the render tool with action "share" and
  // put recipients beside ui. The page showed as an ordinary one, nothing went
  // out, and the agent told the user it had been sent.
  it('refuses recipients beside the page instead of showing it unshared', async () => {
    const page = { ui: 'root = Text("Which day?")', recipients: ['bee@example.com'] };
    const sharing = (available) => createRenderPageAction({ isEnabled: async () => true, pageAnswers: createPageAnswers(), hasUnreadChat: async () => false, sharePages: { isAvailable: () => available } });
    await expect(sharing(true)(page, {})).rejects.toThrow('recipients belongs inside share');
    await expect(sharing(false)(page, {})).rejects.toThrow('enterprise mode');
  });
});

describe('draw acknowledgement for a page that does not wait', () => {
  const context = { sessionId: 'ses_1', callId: 'call_1' };
  const page = { ui: 'root = Stack([Text("hi")])', title: 'Probe' };
  const createAction = () => {
    const pageAnswers = createPageAnswers();
    const run = createRenderPageAction({ isEnabled: async () => true, pageAnswers, hasUnreadChat: async () => false });
    // The chat may draw the page only once the server accepted it, and reports right away here.
    const action = (input, report = () => {}) => run(input, { ...context, onAccepted: report });
    return { action, run, pageAnswers };
  };

  it('returns the parser errors instead of shown when the client cannot draw the ui', async () => {
    const { action, pageAnswers } = createAction();
    const result = await action(page, () => pageAnswers.answer({ ...context, notDrawn: ['Undefined names: missingThing'] }));
    expect(result).toMatchObject({
      title: 'Probe',
      answer: { answered: false, reason: 'ui-not-drawn' },
      note: expect.stringContaining('Undefined names: missingThing'),
    });
    expect(result).not.toHaveProperty('shown');
  });

  it('returns shown when the client draws the ui', async () => {
    const { action, pageAnswers } = createAction();
    await expect(action(page, () => pageAnswers.answer({ ...context, drawn: true }))).resolves.toMatchObject({ shown: true, title: 'Probe' });
  });

  it('never accepts a refused request, so the chat keeps its row', async () => {
    const { run } = createAction();
    const onAccepted = vi.fn();
    await expect(run({ ...page, html: '<p>hi</p>' }, { ...context, onAccepted })).rejects.toThrow('not both');
    expect(onAccepted).not.toHaveBeenCalled();
  });

  it('says the draw is unconfirmed when no client reports in time, also when one reports late', async () => {
    vi.useFakeTimers();
    try {
      const { action, pageAnswers } = createAction();
      const pending = action(page);
      await vi.advanceTimersByTimeAsync(3000);
      const result = await pending;
      expect(result).toMatchObject({ drawn: 'unconfirmed', title: 'Probe' });
      expect(result).not.toHaveProperty('shown');
      expect(pageAnswers.answer({ ...context, drawn: true })).toEqual({ drawn: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it('says the draw is unconfirmed when the turn ends first', async () => {
    const { action, pageAnswers } = createAction();
    await expect(action(page, () => pageAnswers.release('ses_1'))).resolves.toMatchObject({ drawn: 'unconfirmed' });
  });
});
