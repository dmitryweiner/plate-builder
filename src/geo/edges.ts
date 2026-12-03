// The plate's outer top and bottom edges (spec §2.2a), both or one of them,
// as the slabs the worker stacks into the plate's prism. The profile, its
// terraces and a raised text's top edge are the kit's (`core/edges`); what
// is the plate's is which faces are rounded and how its two edges share the
// wall. No CSG here.

import { EDGE_JITTER, EDGE_MIN_GAP, keptEdgeLevels, type EdgeSlab } from 'maker-kit/core/edges';
import { wallHeight, type Plate } from './state';

/** The edge's size on one face of the plate: 0 where that face's edge is sharp. */
export function edgeOn(plate: Pick<Plate, 'edgeSize' | 'edgeSides'>, face: 'top' | 'bottom'): number {
  return plate.edgeSides === 'both' || plate.edgeSides === face ? plate.edgeSize : 0;
}

/**
 * The slabs of the plate's prism up to z1, bottom to top, each ending where
 * the next begins: the bottom edge's terraces from the back face, the wall
 * between the edges (the outline itself, inset 0, unless the edges meet),
 * the top edge's terraces; a sharp face has none, its wall goes up to it;
 * the last one up to z1 (the wall's top for the base, above the reliefs for
 * the prism that clips them).
 */
export function edgeSlabs(plate: Plate, step: number, z1: number): EdgeSlab[] {
  const levels = keptEdgeLevels(plate.edgeSize, plate.edgeProfile, step);
  if (levels.length === 0) return [];
  const wall = wallHeight(plate);
  const ends = levels.map(({ t }) => t + EDGE_JITTER);
  const lower = edgeOn(plate, 'bottom') > 0;
  const upper = edgeOn(plate, 'top') > 0;
  // at the largest size the two edges meet: their last terraces are one slab, and the outline is never reached
  const meet = lower && upper && wall - 2 * (ends.at(-1) ?? 0) < EDGE_MIN_GAP;
  const terraces = meet ? levels.slice(0, -1) : levels;
  const m = terraces.length;
  const middle: EdgeSlab = {
    inset: meet ? levels[levels.length - 1].inset + EDGE_JITTER : 0,
    z0: m === 0 || !lower ? 0 : ends[m - 1],
    z1: m === 0 || !upper ? z1 : wall - ends[m - 1],
  };
  const bottom = lower
    ? terraces.map(({ inset }, k): EdgeSlab => ({ inset: inset + EDGE_JITTER, z0: k === 0 ? 0 : ends[k - 1], z1: ends[k] }))
    : [];
  const top = upper
    ? terraces
        .map(({ inset }, k): EdgeSlab => ({ inset: inset + EDGE_JITTER, z0: wall - ends[k], z1: k === 0 ? z1 : wall - ends[k - 1] }))
        .toReversed()
    : [];
  return [...bottom, middle, ...top];
}
