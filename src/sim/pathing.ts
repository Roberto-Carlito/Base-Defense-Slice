// Pure zombie pathing, steering, collision resolution, and Barricade-chewing logic.
// ZERO React, Canvas, or DOM dependencies.

import {
  ARENA_HEIGHT,
  ARENA_WIDTH,
  DEPLOYABLE_CONFIG,
  DIRECTOR_CAST_CONFIG,
  KEEP_MAX_X,
  KEEP_MAX_Y,
  KEEP_MIN_X,
  KEEP_MIN_Y,
  ZOMBIE_AGGRO_RANGE,
  ZOMBIE_ATTACK_INTERVAL,
  type DefenderState,
  type DeployableState,
  type MatchState,
  type ZombieState,
} from '../shared/contracts.js';

export function clamp(val: number, min: number, max: number): number {
  return val < min ? min : val > max ? max : val;
}

export function distSq(ax: number, ay: number, bx: number, by: number): number {
  const dx = ax - bx;
  const dy = ay - by;
  return dx * dx + dy * dy;
}

export function dist(ax: number, ay: number, bx: number, by: number): number {
  return Math.hypot(ax - bx, ay - by);
}

/** Closest point on an axis-aligned rectangle [minX, maxX] x [minY, maxY] to (px, py). */
export function closestPointOnRect(
  px: number,
  py: number,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
): { x: number; y: number } {
  return {
    x: clamp(px, minX, maxX),
    y: clamp(py, minY, maxY),
  };
}

/** Check if a circle intersects an axis-aligned rectangle. */
export function circleIntersectsRect(
  cx: number,
  cy: number,
  radius: number,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
): boolean {
  const cp = closestPointOnRect(cx, cy, minX, minY, maxX, maxY);
  return distSq(cx, cy, cp.x, cp.y) < radius * radius;
}

/** Push a circle out of an axis-aligned rectangle if overlapping. Returns true if pushed. */
export function pushCircleOutOfRect(
  pos: { x: number; y: number },
  radius: number,
  minX: number,
  minY: number,
  maxX: number,
  maxY: number,
): boolean {
  const cp = closestPointOnRect(pos.x, pos.y, minX, minY, maxX, maxY);
  const dx = pos.x - cp.x;
  const dy = pos.y - cp.y;
  const d2 = dx * dx + dy * dy;

  if (d2 >= radius * radius) {
    return false;
  }

  if (d2 > 1e-8) {
    const d = Math.sqrt(d2);
    const overlap = radius - d;
    pos.x += (dx / d) * overlap;
    pos.y += (dy / d) * overlap;
    return true;
  }

  // Center is inside rect: push out through the nearest face
  const leftPen = pos.x - minX;
  const rightPen = maxX - pos.x;
  const topPen = pos.y - minY;
  const bottomPen = maxY - pos.y;
  const minPen = Math.min(leftPen, rightPen, topPen, bottomPen);

  if (minPen === leftPen) {
    pos.x = minX - radius;
  } else if (minPen === rightPen) {
    pos.x = maxX + radius;
  } else if (minPen === topPen) {
    pos.y = minY - radius;
  } else {
    pos.y = maxY + radius;
  }
  return true;
}

/** Resolve circle collisions against arena bounds, Keep 4x4 footprint, and solid deployables. */
export function resolveStaticCollisions(
  pos: { x: number; y: number },
  radius: number,
  deployables: DeployableState[],
): DeployableState | null {
  let hitBlocker: DeployableState | null = null;

  // Keep 4x4 footprint
  pushCircleOutOfRect(pos, radius, KEEP_MIN_X, KEEP_MIN_Y, KEEP_MAX_X, KEEP_MAX_Y);

  // Solid deployables (Barricades and Turrets)
  for (const dep of deployables) {
    if (dep.hp <= 0) continue;
    if (!DEPLOYABLE_CONFIG[dep.kind].solid) continue;
    const pushed = pushCircleOutOfRect(
      pos,
      radius,
      dep.tileX,
      dep.tileY,
      dep.tileX + 1,
      dep.tileY + 1,
    );
    if (pushed && !hitBlocker) {
      hitBlocker = dep;
    }
  }

  // Clamp inside arena walls
  pos.x = clamp(pos.x, radius, ARENA_WIDTH - radius);
  pos.y = clamp(pos.y, radius, ARENA_HEIGHT - radius);

  return hitBlocker;
}

/** Find a solid deployable (preferring BARRICADE) blocking the immediate path from (zx, zy) along (dirX, dirY). */
function findBlockingDeployableAhead(
  zombie: ZombieState,
  dirX: number,
  dirY: number,
  deployables: DeployableState[],
): DeployableState | null {
  const probeDist = zombie.radius + 0.55;
  const probeX = zombie.x + dirX * probeDist;
  const probeY = zombie.y + dirY * probeDist;

  let best: DeployableState | null = null;
  let bestDist2 = Number.POSITIVE_INFINITY;

  for (const dep of deployables) {
    if (dep.hp <= 0) continue;
    if (!DEPLOYABLE_CONFIG[dep.kind].solid) continue;

    // Check if probe point or zombie edge touches this deployable's 1x1 footprint
    const cpFromZombie = closestPointOnRect(
      zombie.x,
      zombie.y,
      dep.tileX,
      dep.tileY,
      dep.tileX + 1,
      dep.tileY + 1,
    );
    const edgeDist2 = distSq(zombie.x, zombie.y, cpFromZombie.x, cpFromZombie.y);
    const maxAttackReach = zombie.radius + 0.42;

    if (edgeDist2 <= maxAttackReach * maxAttackReach) {
      // Ensure it is roughly in front of the zombie's intended direction
      const toDepX = dep.x - zombie.x;
      const toDepY = dep.y - zombie.y;
      const dot = toDepX * dirX + toDepY * dirY;
      if (dot > -0.1) {
        // Prioritize Barricades slightly over Turrets if equidistant
        const bias = dep.kind === 'BARRICADE' ? 0 : 0.25;
        const score = edgeDist2 + bias;
        if (score < bestDist2) {
          bestDist2 = score;
          best = dep;
        }
        continue;
      }
    }

    if (
      circleIntersectsRect(
        probeX,
        probeY,
        zombie.radius * 0.85,
        dep.tileX,
        dep.tileY,
        dep.tileX + 1,
        dep.tileY + 1,
      ) &&
      edgeDist2 <= (zombie.radius + 0.65) * (zombie.radius + 0.65)
    ) {
      if (edgeDist2 < bestDist2) {
        bestDist2 = edgeDist2;
        best = dep;
      }
    }
  }

  return best;
}

export interface ZombieCombatCallbacks {
  onDamageDefender: (defender: DefenderState, damage: number) => void;
  onDamageKeep: (damage: number) => void;
  onDamageDeployable: (deployable: DeployableState, damage: number) => void;
}

/** Step one living zombie's targeting, direct steering, separation, and attacks. */
export function stepZombiePathingAndCombat(
  state: MatchState,
  zombie: ZombieState,
  dt: number,
  callbacks: ZombieCombatCallbacks,
): void {
  if (zombie.hp <= 0) return;

  // Check active Frenzy zones
  let frenzied = false;
  for (const zone of state.frenzyZones) {
    if (zone.remaining > 0 && distSq(zombie.x, zombie.y, zone.x, zone.y) <= zone.radius * zone.radius) {
      frenzied = true;
      break;
    }
  }
  zombie.frenzied = frenzied;

  if (zombie.attackCooldown > 0) {
    zombie.attackCooldown = Math.max(0, zombie.attackCooldown - dt);
  }

  if (zombie.staggerTimer > 0) {
    zombie.staggerTimer = Math.max(0, zombie.staggerTimer - dt);
    return;
  }

  const effectiveSpeed = zombie.speed * (frenzied ? DIRECTOR_CAST_CONFIG.FRENZY.speedMult : 1);
  const effectiveDamage = zombie.damage * (frenzied ? DIRECTOR_CAST_CONFIG.FRENZY.damageMult : 1);

  // 1. Target selection: nearest living defender within 4.5 tiles, else Keep
  let targetDefender: DefenderState | null = null;
  let nearestDefDistSq = ZOMBIE_AGGRO_RANGE * ZOMBIE_AGGRO_RANGE;

  for (const def of state.defenders) {
    if (def.downed) continue;
    const d2 = distSq(zombie.x, zombie.y, def.x, def.y);
    if (d2 <= nearestDefDistSq) {
      nearestDefDistSq = d2;
      targetDefender = def;
    }
  }

  let targetX: number;
  let targetY: number;
  let targetReach: number;

  if (targetDefender) {
    targetX = targetDefender.x;
    targetY = targetDefender.y;
    targetReach = zombie.radius + targetDefender.radius + 0.35;
  } else {
    const keepPt = closestPointOnRect(
      zombie.x,
      zombie.y,
      KEEP_MIN_X,
      KEEP_MIN_Y,
      KEEP_MAX_X,
      KEEP_MAX_Y,
    );
    targetX = keepPt.x;
    targetY = keepPt.y;
    targetReach = zombie.radius + 0.35;
  }

  const dx = targetX - zombie.x;
  const dy = targetY - zombie.y;
  const dToTarget = Math.hypot(dx, dy);

  const dirX = dToTarget > 1e-6 ? dx / dToTarget : 0;
  const dirY = dToTarget > 1e-6 ? dy / dToTarget : 0;

  if (dToTarget > 1e-5) {
    zombie.facingAngle = Math.atan2(dirY, dirX);
  }

  // 2. If already in direct melee reach of our primary target, attack it
  if (dToTarget <= targetReach) {
    if (zombie.attackCooldown <= 0) {
      if (targetDefender) {
        callbacks.onDamageDefender(targetDefender, effectiveDamage);
      } else {
        callbacks.onDamageKeep(effectiveDamage);
      }
      zombie.attackCooldown = ZOMBIE_ATTACK_INTERVAL;
    }
    return;
  }

  // 3. Check if a blocking Barricade (or solid deployable) sits directly in front of us
  const blockingAhead = findBlockingDeployableAhead(zombie, dirX, dirY, state.deployables);
  if (blockingAhead) {
    const cp = closestPointOnRect(
      zombie.x,
      zombie.y,
      blockingAhead.tileX,
      blockingAhead.tileY,
      blockingAhead.tileX + 1,
      blockingAhead.tileY + 1,
    );
    const edgeDist = dist(zombie.x, zombie.y, cp.x, cp.y);
    if (edgeDist <= zombie.radius + 0.45) {
      // Chew the blocking Barricade / deployable (zero stalling / zero soft-locks)
      zombie.facingAngle = Math.atan2(blockingAhead.y - zombie.y, blockingAhead.x - zombie.x);
      if (zombie.attackCooldown <= 0) {
        callbacks.onDamageDeployable(blockingAhead, effectiveDamage);
        zombie.attackCooldown = ZOMBIE_ATTACK_INTERVAL;
      }
      return;
    }
  }

  // 4. Direct steering + strong boid separation so packs fan out instead of forming a conga-line
  let sepX = 0;
  let sepY = 0;
  const minSep = zombie.radius * 2.65; // ~1.0 tile comfortable arc spacing
  const minSepSq = minSep * minSep;
  // Deterministic flank sign per zombie id so trailing zombies fan alternately left/right
  const idCode = zombie.id.charCodeAt(zombie.id.length - 1) || 0;
  const flankSign = idCode % 2 === 0 ? 1 : -1;

  for (const other of state.zombies) {
    if (other.id === zombie.id || other.hp <= 0) continue;
    const ox = zombie.x - other.x;
    const oy = zombie.y - other.y;
    const od2 = ox * ox + oy * oy;
    if (od2 < minSepSq) {
      if (od2 > 1e-6) {
        const od = Math.sqrt(od2);
        const push = (minSep - od) / minSep;
        sepX += (ox / od) * push;
        sepY += (oy / od) * push;
      } else {
        // Exactly overlapping: separate along deterministic perpendicular
        sepX += -dirY * flankSign * 0.8 + (dirX === 0 && dirY === 0 ? flankSign * 0.8 : 0);
        sepY += dirX * flankSign * 0.8;
      }
    }
  }

  let steerX = dirX + sepX * 1.35;
  let steerY = dirY + sepY * 1.35;
  const steerLen = Math.hypot(steerX, steerY);
  if (steerLen > 1e-6) {
    steerX /= steerLen;
    steerY /= steerLen;
  } else {
    steerX = dirX;
    steerY = dirY;
  }

  const nextX = zombie.x + steerX * effectiveSpeed * dt;
  const nextY = zombie.y + steerY * effectiveSpeed * dt;
  const nextPos = {
    x: Number.isFinite(nextX) ? nextX : zombie.x,
    y: Number.isFinite(nextY) ? nextY : zombie.y,
  };

  // Resolve static collisions; if movement hits a solid Barricade/Turret, chew it immediately
  const collidedDeployable = resolveStaticCollisions(nextPos, zombie.radius, state.deployables);
  zombie.x = nextPos.x;
  zombie.y = nextPos.y;

  if (collidedDeployable && zombie.attackCooldown <= 0) {
    callbacks.onDamageDeployable(collidedDeployable, effectiveDamage);
    zombie.attackCooldown = ZOMBIE_ATTACK_INTERVAL;
  }
}

/**
 * Single fast pairwise separation pass for living zombies so stacked packs
 * fan out smoothly while respecting arena walls, Keep footprint, and solid deployables.
 */
export function resolveZombiePairwiseSeparation(state: MatchState): void {
  const zombies = state.zombies;
  const count = zombies.length;
  if (count < 2) return;

  for (let i = 0; i < count; i++) {
    const a = zombies[i];
    if (a.hp <= 0) continue;
    for (let j = i + 1; j < count; j++) {
      const b = zombies[j];
      if (b.hp <= 0) continue;

      const minDist = (a.radius + b.radius) * 1.075; // 2.15 * radius for equal radii
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const d2 = dx * dx + dy * dy;
      if (d2 >= minDist * minDist) continue;

      let nx: number;
      let ny: number;
      let overlap: number;
      if (d2 > 1e-8) {
        const d = Math.sqrt(d2);
        nx = dx / d;
        ny = dy / d;
        overlap = minDist - d;
      } else {
        const angle = ((i * 7 + j * 13) % 16) * (Math.PI / 8);
        nx = Math.cos(angle);
        ny = Math.sin(angle);
        overlap = minDist * 0.5;
      }

      const push = overlap * 0.42;
      a.x -= nx * push;
      a.y -= ny * push;
      b.x += nx * push;
      b.y += ny * push;
    }
  }

  for (let i = 0; i < count; i++) {
    const z = zombies[i];
    if (z.hp <= 0) continue;
    if (!Number.isFinite(z.x) || !Number.isFinite(z.y)) {
      z.x = ARENA_WIDTH * 0.5;
      z.y = 2;
    }
    resolveStaticCollisions(z, z.radius, state.deployables);
  }
}
