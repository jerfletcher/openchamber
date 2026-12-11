import { describe, expect, test } from 'bun:test';
import { resolveTiledLayout, shouldCollapseSwarmToSingle } from './tiledLayout';

describe('shouldCollapseSwarmToSingle', () => {
  test('auto collapses only at zero active subagents', () => {
    expect(shouldCollapseSwarmToSingle('auto', 0)).toBe(true);
  });

  test('auto pops tiles for a single active subagent', () => {
    expect(shouldCollapseSwarmToSingle('auto', 1)).toBe(false);
    expect(resolveTiledLayout('auto', 1).slotCap).toBe(1);
  });

  test('auto keeps tiles for parallel subagents', () => {
    expect(shouldCollapseSwarmToSingle('auto', 2)).toBe(false);
    expect(shouldCollapseSwarmToSingle('auto', 5)).toBe(false);
  });

  test('fixed layouts never collapse — an explicit grid is a request for tiles', () => {
    expect(shouldCollapseSwarmToSingle('grid-4', 0)).toBe(false);
    expect(shouldCollapseSwarmToSingle('grid-4', 1)).toBe(false);
    expect(shouldCollapseSwarmToSingle('columns-3', 0)).toBe(false);
    expect(shouldCollapseSwarmToSingle('split-2', 1)).toBe(false);
  });

  test('an explicit pin blocks the auto collapse', () => {
    expect(shouldCollapseSwarmToSingle('auto', 0, true)).toBe(false);
    expect(shouldCollapseSwarmToSingle('auto', 1, true)).toBe(false);
  });
});

describe('resolveTiledLayout', () => {
  test('auto picks the preset from the active-agent count', () => {
    expect(resolveTiledLayout('auto', 1).effectiveLayout).toBe('split-2');
    expect(resolveTiledLayout('auto', 2).effectiveLayout).toBe('columns-3');
    expect(resolveTiledLayout('auto', 3).effectiveLayout).toBe('grid-4');
  });

  test('fixed layouts pass through with their own slot caps', () => {
    expect(resolveTiledLayout('grid-4', 1).slotCap).toBe(3);
    expect(resolveTiledLayout('columns-3', 9).slotCap).toBe(2);
    expect(resolveTiledLayout('split-2', 9).slotCap).toBe(1);
  });
});