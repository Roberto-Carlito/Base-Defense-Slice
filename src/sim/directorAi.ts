// Pure AI Director decision logic.
// Emits standard DIR_CAST ClientCommands ONLY during SIEGE.
// NEVER mutates MatchState directly and has ZERO React, Canvas, or DOM dependencies.

import {
  ARENA_HEIGHT,
  ARENA_WIDTH,
  DIRECTOR_CAST_CONFIG,
  DIRECTOR_NEAR_DEFENDER_RADIUS,
  DIRECTOR_NEAR_DEFENDER_SURCHARGE,
  KEEP_CENTER_X,
  KEEP_CENTER_Y,
  KEEP_EXCLUSION_RADIUS,
  type ClientCommand,
  type DirectorCastKind,
  type MatchState,
} from '../shared/contracts.js';
import { clamp, dist, distSq } from './pathing.js';

export const AI_DIRECTOR_ACTOR_ID = 'AI_DIRECTOR';

/** Pure stateless deterministic float in [0, 1) derived from match state & salt. */
function pureRoll(seed: number, salt: number): number {
  let x = (seed ^ (salt * 0x9e3779b1)) >>> 0;
  x ^= x << 13;
  x ^= x >>> 17;
  x ^= x << 5;
  return (x >>> 0) / 0x100000000;
}

function getEffectiveCastCost(state: MatchState, cast: DirectorCastKind, x: number, y: number): number {
  let cost = DIRECTOR_CAST_CONFIG[cast].cost;
  const r2 = DIRECTOR_NEAR_DEFENDER_RADIUS * DIRECTOR_NEAR_DEFENDER_RADIUS;
  for (const def of state.defenders) {
    if (!def.downed && distSq(x, y, def.x, def.y) <= r2) {
      cost += DIRECTOR_NEAR_DEFENDER_SURCHARGE;
      break;
    }
  }
  return cost;
}

/** Ensure a point sits strictly outside the 6-tile Keep exclusion zone and inside arena margins. */
function projectOutsideExclusionZone(x: number, y: number, minDist = KEEP_EXCLUSION_RADIUS + 0.35): { x: number; y: number } {
  let dx = x - KEEP_CENTER_X;
  let dy = y - KEEP_CENTER_Y;
  let d = Math.hypot(dx, dy);

  if (d < minDist) {
    if (d < 1e-5) {
      dx = 1;
      dy = 0;
      d = 1;
    }
    const scale = minDist / d;
    x = KEEP_CENTER_X + dx * scale;
    y = KEEP_CENTER_Y + dy * scale;
  }

  return {
    x: clamp(x, 1.5, ARENA_WIDTH - 1.5),
    y: clamp(y, 1.5, ARENA_HEIGHT - 1.5),
  };
}

/** Find best cluster of >= 4 zombies near a living defender or the Keep for FRENZY. */
function findFrenzyTarget(state: MatchState): { x: number; y: number } | null {
  if (state.director.frenzyCooldown > 0) return null;
  const livingZombies = state.zombies.filter((z) => z.hp > 0);
  if (livingZombies.length < 4) return null;

  const frenzyRadius = DIRECTOR_CAST_CONFIG.FRENZY.radius;
  const frenzyR2 = frenzyRadius * frenzyRadius;

  let bestScore = 0;
  let bestTarget: { x: number; y: number } | null = null;

  for (const anchor of livingZombies) {
    // Check if anchor is near Keep or near a living defender
    const nearKeep = dist(anchor.x, anchor.y, KEEP_CENTER_X, KEEP_CENTER_Y) <= 7.0;
    let nearDefender = false;
    for (const def of state.defenders) {
      if (!def.downed && dist(anchor.x, anchor.y, def.x, def.y) <= 5.5) {
        nearDefender = true;
        break;
      }
    }
    if (!nearKeep && !nearDefender) continue;

    // Count zombies in cluster around anchor
    let sumX = 0;
    let sumY = 0;
    let count = 0;
    for (const z of livingZombies) {
      if (distSq(anchor.x, anchor.y, z.x, z.y) <= frenzyR2) {
        sumX += z.x;
        sumY += z.y;
        count++;
      }
    }

    if (count < 4) continue;

    // Project outside 6-tile Keep exclusion zone (4-tile radius still reaches Keep walls from 6.2)
    const candidate = projectOutsideExclusionZone(sumX / count, sumY / count, KEEP_EXCLUSION_RADIUS + 0.2);

    // Re-verify how many non-frenzied zombies this valid cast center actually covers
    let covered = 0;
    for (const z of livingZombies) {
      if (!z.frenzied && distSq(candidate.x, candidate.y, z.x, z.y) <= frenzyR2) {
        covered++;
      }
    }

    if (covered >= 4 && covered > bestScore) {
      const cost = getEffectiveCastCost(state, 'FRENZY', candidate.x, candidate.y);
      if (state.director.dread >= cost) {
        bestScore = covered;
        bestTarget = candidate;
      }
    }
  }

  return bestTarget;
}

/** Pick a flank spawn location outside the Keep exclusion zone. */
function pickFlankPoint(state: MatchState, saltBase: number): { x: number; y: number } {
  const livingDefenders = state.defenders.filter((d) => !d.downed);

  let baseAngle = pureRoll(state.rngState, saltBase + 1) * Math.PI * 2;
  if (livingDefenders.length > 0) {
    // Compute average angle of defenders around Keep, then attack on a flank (+90°, -90°, or +180°)
    let avgX = 0;
    let avgY = 0;
    for (const def of livingDefenders) {
      avgX += def.x - KEEP_CENTER_X;
      avgY += def.y - KEEP_CENTER_Y;
    }
    if (Math.hypot(avgX, avgY) > 0.5) {
      const defAngle = Math.atan2(avgY, avgX);
      const flankRoll = pureRoll(state.rngState, saltBase + 2);
      const flankOffset =
        flankRoll < 0.35
          ? Math.PI * 0.55
          : flankRoll < 0.7
            ? -Math.PI * 0.55
            : Math.PI;
      const jitter = (pureRoll(state.rngState, saltBase + 3) - 0.5) * 0.75;
      baseAngle = defAngle + flankOffset + jitter;
    }
  }

  // Distance between 7.5 and 14.5 tiles from Keep center (well outside 6-tile exclusion zone)
  const radius = 7.5 + pureRoll(state.rngState, saltBase + 4) * 7.0;
  const rawX = KEEP_CENTER_X + Math.cos(baseAngle) * radius;
  const rawY = KEEP_CENTER_Y + Math.sin(baseAngle) * radius;

  return projectOutsideExclusionZone(rawX, rawY, KEEP_EXCLUSION_RADIUS + 1.0);
}

/**
 * Pure AI Director decision maker.
 * Emits standard DIR_CAST ClientCommands during SIEGE only.
 */
export function pickDirectorAiCommands(state: MatchState): ClientCommand[] {
  if (state.director.mode !== 'AI') return [];
  if (state.phase !== 'SIEGE') return [];

  // 1. High priority: Drop FRENZY on clusters of >= 4 zombies near a defender or Keep
  const frenzyTarget = findFrenzyTarget(state);
  if (frenzyTarget) {
    return [
      {
        type: 'DIR_CAST',
        actorId: AI_DIRECTOR_ACTOR_ID,
        cast: 'FRENZY',
        x: frenzyTarget.x,
        y: frenzyTarget.y,
      },
    ];
  }

  // 2. Mix SINGLE / PACK_5 / HORDE_12 along flanks outside the Keep exclusion zone
  const saltBase = state.tick * 31 + state.director.castsCount * 17 + state.wave * 7;
  const target = pickFlankPoint(state, saltBase);

  const dread = state.director.dread;
  const costHorde = getEffectiveCastCost(state, 'HORDE_12', target.x, target.y);
  const costPack = getEffectiveCastCost(state, 'PACK_5', target.x, target.y);
  const costSingle = getEffectiveCastCost(state, 'SINGLE', target.x, target.y);

  const roll = pureRoll(state.rngState, saltBase + 9);
  let chosenCast: DirectorCastKind | null = null;

  // Higher waves bias more toward HORDE_12 and PACK_5 while preserving pressure with SINGLE.
  // Restrict HORDE_12 until Wave 2+ so solo Wave 1 stays fair and readable.
  const canCastHorde = state.wave >= 2;
  const hordeChance = !canCastHorde ? 0 : state.wave >= 3 ? 0.55 : 0.35;
  const packChance = state.wave >= 2 ? 0.5 : 0.4;

  if (canCastHorde && dread >= costHorde && (roll < hordeChance || dread >= 210)) {
    chosenCast = 'HORDE_12';
  } else if (dread >= costPack && (roll < hordeChance + packChance || dread >= 120)) {
    chosenCast = 'PACK_5';
  } else if (dread >= costSingle) {
    // Occasionally bank Dread for a bigger wave if we're close to PACK_5, otherwise harass with SINGLE
    const bankRoll = pureRoll(state.rngState, saltBase + 13);
    const shouldBank = dread >= 45 && dread < costPack && bankRoll < 0.35;
    if (!shouldBank) {
      chosenCast = 'SINGLE';
    }
  }

  if (!chosenCast) return [];

  return [
    {
      type: 'DIR_CAST',
      actorId: AI_DIRECTOR_ACTOR_ID,
      cast: chosenCast,
      x: target.x,
      y: target.y,
    },
  ];
}
