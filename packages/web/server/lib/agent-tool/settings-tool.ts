export const SETTINGS_TOOL_NAME = 'openchamber_settings';

export const SETTINGS_PARAMETER_PROPERTIES = {
  key: { type: 'string', description: 'settings.get/set/link: settings key name (for example themeId, defaultModel, showReasoningTraces)' },
  value: { type: ['string', 'number', 'boolean', 'object', 'array', 'null'], description: 'settings.set: new value for key' },
  changes: { type: 'object', description: 'settings.set: object of { [key]: value } pairs to update together' },
  page: { type: 'string', description: 'settings.link: settings page slug (for example sessions, appearance, general, chat)' },
  setting: { type: 'string', description: 'settings.link: exact setting item id (for example sessions.small-model, appearance.theme)' },
};

export const SETTINGS_TOOL_DESCRIPTION = "Read and update safe OpenChamber settings, or generate exact settings deep links (?settings=<page>&setting=<itemId>). "
  + "Secrets, passwords, tokens and credentials are always redacted from reads and cannot be written. "
  + "Use settings.link for browser-local preferences or to point the user directly to any settings page/control.";
