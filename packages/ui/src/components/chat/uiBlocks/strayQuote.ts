import type { I18nContextValue } from '@/lib/i18n/react-context';
import { DANGLING_CALL_ERROR, STRAY_QUOTE_ERROR, escapeStrayQuotes } from '@openchamber/sdk/ui-blocks';

export { STRAY_QUOTE_ERROR, escapeStrayQuotes };

export function localizedProblem(problem: string, t: I18nContextValue['t']): string {
  if (problem === STRAY_QUOTE_ERROR) return t('chat.uiBlock.strayQuote');
  if (problem === DANGLING_CALL_ERROR) return t('chat.uiBlock.danglingCall');
  return /Unknown component "[A-Z]/.test(problem) ? t('chat.uiBlocks.extensionBlock.unavailable') : problem;
}
