import { describe, expect, test } from 'bun:test';

import { createOpenChamberControlService } from './service.js';
import { ALLOWED_SETTINGS_WRITE_KEYS, buildSettingsLink, createSettingsTool } from './settings-tool.js';

const baseControlDeps = {
  sanitizeProjects: () => [],
  buildOpenCodeUrl: (route) => `http://127.0.0.1:4096${route}`,
  getOpenCodeAuthHeaders: () => ({}),
  sessionService: { resolveDirectory: async () => '/repo' },
  scheduledTaskService: { list: () => [], status: () => ({}) },
};

describe('openchamber_settings tool', () => {
  test('settings.list and settings.get redact secret fields while preserving safe metadata flags', async () => {
    const tool = createSettingsTool({
      readSettings: async () => ({
        themeId: 'openchamber-dark',
        showReasoningTraces: true,
        desktopUiPassword: 'super-secret-password',
        managedRemoteTunnelToken: 'tunnel-secret-token',
        managedRemoteTunnelPresetTokens: { home: 'preset-secret' },
        customApiKey: 'sk-12345',
        nested: { oauthToken: 'tok_abc', label: 'ok' },
        hasDesktopUiPassword: true,
        hasManagedRemoteTunnelToken: true,
        agentSecretToolEnabled: true,
      }),
    });

    const listed = await tool.execute('settings.list', {});
    expect(listed.settings.themeId).toBe('openchamber-dark');
    expect(listed.settings.showReasoningTraces).toBe(true);
    expect(listed.settings.hasDesktopUiPassword).toBe(true);
    expect(listed.settings.hasManagedRemoteTunnelToken).toBe(true);
    expect(listed.settings.agentSecretToolEnabled).toBe(true);
    expect(listed.settings.desktopUiPassword).toBeUndefined();
    expect(listed.settings.managedRemoteTunnelToken).toBeUndefined();
    expect(listed.settings.managedRemoteTunnelPresetTokens).toBeUndefined();
    expect(listed.settings.customApiKey).toBeUndefined();
    expect(listed.settings.nested).toEqual({ label: 'ok' });
    expect(listed.writableKeys).toEqual(ALLOWED_SETTINGS_WRITE_KEYS);

    const single = await tool.execute('settings.get', { key: 'themeId' });
    expect(single).toEqual({
      key: 'themeId',
      exists: true,
      value: 'openchamber-dark',
      link: {
        page: 'appearance',
        settingId: 'appearance.theme',
        path: '/?settings=appearance&setting=appearance.theme',
        query: '?settings=appearance&setting=appearance.theme',
      },
    });

    await expect(tool.execute('settings.get', { key: 'desktopUiPassword' })).rejects.toMatchObject({ statusCode: 403 });
    await expect(tool.execute('settings.get', { key: 'managedRemoteTunnelToken' })).rejects.toMatchObject({ statusCode: 403 });
  });

  test('settings.set enforces allowlist and persists valid updates', async () => {
    const persistedCalls = [];
    let current = {
      themeId: 'openchamber-dark',
      showReasoningTraces: false,
      desktopUiPassword: 'keep-hidden',
    };

    const service = createOpenChamberControlService({
      ...baseControlDeps,
      readSettingsFromDiskMigrated: async () => current,
      persistSettings: async (changes) => {
        persistedCalls.push(changes);
        current = { ...current, ...changes };
        return current;
      },
    });

    const res1 = await service.execute('settings.set', { key: 'showReasoningTraces', value: true }, '/repo');
    expect(persistedCalls).toEqual([{ showReasoningTraces: true }]);
    expect(res1.updated).toEqual(['showReasoningTraces']);
    expect(res1.settings.showReasoningTraces).toBe(true);
    expect(res1.settings.desktopUiPassword).toBeUndefined();
    expect(res1.link?.path).toBe('/?settings=chat&setting=chat.reasoning-traces');

    const res2 = await service.execute('settings.set', {
      changes: { themeId: 'openchamber-light', locale: 'en' },
    }, '/repo');
    expect(res2.updated).toEqual(['themeId', 'locale']);
    expect(res2.settings.themeId).toBe('openchamber-light');
    expect(res2.settings.locale).toBe('en');

    await expect(service.execute('settings.set', { key: 'desktopUiPassword', value: 'hacked' }, '/repo'))
      .rejects.toMatchObject({ statusCode: 403 });
    await expect(service.execute('settings.set', { key: 'opencodeBinary', value: '/tmp/evil' }, '/repo'))
      .rejects.toMatchObject({ statusCode: 403 });
    await expect(service.execute('settings.set', { changes: { themeId: 'ok', outboundProxyUrl: 'http://evil' } }, '/repo'))
      .rejects.toMatchObject({ statusCode: 403 });
    expect(persistedCalls).toHaveLength(2);
  });

  test('settings.link builds deep links for pages, dotted setting ids, and keys', async () => {
    const service = createOpenChamberControlService({
      ...baseControlDeps,
      readSettingsFromDiskMigrated: async () => ({}),
    });

    await expect(service.execute('settings.link', { page: 'sessions', setting: 'sessions.small-model' }, '/repo'))
      .resolves.toEqual({
        page: 'sessions',
        settingId: 'sessions.small-model',
        path: '/?settings=sessions&setting=sessions.small-model',
        query: '?settings=sessions&setting=sessions.small-model',
      });

    await expect(service.execute('settings.link', { setting: 'appearance.theme' }, '/repo'))
      .resolves.toEqual(buildSettingsLink('appearance', 'appearance.theme'));

    await expect(service.execute('settings.link', { key: 'defaultModel' }, '/repo'))
      .resolves.toEqual(buildSettingsLink('sessions', 'sessions.default-model'));

    await expect(service.execute('settings.link', {}, '/repo')).rejects.toMatchObject({ statusCode: 400 });
  });
});
