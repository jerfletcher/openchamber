import React from 'react';
import { Button } from '@/components/ui/button';
import { ButtonTooltip } from '@/components/ui/action-toolbar';
import { toast } from '@/components/ui';
import { Icon } from '@/components/icon/Icon';
import { copyTextToClipboard } from '@/lib/clipboard';
import type { I18nContextValue } from '@/lib/i18n/react-context';
import type { TerminalController } from '@/components/terminal/TerminalViewport';

export function useTerminalSelectMode(
    terminalControllerRef: React.RefObject<TerminalController | null>,
    t: I18nContextValue['t'],
) {
    // Touch hosts have no keyboard shortcut for copy, so the toolbar offers the
    // same action the desktop gets from Cmd/Ctrl+C on a selection.
    const [isSelectMode, setIsSelectMode] = React.useState(true);

    const handleToggleSelectMode = React.useCallback(() => {
        const next = !isSelectMode;
        setIsSelectMode(next);
        terminalControllerRef.current?.setBypassMouseReporting(next);
        toast.info(next ? 'Text selection mode enabled' : 'Terminal mouse mode enabled');
    }, [isSelectMode, terminalControllerRef]);

    const handleCopySelection = React.useCallback(() => {
        let text = terminalControllerRef.current?.getSelectionText() || terminalControllerRef.current?.getSelection()?.text;
        let isScreenCopy = false;
        if (!text) {
            terminalControllerRef.current?.selectAll();
            text = terminalControllerRef.current?.getSelectionText() || terminalControllerRef.current?.getSelection()?.text;
            isScreenCopy = true;
        }
        if (!text) {
            toast.error(t('terminalView.toast.copyFailed') || 'No text to copy');
            return;
        }
        void copyTextToClipboard(text).then((result) => {
            if (result.ok) toast.success(isScreenCopy ? 'Terminal text copied to clipboard' : (t('terminalView.toast.selectionCopied') || 'Copied to clipboard'));
            else toast.error(t('terminalView.toast.copyFailed') || 'Copy failed');
        });
    }, [t, terminalControllerRef]);

    return { isSelectMode, handleToggleSelectMode, handleCopySelection };
}

export const TerminalSelectModeButton: React.FC<{ isSelectMode: boolean; onToggle: () => void }> = ({
    isSelectMode,
    onToggle,
}) => (
    <ButtonTooltip label={isSelectMode ? 'Switch to Terminal Mouse Mode' : 'Switch to Text Select Mode'} side="bottom">
        <Button
            type="button"
            size="xs"
            variant={isSelectMode ? 'secondary' : 'ghost'}
            className="h-7 w-7 p-0"
            onClick={onToggle}
            aria-label="Toggle text selection mode"
        >
            <Icon name={isSelectMode ? 'text' : 'terminal'} className="h-4 w-4" />
        </Button>
    </ButtonTooltip>
);
