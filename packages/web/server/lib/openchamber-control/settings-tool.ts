import { createRequire } from 'node:module';

import { asNonEmptyString, isRecord, isString } from '../shared/guards.js';
import { OpenChamberControlError } from './error.js';
import type { ControlInput } from './contracts.js';

interface RegistryField {
  secret?: boolean;
}

const settingsRegistry: { fields: Record<string, RegistryField> } = createRequire(import.meta.url)(
  '../settings/settings-registry.json',
);

const SECRET_SETTINGS_KEYS = new Set<string>(
  Object.entries(settingsRegistry.fields)
    .filter(([, field]) => field.secret === true)
    .map(([key]) => key),
);

const SAFE_META_SECRET_FLAGS = new Set<string>([
  'hasDesktopUiPassword',
  'hasManagedRemoteTunnelToken',
  'agentSecretToolEnabled',
]);

const SECRET_KEY_PATTERN = /(password|token|secret|apikey|api_key|credential)/i;

export const ALLOWED_SETTINGS_WRITE_KEYS: readonly string[] = Object.freeze([
  'themeId',
  'useSystemTheme',
  'lightThemeId',
  'darkThemeId',
  'locale',
  'showReasoningTraces',
  'collapsibleThinkingBlocks',
  'autoDeleteEnabled',
  'autoDeleteAfterDays',
  'defaultModel',
  'defaultAgent',
  'smallModelUseDefault',
  'fallbackModel',
  'inputHistoryScope',
  'inputHistoryLimit',
  'largeTextPasteBehavior',
  'documentAttachBehavior',
  'fileEditorKeymap',
  'queueModeEnabled',
  'notifyOnCompletion',
  'notifyOnError',
  'notifyOnQuestion',
  'dictationAutoSend',
  'sidebarProjectDisplayMode',
  'pwaAppName',
  'pwaOrientation',
  'mobileKeyboardMode',
]);

const ALLOWED_WRITE_KEY_SET = new Set<string>(ALLOWED_SETTINGS_WRITE_KEYS);

const SETTINGS_LINK_MAP: Readonly<Record<string, { page: string; settingId?: string }>> = Object.freeze({
  themeId: { page: 'appearance', settingId: 'appearance.theme' },
  useSystemTheme: { page: 'appearance', settingId: 'appearance.theme' },
  lightThemeId: { page: 'appearance', settingId: 'appearance.theme' },
  darkThemeId: { page: 'appearance', settingId: 'appearance.theme' },
  sidebarProjectDisplayMode: { page: 'appearance', settingId: 'appearance.sidebar' },
  locale: { page: 'general', settingId: 'general.locale' },
  pwaAppName: { page: 'general', settingId: 'general.mobile' },
  pwaOrientation: { page: 'general', settingId: 'general.mobile' },
  mobileKeyboardMode: { page: 'general', settingId: 'general.mobile' },
  showReasoningTraces: { page: 'chat', settingId: 'chat.reasoning-traces' },
  collapsibleThinkingBlocks: { page: 'chat', settingId: 'chat.reasoning-traces' },
  inputHistoryScope: { page: 'chat', settingId: 'chat.input-history' },
  inputHistoryLimit: { page: 'chat', settingId: 'chat.input-history' },
  largeTextPasteBehavior: { page: 'chat', settingId: 'chat.paste-behavior' },
  documentAttachBehavior: { page: 'chat', settingId: 'chat.paste-behavior' },
  queueModeEnabled: { page: 'chat', settingId: 'chat.queue-mode' },
  fileEditorKeymap: { page: 'behavior', settingId: 'behavior.file-editor-keymap' },
  defaultModel: { page: 'sessions', settingId: 'sessions.default-model' },
  defaultAgent: { page: 'sessions', settingId: 'sessions.default-model' },
  smallModelUseDefault: { page: 'sessions', settingId: 'sessions.small-model' },
  fallbackModel: { page: 'sessions', settingId: 'sessions.small-model' },
  autoDeleteEnabled: { page: 'sessions', settingId: 'sessions.auto-delete' },
  autoDeleteAfterDays: { page: 'sessions', settingId: 'sessions.auto-delete' },
  notifyOnCompletion: { page: 'notifications', settingId: 'notifications.events' },
  notifyOnError: { page: 'notifications', settingId: 'notifications.events' },
  notifyOnQuestion: { page: 'notifications', settingId: 'notifications.events' },
  dictationAutoSend: { page: 'voice', settingId: 'voice.dictation-auto-send' },
});

export const isSecretSettingsKey = (key: string): boolean => {
  if (SAFE_META_SECRET_FLAGS.has(key)) {
    return false;
  }
  if (SECRET_SETTINGS_KEYS.has(key)) {
    return true;
  }
  return SECRET_KEY_PATTERN.test(key);
};

export const redactSettingsObject = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.map(redactSettingsObject);
  }
  if (!isRecord(value)) {
    return value;
  }
  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (isSecretSettingsKey(key)) {
      continue;
    }
    output[key] = redactSettingsObject(entry);
  }
  return output;
};

export const buildSettingsLink = (pageInput?: string | null, settingInput?: string | null) => {
  const settingId = asNonEmptyString(settingInput);
  let page = asNonEmptyString(pageInput);
  if (!page && settingId && settingId.includes('.')) {
    page = settingId.split('.')[0] || null;
  }
  const resolvedPage = page ?? 'home';
  const params = new URLSearchParams();
  params.set('settings', resolvedPage);
  if (settingId) {
    params.set('setting', settingId);
  }
  const query = `?${params.toString()}`;
  return {
    page: resolvedPage,
    settingId: settingId ?? null,
    path: `/${query}`,
    query,
  };
};

const linkForSettingsKey = (key: string) => {
  const mapped = SETTINGS_LINK_MAP[key];
  if (!mapped) {
    return null;
  }
  return buildSettingsLink(mapped.page, mapped.settingId ?? null);
};

export interface SettingsToolDependencies {
  readSettings: () => Promise<Record<string, unknown>>;
  persistSettings?: ((changes: Record<string, unknown>) => Promise<Record<string, unknown>>) | null;
  formatSettingsResponse?: ((settings: Record<string, unknown>) => Record<string, unknown>) | null;
}

export const createSettingsTool = ({
  readSettings,
  persistSettings,
  formatSettingsResponse,
}: SettingsToolDependencies) => {
  const formatAndRedact = (raw: Record<string, unknown>) => {
    const formatted = formatSettingsResponse ? formatSettingsResponse(raw) : raw;
    const redacted = redactSettingsObject(formatted);
    return isRecord(redacted) ? redacted : {};
  };

  const execute = async (action: string, input: ControlInput = {}) => {
    if (action === 'settings.link') {
      const key = asNonEmptyString(input.key);
      if (key) {
        const mapped = linkForSettingsKey(key);
        if (mapped) {
          return mapped;
        }
      }
      const page = asNonEmptyString(input.page);
      const setting = asNonEmptyString(input.setting) ?? asNonEmptyString(input.itemId);
      if (!page && !setting) {
        throw new OpenChamberControlError('page or setting is required for settings.link', 400);
      }
      return buildSettingsLink(page, setting);
    }

    if (action === 'settings.get' || action === 'settings.list') {
      const raw = await readSettings();
      const settings = formatAndRedact(raw);
      const key = action === 'settings.get' ? asNonEmptyString(input.key) : null;
      if (key) {
        if (isSecretSettingsKey(key)) {
          throw new OpenChamberControlError(`Cannot read secret setting: ${key}`, 403);
        }
        const link = linkForSettingsKey(key);
        return {
          key,
          exists: Object.hasOwn(settings, key),
          value: Object.hasOwn(settings, key) ? settings[key] : null,
          ...(link ? { link } : {}),
        };
      }
      return {
        settings,
        writableKeys: ALLOWED_SETTINGS_WRITE_KEYS,
      };
    }

    if (action === 'settings.set') {
      if (!persistSettings) {
        throw new OpenChamberControlError('Settings persistence is not available on this server', 503);
      }
      const patch: Record<string, unknown> = {};
      if (isRecord(input.changes)) {
        Object.assign(patch, input.changes);
      } else if (isString(input.key) && input.key.trim().length > 0) {
        if (input.value === undefined) {
          throw new OpenChamberControlError('value is required when key is provided', 400);
        }
        patch[input.key.trim()] = input.value;
      } else {
        throw new OpenChamberControlError('Provide key + value or a changes object', 400);
      }

      const keys = Object.keys(patch);
      if (keys.length === 0) {
        throw new OpenChamberControlError('At least one setting change is required', 400);
      }

      for (const key of keys) {
        if (isSecretSettingsKey(key) || !ALLOWED_WRITE_KEY_SET.has(key)) {
          throw new OpenChamberControlError(`Setting "${key}" is not writable via openchamber_settings`, 403);
        }
      }

      const persisted = await persistSettings(patch);
      const settings = formatAndRedact(persisted);
      const singleKey = keys.length === 1 ? keys[0] : undefined;
      const singleLink = singleKey ? linkForSettingsKey(singleKey) : null;
      return {
        updated: keys,
        settings,
        ...(singleLink ? { link: singleLink } : {}),
      };
    }

    throw new OpenChamberControlError(`Unsupported settings action: ${action}`, 400);
  };

  return { execute };
};
