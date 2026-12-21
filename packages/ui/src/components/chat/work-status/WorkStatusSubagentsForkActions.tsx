import React from 'react';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/icon/Icon';
import { useUIStore } from '@/stores/useUIStore';
import { SubagentsTiledModal } from './SubagentsTiledModal';
import type { SubagentRow } from './useSubagentRows';

interface WorkStatusSubagentsForkActionsProps {
  rows: SubagentRow[];
  directory: string | null;
  onOpenChild: (childId: string, label: string, childDirectory?: string) => void;
}

export const WorkStatusSubagentsForkActions: React.FC<WorkStatusSubagentsForkActionsProps> = ({
  rows,
  directory,
  onOpenChild,
}) => {
  const [deckOpen, setDeckOpen] = React.useState(false);
  const openSplit = (id: string) => useUIStore.getState().openTiledSwarmWithPin(id);

  return (
    <>
      <Button
        type="button"
        size="xs"
        variant="ghost"
        className="h-5 gap-1 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
        onClick={(e) => {
          e.stopPropagation();
          setDeckOpen(true);
        }}
        title="Open Subagent Swarm Deck (Tiled Live View)"
      >
        <Icon name="layout" className="size-3 text-primary" />
        <span>Tile View</span>
      </Button>
      <Button
        type="button"
        size="xs"
        variant="ghost"
        className="h-5 gap-1 px-1.5 text-[11px] text-muted-foreground hover:text-foreground"
        onClick={(e) => {
          e.stopPropagation();
          openSplit(rows[0]?.child.id ?? '');
        }}
        title="Open the full-screen Swarm Split View"
      >
        <Icon name="fullscreen" className="size-3 text-primary" />
        <span>Split</span>
      </Button>
      <SubagentsTiledModal
        open={deckOpen}
        onOpenChange={setDeckOpen}
        rows={rows}
        directory={directory}
        onOpenChild={onOpenChild}
      />
    </>
  );
};
