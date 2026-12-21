import type { I18nContextValue } from '@/lib/i18n/react-context';
import { STRAY_QUOTE_ERROR, escapeStrayQuotes } from '@openchamber/sdk/ui-blocks';

export { STRAY_QUOTE_ERROR, escapeStrayQuotes };

export function localizedProblem(problem: string, t: I18nContextValue['t']): string {
  if (problem === STRAY_QUOTE_ERROR) return t('chat.uiBlock.strayQuote');
  return /Unknown component "[A-Z]/.test(problem) ? t('chat.uiBlocks.extensionBlock.unavailable') : problem;
}
