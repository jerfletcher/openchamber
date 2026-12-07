import React from 'react';
import { AcpPermissionDock } from '@/components/chat/AcpPermissionDock';
import { FormDock } from '@/components/chat/FormDock';
import { useAcpPermissions } from '@/sync/acp-permissions';

type FormDockProps = React.ComponentProps<typeof FormDock>;

/**
 * Composer dock slot: an ACP agent's approval prompt waits on its own stream,
 * so it ranks right after OpenCode's permission dock and hides the form dock.
 */
export const AcpFormDock: React.FC<FormDockProps> = ({ hidden, ...rest }) => {
    const hasPendingAcpPermission = useAcpPermissions(rest.sessionId).length > 0;
    return (
        <>
            <AcpPermissionDock sessionId={rest.sessionId} hidden={hidden} />
            <FormDock {...rest} hidden={hidden || hasPendingAcpPermission} />
        </>
    );
};
