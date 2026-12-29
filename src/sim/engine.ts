// Pure deterministic simulation engine (single source of truth).
// ZERO React, Canvas, or DOM dependencies.

import {
  ARENA_HEIGHT,
  ARENA_WIDTH,
  computeKeepMaxHp,
  DASH_COOLDOWN,
  DASH_DISTANCE,
  DASH_DURATION,
  DASH_IFRAMES,
  DASH_INPUT_BUFFER,
  DEFENDER_MAX_HP,
  DEFENDER_RADIUS,
  DEFENDER_RESPAWN_TIME,
  DEFENDER_REVIVE_RADIUS,
  DEFENDER_REVIVE_TIME,
  DEFENDER_SPEED,
  DEFENDER_STARTING_SCRAP,
  DEPLOYABLE_CONFIG,
  DIRECTOR_AI_THINK_MAX,
  DIRECTOR_AI_THINK_MIN,
  DIRECTOR_ALL_DOWN_REGEN_MULT,
  DIRECTOR_CAST_CONFIG,
  DIRECTOR_DREAD_DEFENDER_DOWNED,
  DIRECTOR_DREAD_DEPLOYABLE_DESTROYED,
  DIRECTOR_DREAD_KEEP_DAMAGE_REWARD,
  DIRECTOR_DREAD_KEEP_DAMAGE_STEP,
  DIRECTOR_MAX_DREAD,
  DIRECTOR_NEAR_DEFENDER_RADIUS,
  DIRECTOR_NEAR_DEFENDER_SURCHARGE,
  DIRECTOR_REGEN_BASE,
  DIRECTOR_REGEN_PER_DEFENDER,
  DIRECTOR_REGEN_WAVE_MULT,
  DIRECTOR_START_DREAD,
  FIXED_DT,
  getCruelSunBracket,
  getSwordTier,
  KEEP_CENTER_X,
  KEEP_CENTER_Y,
  KEEP_EXCLUSION_RADIUS,
  KEEP_MAX_X,
  KEEP_MAX_Y,
  KEEP_MIN_X,
  KEEP_MIN_Y,
  KEEP_SIZE,
  MUMEI_CONFIG,
  PREP_DURATION,
  SIEGE_DURATION,
  SWING_INPUT_BUFFER,
  SWORD_TIERS,
  TOTAL_WAVES,
  ZOMBIE_ATTACK_INTERVAL,
  ZOMBIE_BASE_DAMAGE,
  ZOMBIE_BASE_HP,
  ZOMBIE_BASE_SPEED,
  ZOMBIE_HP_WAVE_MULT,
  ZOMBIE_KILL_SCRAP,
  ZOMBIE_RADIUS,
  ZOMBIE_SPEED_WAVE_MULT,
  type ClientCommand,
  type DefenderState,
  type DeployableKind,
  type DeployableState,
  type DirectorCastKind,
  type DirectorMode,
  type HeroId,
  type InterceptTargetKind,
  type MatchSnapshot,
  type MatchState,
  type SimEvent,
  type ZombieState,
} from '../shared/contracts.js';
import { AI_DIRECTOR_ACTOR_ID, pickDirectorAiCommands } from './directorAi.js';
import {
  circleIntersectsRect,
  clamp,
  dist,
  distSq,
  resolveStaticCollisions,
  resolveZombiePairwiseSeparation,
  stepZombiePathingAndCombat,
} from './pathing.js';

export { FIXED_DT };

/** Deterministic xorshift32 PRNG mutating state.rngState. */
export function nextRand(state: MatchState): number {
  let x = state.rngState >>> 0;
  if (x === 0) x = 0x12345678;
  x ^= x << 13;
  x ^= x >>> 17;
  x ^= x << 5;
  state.rngState = x >>> 0;
  return state.rngState / 0x100000000;
}

function nextId(state: MatchState, prefix: string): string {
  const id = `${prefix}_${state.nextEntityId}`;
  state.nextEntityId += 1;
  return id;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type SimEventPayload = DistributiveOmit<SimEvent, 'id'>;

function pushEvent(state: MatchState, event: SimEventPayload): void {
  const id = state.nextEventId;
  state.nextEventId += 1;
  state.events.push({ ...event, id } as SimEvent);
}

function grantDread(state: MatchState, amount: number): void {
  state.director.dread = Math.min(state.director.maxDread, state.director.dread + amount);
}

function normalizeAngle(angle: number): number {
  let a = angle;
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

export interface CreateMatchOptions {
  roomCode?: string;
  seed?: number;
  directorMode?: DirectorMode;
}

/** Create a fresh match starting at Wave 1 PREP (0:20). */
export function createMatch(options: CreateMatchOptions = {}): MatchState {
  const roomCode = options.roomCode ?? 'LOCAL';
  const seed = (options.seed ?? 0x5eed1234) >>> 0;
  const directorMode = options.directorMode ?? 'AI';
  const initialKeepHp = computeKeepMaxHp(1);

  return {
    roomCode,
    tick: 0,
    time: 0,
    wave: 1,
    phase: 'PREP',
    phaseTimer: PREP_DURATION,
    winner: null,
    keep: {
      x: KEEP_CENTER_X,
      y: KEEP_CENTER_Y,
      size: KEEP_SIZE,
      hp: initialKeepHp,
      maxHp: initialKeepHp,
      damageAccum: 0,
    },
    defenders: [],
    zombies: [],
    deployables: [],
    telegraphs: [],
    frenzyZones: [],
    director: {
      mode: directorMode,
      controllerId: null,
      dread: DIRECTOR_START_DREAD,
      maxDread: DIRECTOR_MAX_DREAD,
      frenzyCooldown: 0,
      aiThinkTimer: 1.5,
      castsCount: 0,
    },
    events: [],
    commandQueue: [],
    nextEntityId: 1,
    nextEventId: 1,
    rngState: seed === 0 ? 1 : seed,
  };
}

/** Spawn offset around the Keep for defenders so teammates don't stack on top of each other. */
function getDefenderSpawnPos(index: number): { x: number; y: number } {
  const offsets = [
    { x: 0, y: 3.2 },
    { x: 0, y: -3.2 },
    { x: 3.2, y: 0 },
    { x: -3.2, y: 0 },
    { x: 2.5, y: 2.5 },
    { x: -2.5, y: 2.5 },
    { x: 2.5, y: -2.5 },
    { x: -2.5, y: -2.5 },
  ];
  const off = offsets[index % offsets.length];
  return {
    x: KEEP_CENTER_X + off.x,
    y: KEEP_CENTER_Y + off.y,
  };
}

/** Add a Defender to the match and scale Keep Max HP to 1000 + 250 * (activeDefenders - 1). */
export function addDefender(
  state: MatchState,
  id: string,
  name: string,
  heroId: HeroId = 'knight',
): DefenderState {
  const existing = state.defenders.find((d) => d.id === id);
  if (existing) {
    existing.connected = true;
    existing.name = name || existing.name;
    return existing;
  }

  const spawn = getDefenderSpawnPos(state.defenders.length);
  const maxHp = heroId === 'mumei' ? MUMEI_CONFIG.maxHp : DEFENDER_MAX_HP;
  const defender: DefenderState = {
    id,
    name: name || (heroId === 'mumei' ? 'Mumei' : `Hero ${state.defenders.length + 1}`),
    heroId,
    x: spawn.x,
    y: spawn.y,
    radius: DEFENDER_RADIUS,
    hp: maxHp,
    maxHp,
    scrap: DEFENDER_STARTING_SCRAP,
    combo: 0,
    swordTier: 1,
    facingAngle: 0,
    swingStep: 0,
    swingStepResetTimer: 0,
    block: 0,
    blockTimer: 0,
    interceptTargetKind: null,
    interceptTargetId: null,
    interceptTimer: 0,
    ultCharge: 0,
    ultMaxCharge: heroId === 'mumei' ? MUMEI_CONFIG.cruelSun.maxKills : 0,
    ultWindupTimer: 0,
    ultTargetX: spawn.x,
    ultTargetY: spawn.y,
    flawStumbleTimer: 0,
    moveX: 0,
    moveY: 0,
    vx: 0,
    vy: 0,
    manualAim: false,
    aimAngle: 0,
    manualAttack: false,
    swingRequested: false,
    swingBufferTimer: 0,
    dashBufferTimer: 0,
    bufferedSwingAimAngle: null,
    bufferedSwingManualAim: false,
    attackCooldown: 0,
    dashCooldown: 0,
    dashTimer: 0,
    dashDirX: 1,
    dashDirY: 0,
    invulnTimer: 0,
    downed: false,
    respawnTimer: 0,
    reviveProgress: 0,
    connected: true,
    kills: 0,
  };

  state.defenders.push(defender);

  // Recalculate Keep Max HP: 1000 + 250 * (activeDefenders - 1)
  const newMaxHp = computeKeepMaxHp(state.defenders.length);
  if (newMaxHp > state.keep.maxHp) {
    const diff = newMaxHp - state.keep.maxHp;
    state.keep.maxHp = newMaxHp;
    if (state.keep.hp > 0) {
      state.keep.hp = Math.min(state.keep.maxHp, state.keep.hp + diff);
    }
  }

  return defender;
}

/** Switch Director between AI and HUMAN control (admin swap hook). */
export function setDirectorMode(
  state: MatchState,
  mode: DirectorMode,
  controllerId: string | null = null,
): void {
  state.director.mode = mode;
  state.director.controllerId = mode === 'HUMAN' ? controllerId : null;
}

/** Enqueue a ClientCommand (from a Defender, Human Director, or AI Director). */
export function enqueueCommand(state: MatchState, command: ClientCommand): void {
  state.commandQueue.push(command);
}

/** Pure validation for Deployable placement (shared by sim & client preview). */
export function validateBuildPlacement(
  state: MatchState,
  defender: DefenderState,
  kind: DeployableKind,
  tileX: number,
  tileY: number,
): { ok: boolean; reason?: string } {
  if (defender.downed) {
    return { ok: false, reason: 'Defender is downed' };
  }

  const cfg = DEPLOYABLE_CONFIG[kind];
  if (defender.scrap < cfg.cost) {
    return { ok: false, reason: 'Insufficient Scrap' };
  }

  if (!Number.isInteger(tileX) || !Number.isInteger(tileY)) {
    return { ok: false, reason: 'Invalid tile coordinates' };
  }

  if (tileX < 0 || tileX >= ARENA_WIDTH || tileY < 0 || tileY >= ARENA_HEIGHT) {
    return { ok: false, reason: 'Out of arena bounds' };
  }

  // Max 2 turrets per defender
  if (kind === 'TURRET') {
    const ownedTurrets = state.deployables.filter(
      (dep) => dep.hp > 0 && dep.kind === 'TURRET' && dep.ownerId === defender.id,
    ).length;
    if (ownedTurrets >= DEPLOYABLE_CONFIG.TURRET.maxPerDefender) {
      return { ok: false, reason: 'Max 2 Turrets per defender' };
    }
  }

  // Reject build on Keep footprint [22..26, 14..18]
  if (tileX >= KEEP_MIN_X && tileX < KEEP_MAX_X && tileY >= KEEP_MIN_Y && tileY < KEEP_MAX_Y) {
    return { ok: false, reason: 'Cannot build on Keep' };
  }

  // Reject build on existing deployable
  for (const dep of state.deployables) {
    if (dep.hp > 0 && dep.tileX === tileX && dep.tileY === tileY) {
      return { ok: false, reason: 'Tile occupied by deployable' };
    }
  }

  // Reject build on active telegraphs
  for (const tel of state.telegraphs) {
    if (circleIntersectsRect(tel.x, tel.y, tel.radius, tileX, tileY, tileX + 1, tileY + 1)) {
      return { ok: false, reason: 'Cannot build on active telegraph' };
    }
  }

  // Reject build on unit colliders (defenders and zombies)
  for (const def of state.defenders) {
    if (circleIntersectsRect(def.x, def.y, def.radius, tileX, tileY, tileX + 1, tileY + 1)) {
      return { ok: false, reason: 'Tile overlaps defender' };
    }
  }
  for (const z of state.zombies) {
    if (z.hp > 0 && circleIntersectsRect(z.x, z.y, z.radius, tileX, tileY, tileX + 1, tileY + 1)) {
      return { ok: false, reason: 'Tile overlaps zombie' };
    }
  }

  return { ok: true };
}

/** Pure validation for DIR_CAST commands (identical for AI Director and Human Admin). */
export function validateDirectorCast(
  state: MatchState,
  actorId: string,
  cast: DirectorCastKind,
  x: number,
  y: number,
): { ok: boolean; cost: number; surcharge: boolean; reason?: string } {
  const baseCfg = DIRECTOR_CAST_CONFIG[cast];
  if (!baseCfg) {
    return { ok: false, cost: 0, surcharge: false, reason: 'Unknown cast type' };
  }

  if (state.phase !== 'SIEGE') {
    return { ok: false, cost: baseCfg.cost, surcharge: false, reason: 'Director locked outside SIEGE' };
  }

  // Verify controller authority
  if (state.director.mode === 'AI') {
    if (actorId !== AI_DIRECTOR_ACTOR_ID) {
      return { ok: false, cost: baseCfg.cost, surcharge: false, reason: 'Director is in AI mode' };
    }
  } else {
    if (state.director.controllerId && actorId !== state.director.controllerId) {
      return { ok: false, cost: baseCfg.cost, surcharge: false, reason: 'Not active Human Director' };
    }
  }

  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    return { ok: false, cost: baseCfg.cost, surcharge: false, reason: 'Invalid coordinates' };
  }

  // Must be inside arena
  if (x < 0.5 || x > ARENA_WIDTH - 0.5 || y < 0.5 || y > ARENA_HEIGHT - 0.5) {
    return { ok: false, cost: baseCfg.cost, surcharge: false, reason: 'Outside arena bounds' };
  }

  // Must be outside the 6-tile Keep exclusion zone
  const distFromKeep = dist(x, y, KEEP_CENTER_X, KEEP_CENTER_Y);
  if (distFromKeep < KEEP_EXCLUSION_RADIUS) {
    return { ok: false, cost: baseCfg.cost, surcharge: false, reason: 'Inside Keep exclusion zone' };
  }

  // Frenzy cooldown check
  if (cast === 'FRENZY' && state.director.frenzyCooldown > 0) {
    return { ok: false, cost: baseCfg.cost, surcharge: false, reason: 'Frenzy on cooldown' };
  }

  // +10 Dread surcharge if within 3 tiles of any living defender
  let surcharge = false;
  const nearR2 = DIRECTOR_NEAR_DEFENDER_RADIUS * DIRECTOR_NEAR_DEFENDER_RADIUS;
  for (const def of state.defenders) {
    if (!def.downed && distSq(x, y, def.x, def.y) <= nearR2) {
      surcharge = true;
      break;
    }
  }

  const totalCost = baseCfg.cost + (surcharge ? DIRECTOR_NEAR_DEFENDER_SURCHARGE : 0);
  if (state.director.dread < totalCost) {
    return { ok: false, cost: totalCost, surcharge, reason: 'Insufficient Dread' };
  }

  return { ok: true, cost: totalCost, surcharge };
}

function spawnZombie(state: MatchState, x: number, y: number): ZombieState {
  const waveIdx = clamp(state.wave - 1, 0, TOTAL_WAVES - 1);
  const hp = Math.round(ZOMBIE_BASE_HP * ZOMBIE_HP_WAVE_MULT[waveIdx]);
  const speed = ZOMBIE_BASE_SPEED * ZOMBIE_SPEED_WAVE_MULT[waveIdx];

  // Ensure spawned zombie starts outside Keep exclusion zone and inside arena bounds
  const pos = { x: clamp(x, ZOMBIE_RADIUS, ARENA_WIDTH - ZOMBIE_RADIUS), y: clamp(y, ZOMBIE_RADIUS, ARENA_HEIGHT - ZOMBIE_RADIUS) };
  const dKeep = dist(pos.x, pos.y, KEEP_CENTER_X, KEEP_CENTER_Y);
  if (dKeep < KEEP_EXCLUSION_RADIUS) {
    const angle = dKeep > 1e-5 ? Math.atan2(pos.y - KEEP_CENTER_Y, pos.x - KEEP_CENTER_X) : 0;
    pos.x = clamp(KEEP_CENTER_X + Math.cos(angle) * (KEEP_EXCLUSION_RADIUS + 0.1), ZOMBIE_RADIUS, ARENA_WIDTH - ZOMBIE_RADIUS);
    pos.y = clamp(KEEP_CENTER_Y + Math.sin(angle) * (KEEP_EXCLUSION_RADIUS + 0.1), ZOMBIE_RADIUS, ARENA_HEIGHT - ZOMBIE_RADIUS);
  }
  resolveStaticCollisions(pos, ZOMBIE_RADIUS, state.deployables);

  const zombie: ZombieState = {
    id: nextId(state, 'z'),
    x: pos.x,
    y: pos.y,
    radius: ZOMBIE_RADIUS,
    hp,
    maxHp: hp,
    speed,
    damage: ZOMBIE_BASE_DAMAGE,
    attackCooldown: 0,
    staggerTimer: 0,
    frenzied: false,
    facingAngle: Math.atan2(KEEP_CENTER_Y - pos.y, KEEP_CENTER_X - pos.x),
    markStacks: 0,
    markDecayTimer: 0,
    scorchStacks: 0,
    scorchTickTimer: 0,
    scorchSourceOwnerId: null,
    scorchFromUlt: false,
  };
  state.zombies.push(zombie);
  return zombie;
}

type KillCause = 'SWORD' | 'EXPLOSION' | 'TURRET' | 'CRUEL_SUN' | 'SCORCH';

function awardKillCredit(
  state: MatchState,
  killerId: string,
  cause: KillCause,
  scorchFromUlt = false,
): void {
  const killer = state.defenders.find((d) => d.id === killerId);
  if (!killer) return;
  killer.scrap += ZOMBIE_KILL_SCRAP;
  killer.kills += 1;

  // Anti-loop guard: CRUEL SUN blast kills and CRUEL SUN-applied SCR burn ticks NEVER grant ult charge.
  if (
    killer.heroId === 'mumei' &&
    !killer.downed &&
    killer.ultWindupTimer <= 0 &&
    cause !== 'CRUEL_SUN' &&
    !(cause === 'SCORCH' && scorchFromUlt)
  ) {
    killer.ultCharge = Math.min(killer.ultMaxCharge, killer.ultCharge + 1);
  }
}

function clearDefenderTransientStatus(def: DefenderState): void {
  def.block = 0;
  def.blockTimer = 0;
  def.interceptTargetKind = null;
  def.interceptTargetId = null;
  def.interceptTimer = 0;
  def.swingStep = 0;
  def.swingStepResetTimer = 0;
  def.ultWindupTimer = 0;
  def.flawStumbleTimer = 0;
}

function armWatermelonIntercept(state: MatchState, def: DefenderState, allowPop: boolean): void {
  if (def.heroId !== 'mumei' || def.downed) return;
  const maxR = MUMEI_CONFIG.interceptArmRadius;

  let bestKind: InterceptTargetKind | null = null;
  let bestId: string | null = null;
  let bestDist: number = maxR;
  let bestX = def.x;
  let bestY = def.y;

  // 1. Keep (closest point on Keep 4x4 footprint)
  const kx = clamp(def.x, KEEP_MIN_X, KEEP_MAX_X);
  const ky = clamp(def.y, KEEP_MIN_Y, KEEP_MAX_Y);
  const dk = dist(def.x, def.y, kx, ky);
  if (dk <= bestDist) {
    bestDist = dk;
    bestKind = 'KEEP';
    bestId = 'KEEP';
    bestX = KEEP_CENTER_X;
    bestY = KEEP_CENTER_Y;
  }

  // 2. Living Turrets
  for (const dep of state.deployables) {
    if (dep.kind !== 'TURRET' || dep.hp <= 0) continue;
    const dd = dist(def.x, def.y, dep.x, dep.y);
    if (dd <= bestDist) {
      bestDist = dd;
      bestKind = 'TURRET';
      bestId = dep.id;
      bestX = dep.x;
      bestY = dep.y;
    }
  }

  // 3. Living co-op Allies
  for (const mate of state.defenders) {
    if (mate.id === def.id || mate.downed) continue;
    const dm = dist(def.x, def.y, mate.x, mate.y);
    if (dm <= bestDist) {
      bestDist = dm;
      bestKind = 'ALLY';
      bestId = mate.id;
      bestX = mate.x;
      bestY = mate.y;
    }
  }

  if (bestKind && bestId) {
    const changed = def.interceptTargetId !== bestId || def.interceptTimer <= 0;
    def.interceptTargetKind = bestKind;
    def.interceptTargetId = bestId;
    def.interceptTimer = MUMEI_CONFIG.interceptDuration;
    if (allowPop || changed) {
      pushEvent(state, {
        kind: 'STATUS_POP',
        x: bestX,
        y: bestY - 0.85,
        label: 'INT',
        tone: 'GREEN',
        ttl: 0.55,
      });
    }
  }
}

function tryWatermelonIntercept(
  state: MatchState,
  targetKind: InterceptTargetKind,
  targetId: string,
  targetX: number,
  targetY: number,
  damage: number,
): boolean {
  for (const def of state.defenders) {
    if (
      def.heroId === 'mumei' &&
      !def.downed &&
      def.interceptTimer > 0 &&
      def.interceptTargetKind === targetKind &&
      def.interceptTargetId === targetId
    ) {
      // Consume tether on next single-target enemy attack
      def.interceptTargetKind = null;
      def.interceptTargetId = null;
      def.interceptTimer = 0;

      const blocked = Math.min(def.block, damage);
      def.block -= blocked;
      if (def.block <= 0) {
        def.block = 0;
        def.blockTimer = 0;
      }
      const overflow = Math.max(0, damage - blocked);

      pushEvent(state, {
        kind: 'INTERCEPT',
        actorId: def.id,
        fromX: targetX,
        fromY: targetY,
        toX: def.x,
        toY: def.y,
        blocked: Math.round(blocked),
        overflow: Math.round(overflow),
        ttl: 0.35,
      });
      pushEvent(state, {
        kind: 'STATUS_POP',
        x: def.x,
        y: def.y - 1.1,
        label: 'INTERCEPT',
        tone: 'GREEN',
        ttl: 0.55,
      });

      if (overflow > 0) {
        applyDefenderDamage(state, def, overflow, { isAttack: false, bypassBlock: true });
      }
      return true;
    }
  }
  return false;
}

function executeDash(state: MatchState, def: DefenderState): void {
  if (def.flawStumbleTimer > 0 || def.ultWindupTimer > 0) return;

  // Independent dash intent: uses current move direction (or facing) without clearing moveX/moveY.
  const moveLen = Math.hypot(def.moveX, def.moveY);
  if (moveLen > 0.01) {
    def.dashDirX = def.moveX / moveLen;
    def.dashDirY = def.moveY / moveLen;
  } else {
    def.dashDirX = Math.cos(def.facingAngle);
    def.dashDirY = Math.sin(def.facingAngle);
  }
  def.dashTimer = DASH_DURATION;
  def.invulnTimer = Math.max(def.invulnTimer, DASH_IFRAMES);
  def.dashCooldown = def.heroId === 'mumei' ? MUMEI_CONFIG.dashCooldown : DASH_COOLDOWN;
  def.dashBufferTimer = 0;
  // Dash cancels swing recovery immediately so players can dodge out of melee recovery.
  def.attackCooldown = 0;

  if (def.heroId === 'mumei') {
    // Rind Guard: brief non-retained BLK + Watermelon Intercept arming
    def.block = MUMEI_CONFIG.dashBlock;
    def.blockTimer = MUMEI_CONFIG.blockDuration;
    pushEvent(state, {
      kind: 'STATUS_POP',
      x: def.x,
      y: def.y - 1.0,
      label: `BLK +${MUMEI_CONFIG.dashBlock}`,
      tone: 'GREEN',
      ttl: 0.55,
    });
    armWatermelonIntercept(state, def, false);
  }
}

function applyDefenderDamage(
  state: MatchState,
  defender: DefenderState,
  damage: number,
  opts: { isAttack: boolean; bypassBlock: boolean } = { isAttack: true, bypassBlock: false },
): void {
  if (defender.downed) return;
  if (opts.isAttack && defender.invulnTimer > 0) return;
  if (!Number.isFinite(damage) || damage <= 0) return;

  if (opts.isAttack && tryWatermelonIntercept(state, 'ALLY', defender.id, defender.x, defender.y, damage)) {
    return;
  }

  let remaining = damage;
  if (!opts.bypassBlock && defender.block > 0) {
    const absorbed = Math.min(defender.block, remaining);
    defender.block -= absorbed;
    remaining -= absorbed;
    if (defender.block <= 0) {
      defender.block = 0;
      defender.blockTimer = 0;
    }
    pushEvent(state, {
      kind: 'STATUS_POP',
      x: defender.x,
      y: defender.y - 1.0,
      label: 'BLK',
      tone: 'GREEN',
      ttl: 0.4,
    });
  }

  if (remaining <= 0) return;

  const applied = Math.min(defender.hp, remaining);
  defender.hp = Math.max(0, defender.hp - applied);
  pushEvent(state, {
    kind: 'DAMAGE',
    targetId: defender.id,
    targetKind: 'DEFENDER',
    x: defender.x,
    y: defender.y,
    amount: Math.round(applied),
    crit: false,
    ttl: 0.2,
  });
  if (defender.hp <= 0) {
    defender.downed = true;
    defender.respawnTimer = DEFENDER_RESPAWN_TIME;
    defender.reviveProgress = 0;
    defender.combo = 0;
    defender.swordTier = 1;
    defender.dashTimer = 0;
    defender.moveX = 0;
    defender.moveY = 0;
    defender.vx = 0;
    defender.vy = 0;
    defender.swingRequested = false;
    defender.swingBufferTimer = 0;
    defender.dashBufferTimer = 0;
    defender.bufferedSwingAimAngle = null;
    defender.bufferedSwingManualAim = false;
    clearDefenderTransientStatus(defender);
    grantDread(state, DIRECTOR_DREAD_DEFENDER_DOWNED);
  }
}

function damageKeep(state: MatchState, damage: number): void {
  if (state.keep.hp <= 0) return;
  if (!Number.isFinite(damage) || damage <= 0) return;
  if (tryWatermelonIntercept(state, 'KEEP', 'KEEP', KEEP_CENTER_X, KEEP_CENTER_Y, damage)) {
    return;
  }
  const applied = Math.min(state.keep.hp, damage);
  state.keep.hp = Math.max(0, state.keep.hp - applied);
  state.keep.damageAccum += applied;
  while (state.keep.damageAccum >= DIRECTOR_DREAD_KEEP_DAMAGE_STEP) {
    state.keep.damageAccum -= DIRECTOR_DREAD_KEEP_DAMAGE_STEP;
    grantDread(state, DIRECTOR_DREAD_KEEP_DAMAGE_REWARD);
  }
}

function damageDeployableByZombie(state: MatchState, deployable: DeployableState, damage: number): void {
  if (deployable.hp <= 0) return;
  if (!Number.isFinite(damage) || damage <= 0) return;
  if (
    deployable.kind === 'TURRET' &&
    tryWatermelonIntercept(state, 'TURRET', deployable.id, deployable.x, deployable.y, damage)
  ) {
    return;
  }
  deployable.hp -= damage;
  if (deployable.hp <= 0) {
    deployable.hp = 0;
    grantDread(state, DIRECTOR_DREAD_DEPLOYABLE_DESTROYED);
  }
}

/**
 * Chain-detonate a barrel using a visited-Set cycle guard so overlapping/circular clusters
 * always terminate cleanly in O(N) with zero infinite loops.
 * No friendly fire: defenders receive radial pushback only.
 */
function detonateBarrelChain(state: MatchState, initialBarrel: DeployableState): void {
  const visited = new Set<string>();
  const queue: DeployableState[] = [initialBarrel];
  visited.add(initialBarrel.id);

  const radius = DEPLOYABLE_CONFIG.BARREL.explosionRadius;
  const radiusSq = radius * radius;
  const damage = DEPLOYABLE_CONFIG.BARREL.explosionDamage;
  const pushDist = DEPLOYABLE_CONFIG.BARREL.defenderPushback;

  while (queue.length > 0) {
    const barrel = queue.shift()!;
    barrel.hp = 0;
    barrel.fusing = false;
    barrel.fuseTimer = 0;

    pushEvent(state, {
      kind: 'EXPLOSION',
      x: barrel.x,
      y: barrel.y,
      radius,
      ttl: 0.3,
    });

    // Damage zombies in 2.5-tile blast radius
    for (const z of state.zombies) {
      if (z.hp <= 0) continue;
      const dx = z.x - barrel.x;
      const dy = z.y - barrel.y;
      const d = Math.hypot(dx, dy);
      if (d <= radius + z.radius) {
        z.hp -= damage;
        pushEvent(state, {
          kind: 'DAMAGE',
          targetId: z.id,
          targetKind: 'ZOMBIE',
          x: z.x,
          y: z.y,
          amount: Math.round(damage),
          crit: true,
          ttl: 0.2,
        });
        if (z.hp <= 0) {
          z.hp = 0;
          const nx = d > 1e-5 ? dx / d : 1;
          const ny = d > 1e-5 ? dy / d : 0;
          pushEvent(state, {
            kind: 'ZOMBIE_DEATH',
            x: z.x,
            y: z.y,
            impulseX: nx * 12.0,
            impulseY: ny * 12.0,
            frenzied: z.frenzied,
            cause: 'EXPLOSION',
            ttl: 0.25,
          });
          awardKillCredit(state, barrel.ownerId, 'EXPLOSION', false);
        }
      }
    }

    // Pushback defenders (NO friendly fire damage)
    for (const def of state.defenders) {
      if (def.downed) continue;
      const dx = def.x - barrel.x;
      const dy = def.y - barrel.y;
      const d = Math.hypot(dx, dy);
      if (d <= radius + def.radius) {
        const nx = d > 1e-5 ? dx / d : 1;
        const ny = d > 1e-5 ? dy / d : 0;
        const factor = clamp(1 - d / (radius + def.radius + 0.5), 0.35, 1.0);
        const pos = {
          x: def.x + nx * pushDist * factor,
          y: def.y + ny * pushDist * factor,
        };
        resolveStaticCollisions(pos, def.radius, state.deployables);
        def.x = pos.x;
        def.y = pos.y;
      }
    }

    // Chain-detonate nearby unvisited barrels within 2.5 tiles
    for (const other of state.deployables) {
      if (other.kind !== 'BARREL' || other.hp <= 0) continue;
      if (visited.has(other.id)) continue;
      if (distSq(barrel.x, barrel.y, other.x, other.y) <= radiusSq) {
        visited.add(other.id);
        queue.push(other);
      }
    }
  }
}

interface ActiveSwingSpec {
  tier: 1 | 2 | 3;
  damage: number;
  cooldown: number;
  coneDeg: number;
  reach: number;
  knockback: number;
  maxHits: number;
  staggerDuration: number;
  isSolarCleave: boolean;
  swingStep?: 1 | 2 | 3;
}

function getActiveSwingSpec(defender: DefenderState): ActiveSwingSpec {
  if (defender.heroId === 'mumei') {
    if (defender.swingStep === 2) {
      const sc = MUMEI_CONFIG.solarCleave;
      return {
        tier: 3,
        damage: sc.damage,
        cooldown: sc.cooldown,
        coneDeg: sc.coneDeg,
        reach: sc.reach,
        knockback: sc.knockback,
        maxHits: Number.POSITIVE_INFINITY,
        staggerDuration: 0,
        isSolarCleave: true,
        swingStep: 3,
      };
    }
    const mb = MUMEI_CONFIG.melonBash;
    return {
      tier: 1,
      damage: mb.damage,
      cooldown: mb.cooldown,
      coneDeg: mb.coneDeg,
      reach: mb.reach,
      knockback: mb.knockback,
      maxHits: mb.maxHits,
      staggerDuration: 0,
      isSolarCleave: false,
      swingStep: defender.swingStep === 0 ? 1 : 2,
    };
  }

  const k = SWORD_TIERS[defender.swordTier];
  return {
    tier: defender.swordTier,
    damage: k.damage,
    cooldown: 1 / k.attacksPerSecond,
    coneDeg: k.coneDeg,
    reach: k.reach,
    knockback: k.knockback,
    maxHits: k.maxHits,
    staggerDuration: k.staggerDuration,
    isSolarCleave: false,
  };
}

/** Resolve Mumei's kill-charged CRUEL SUN live D20 blast. */
function resolveCruelSun(state: MatchState, caster: DefenderState): void {
  const cfg = MUMEI_CONFIG.cruelSun;
  const roll = Math.floor(nextRand(state) * 20) + 1;
  const bracket = getCruelSunBracket(roll);
  const success = bracket === 'solid' || bracket === 'big' || bracket === 'nat20';
  const tx = clamp(caster.ultTargetX, 0.5, ARENA_WIDTH - 0.5);
  const ty = clamp(caster.ultTargetY, 0.5, ARENA_HEIGHT - 0.5);

  pushEvent(state, {
    kind: 'CRUEL_SUN_RESULT',
    actorId: caster.id,
    x: tx,
    y: ty,
    radius: cfg.radius,
    roll,
    bracket,
    success,
    ttl: 1.4,
  });

  // Fail brackets: non-attack splash to 1 random other living ally (or Mumei if solo)
  if (bracket === 'nat1' || bracket === 'oops') {
    const splashDmg = bracket === 'nat1' ? cfg.nat1.splashDamage : cfg.oops.splashDamage;
    const otherLiving = state.defenders.filter((d) => d.id !== caster.id && !d.downed);
    const splashTarget =
      otherLiving.length > 0
        ? otherLiving[Math.floor(nextRand(state) * otherLiving.length)]
        : caster;
    applyDefenderDamage(state, splashTarget, splashDmg, { isAttack: false, bypassBlock: false });

    if (bracket === 'nat1') {
      caster.flawStumbleTimer = cfg.nat1.flawStumbleDuration;
      caster.vx = 0;
      caster.vy = 0;
      pushEvent(state, {
        kind: 'STATUS_POP',
        x: caster.x,
        y: caster.y - 1.25,
        label: 'FLAW',
        tone: 'PURPLE',
        ttl: 0.75,
      });
      // Fixed non-attack self-DMG bypassing BLK & intercept
      applyDefenderDamage(state, caster, cfg.nat1.flawSelfDamage, {
        isAttack: false,
        bypassBlock: true,
      });
    }
  }

  let enemyDmg = 0;
  let scorchToAdd = 0;
  if (bracket === 'oops') {
    enemyDmg = cfg.oops.enemyDamage;
  } else if (bracket === 'solid') {
    enemyDmg = cfg.solid.enemyDamage;
    scorchToAdd = cfg.solid.scorchStacks;
  } else if (bracket === 'big') {
    enemyDmg = cfg.big.enemyDamage;
    scorchToAdd = cfg.big.scorchStacks;
  } else if (bracket === 'nat20') {
    enemyDmg = cfg.nat20.enemyDamage;
    scorchToAdd = cfg.nat20.scorchStacks;
  }

  if (enemyDmg <= 0) return;

  for (const z of state.zombies) {
    if (z.hp <= 0) continue;
    const dx = z.x - tx;
    const dy = z.y - ty;
    const d = Math.hypot(dx, dy);
    if (d > cfg.radius + z.radius) continue;

    z.hp -= enemyDmg;
    pushEvent(state, {
      kind: 'DAMAGE',
      targetId: z.id,
      targetKind: 'ZOMBIE',
      x: z.x,
      y: z.y,
      amount: Math.round(enemyDmg),
      crit: success,
      ttl: 0.25,
    });

    if (z.hp <= 0) {
      z.hp = 0;
      const nx = d > 1e-5 ? dx / d : 1;
      const ny = d > 1e-5 ? dy / d : 0;
      pushEvent(state, {
        kind: 'ZOMBIE_DEATH',
        x: z.x,
        y: z.y,
        impulseX: nx * 13.5,
        impulseY: ny * 13.5,
        frenzied: z.frenzied,
        cause: 'CRUEL_SUN',
        ttl: 0.28,
      });
      // Anti-loop guard: zero ult charge from CRUEL SUN blast kills
      awardKillCredit(state, caster.id, 'CRUEL_SUN', true);
    } else if (scorchToAdd > 0) {
      z.scorchStacks = Math.min(MUMEI_CONFIG.scorch.maxStacks, z.scorchStacks + scorchToAdd);
      z.scorchFromUlt = true;
      z.scorchSourceOwnerId = caster.id;
      if (z.scorchTickTimer <= 0) {
        z.scorchTickTimer = MUMEI_CONFIG.scorch.tickInterval;
      }
    }
  }
}

/** Execute a defender's sword swing (hitting zombies in cone + igniting barrels in cone). */
function performSwordSwing(state: MatchState, defender: DefenderState, swingAngle: number): void {
  const spec = getActiveSwingSpec(defender);
  const halfConeRad = ((spec.coneDeg * Math.PI) / 180) * 0.5;

  defender.facingAngle = swingAngle;
  defender.attackCooldown = spec.cooldown;

  pushEvent(state, {
    kind: 'SLASH',
    actorId: defender.id,
    heroId: defender.heroId,
    swingStep: spec.swingStep,
    isSolarCleave: spec.isSolarCleave,
    x: defender.x,
    y: defender.y,
    angle: swingAngle,
    coneDeg: spec.coneDeg,
    reach: spec.reach,
    tier: spec.tier,
    ttl: spec.isSolarCleave ? 0.24 : 0.18,
  });

  // 1. Gather living zombies inside sword reach & cone, sorted nearest-first for maxHits cap
  const candidates: Array<{ zombie: ZombieState; distance: number }> = [];
  for (const z of state.zombies) {
    if (z.hp <= 0) continue;
    const dx = z.x - defender.x;
    const dy = z.y - defender.y;
    const d = Math.hypot(dx, dy);
    if (d > spec.reach + z.radius) continue;

    if (d > 1e-4) {
      const ang = Math.atan2(dy, dx);
      const diff = Math.abs(normalizeAngle(ang - swingAngle));
      if (diff > halfConeRad) continue;
    }
    candidates.push({ zombie: z, distance: d });
  }

  candidates.sort((a, b) => a.distance - b.distance);
  const hitsToApply = Number.isFinite(spec.maxHits) ? candidates.slice(0, spec.maxHits) : candidates;

  for (const { zombie } of hitsToApply) {
    if (zombie.hp <= 0) continue;
    const markBonus = (zombie.markStacks || 0) * MUMEI_CONFIG.mark.bonusDamagePerStack;
    const totalDamage = spec.damage + markBonus;
    zombie.hp -= totalDamage;
    pushEvent(state, {
      kind: 'DAMAGE',
      targetId: zombie.id,
      targetKind: 'ZOMBIE',
      x: zombie.x,
      y: zombie.y,
      amount: Math.round(totalDamage),
      crit: spec.isSolarCleave || spec.tier === 3 || markBonus > 0,
      ttl: 0.2,
    });

    // Knockback away from defender
    const dx = zombie.x - defender.x;
    const dy = zombie.y - defender.y;
    const d = Math.hypot(dx, dy);
    const nx = d > 1e-5 ? dx / d : Math.cos(swingAngle);
    const ny = d > 1e-5 ? dy / d : Math.sin(swingAngle);
    const pos = {
      x: zombie.x + nx * spec.knockback,
      y: zombie.y + ny * spec.knockback,
    };
    resolveStaticCollisions(pos, zombie.radius, state.deployables);
    zombie.x = pos.x;
    zombie.y = pos.y;

    // Classic Knight T3 Greatsword stagger
    if (spec.staggerDuration > 0) {
      zombie.staggerTimer = Math.max(zombie.staggerTimer, spec.staggerDuration);
    }

    // Mumei MRK / SCR application & MRK+SCR stagger/interrupt payoff
    if (defender.heroId === 'mumei') {
      if (spec.isSolarCleave) {
        const hadUltScorch = zombie.scorchStacks > 0 && zombie.scorchFromUlt;
        zombie.scorchStacks = Math.min(
          MUMEI_CONFIG.scorch.maxStacks,
          zombie.scorchStacks + MUMEI_CONFIG.solarCleave.scorchStacksApplied,
        );
        zombie.scorchSourceOwnerId = defender.id;
        zombie.scorchFromUlt = hadUltScorch;
        if (zombie.scorchTickTimer <= 0) {
          zombie.scorchTickTimer = MUMEI_CONFIG.scorch.tickInterval;
        }
      } else {
        zombie.markStacks = Math.min(
          MUMEI_CONFIG.mark.maxStacks,
          zombie.markStacks + MUMEI_CONFIG.melonBash.markStacksApplied,
        );
        zombie.markDecayTimer = MUMEI_CONFIG.mark.decayInterval;
      }

      if (zombie.hp > 0 && zombie.markStacks > 0 && zombie.scorchStacks > 0) {
        zombie.staggerTimer = Math.max(zombie.staggerTimer, MUMEI_CONFIG.comboStaggerDuration);
        zombie.attackCooldown = Math.max(zombie.attackCooldown, ZOMBIE_ATTACK_INTERVAL);
        pushEvent(state, {
          kind: 'STATUS_POP',
          x: zombie.x,
          y: zombie.y - 1.2,
          label: 'STAGGER',
          tone: 'GOLD',
          ttl: 0.55,
        });
      }
    }

    // Increment combo & refresh Knight sword tier
    defender.combo += 1;
    if (defender.heroId === 'knight') {
      defender.swordTier = getSwordTier(defender.combo);
    }

    if (zombie.hp <= 0) {
      zombie.hp = 0;
      const impulseMag = spec.tier === 3 ? 10.5 : spec.tier === 2 ? 7.5 : 5.5;
      pushEvent(state, {
        kind: 'ZOMBIE_DEATH',
        x: zombie.x,
        y: zombie.y,
        impulseX: nx * impulseMag,
        impulseY: ny * impulseMag,
        frenzied: zombie.frenzied,
        cause: 'SWORD',
        ttl: 0.25,
      });
      awardKillCredit(state, defender.id, 'SWORD', false);
    }
  }

  // Advance Mumei 3-hit swing step (Melon Bash -> Melon Bash -> Solar Cleave)
  if (defender.heroId === 'mumei') {
    defender.swingStep = ((defender.swingStep + 1) % 3) as 0 | 1 | 2;
    defender.swingStepResetTimer = MUMEI_CONFIG.swingStepResetTime;
  }

  // 2. Ignite barrels inside sword cone (starts 0.4s fuse telegraph)
  for (const dep of state.deployables) {
    if (dep.kind !== 'BARREL' || dep.hp <= 0 || dep.fusing) continue;
    const dx = dep.x - defender.x;
    const dy = dep.y - defender.y;
    const d = Math.hypot(dx, dy);
    if (d > spec.reach + 0.5) continue;

    if (d > 1e-4) {
      const ang = Math.atan2(dy, dx);
      const diff = Math.abs(normalizeAngle(ang - swingAngle));
      if (diff > halfConeRad) continue;
    }

    dep.fusing = true;
    dep.fuseTimer = DEPLOYABLE_CONFIG.BARREL.fuseDuration;
  }
}

// ============================================================================
// FIXED 7-STEP TICK PIPELINE inside stepMatch()
// ============================================================================

/** Step 1: Advance clocks, regenerate Director Dread, and let AI Director emit DIR_CAST commands. */
function step1ClockDreadAndDirectorAi(state: MatchState, dt: number): void {
  state.tick += 1;
  state.time += dt;
  state.phaseTimer = Math.max(0, state.phaseTimer - dt);

  if (state.director.frenzyCooldown > 0) {
    state.director.frenzyCooldown = Math.max(0, state.director.frenzyCooldown - dt);
  }

  // Director passive Dread regen & AI casts occur during SIEGE
  if (state.phase === 'SIEGE') {
    const activeDefenders = Math.max(1, state.defenders.length);
    const waveIdx = clamp(state.wave - 1, 0, TOTAL_WAVES - 1);
    const waveMult = DIRECTOR_REGEN_WAVE_MULT[waveIdx];

    let regenRate = (DIRECTOR_REGEN_BASE + DIRECTOR_REGEN_PER_DEFENDER * activeDefenders) * waveMult;

    // If ALL defenders are downed simultaneously, Dread regen increases +50%
    if (state.defenders.length > 0 && state.defenders.every((d) => d.downed)) {
      regenRate *= DIRECTOR_ALL_DOWN_REGEN_MULT;
    }

    grantDread(state, regenRate * dt);

    if (state.director.mode === 'AI') {
      state.director.aiThinkTimer -= dt;
      if (state.director.aiThinkTimer <= 0) {
        const aiCommands = pickDirectorAiCommands(state);
        for (const cmd of aiCommands) {
          enqueueCommand(state, cmd);
        }
        const span = DIRECTOR_AI_THINK_MAX - DIRECTOR_AI_THINK_MIN;
        state.director.aiThinkTimer = DIRECTOR_AI_THINK_MIN + nextRand(state) * span;
      }
    }
  }
}

/** Step 2: Drain and validate all queued ClientCommands (Defenders + Human/AI Director). */
function step2ProcessCommands(state: MatchState): void {
  const queue = state.commandQueue.splice(0, state.commandQueue.length);

  for (const cmd of queue) {
    if (cmd.type === 'DEF_MOVE') {
      const def = state.defenders.find((d) => d.id === cmd.actorId);
      if (!def) continue;

      const rawX = Number.isFinite(cmd.moveX) ? cmd.moveX : 0;
      const rawY = Number.isFinite(cmd.moveY) ? cmd.moveY : 0;
      const len = Math.hypot(rawX, rawY);
      if (len > 1) {
        def.moveX = rawX / len;
        def.moveY = rawY / len;
      } else {
        def.moveX = rawX;
        def.moveY = rawY;
      }
      // Instant velocity snap: zero acceleration ramp, zero deceleration drift.
      def.vx = def.moveX * DEFENDER_SPEED;
      def.vy = def.moveY * DEFENDER_SPEED;
      continue;
    }

    if (cmd.type === 'DEF_SWING') {
      const def = state.defenders.find((d) => d.id === cmd.actorId);
      if (!def || def.downed || def.flawStumbleTimer > 0 || def.ultWindupTimer > 0) continue;

      // Independent per-tick swing intent + 140ms input buffer: NEVER modifies moveX/moveY/vx/vy.
      def.swingRequested = true;
      def.swingBufferTimer = SWING_INPUT_BUFFER;
      if (cmd.manualAim !== undefined) {
        def.manualAim = Boolean(cmd.manualAim);
        def.bufferedSwingManualAim = Boolean(cmd.manualAim);
      } else {
        def.bufferedSwingManualAim = false;
      }
      if (cmd.aimAngle !== undefined && Number.isFinite(cmd.aimAngle)) {
        def.aimAngle = cmd.aimAngle;
        def.bufferedSwingAimAngle = cmd.aimAngle;
      } else {
        def.bufferedSwingAimAngle = null;
      }
      continue;
    }

    if (cmd.type === 'DEF_ULT') {
      const def = state.defenders.find((d) => d.id === cmd.actorId);
      if (
        !def ||
        def.heroId !== 'mumei' ||
        def.downed ||
        def.ultWindupTimer > 0 ||
        def.flawStumbleTimer > 0 ||
        def.ultCharge < def.ultMaxCharge
      ) {
        continue;
      }

      // Reset charge AFTER pre-check passes; pick nearest living enemy within autoTargetRange or caster pos
      def.ultCharge = 0;
      def.attackCooldown = 0;
      def.swingBufferTimer = 0;
      def.swingRequested = false;

      let tx = def.x;
      let ty = def.y;
      if (
        cmd.targetX !== undefined &&
        cmd.targetY !== undefined &&
        Number.isFinite(cmd.targetX) &&
        Number.isFinite(cmd.targetY)
      ) {
        tx = clamp(cmd.targetX, 0.5, ARENA_WIDTH - 0.5);
        ty = clamp(cmd.targetY, 0.5, ARENA_HEIGHT - 0.5);
      } else {
        let bestZ: ZombieState | null = null;
        let bestD: number = MUMEI_CONFIG.cruelSun.autoTargetRange;
        for (const z of state.zombies) {
          if (z.hp <= 0) continue;
          const d = dist(def.x, def.y, z.x, z.y);
          if (d <= bestD) {
            bestD = d;
            bestZ = z;
          }
        }
        if (bestZ) {
          tx = bestZ.x;
          ty = bestZ.y;
        }
      }

      def.ultTargetX = tx;
      def.ultTargetY = ty;
      def.ultWindupTimer = MUMEI_CONFIG.cruelSun.windupDuration;
      continue;
    }

    if (cmd.type === 'MOVE_AIM') {
      const def = state.defenders.find((d) => d.id === cmd.actorId);
      if (!def) continue;

      const rawX = Number.isFinite(cmd.moveX) ? cmd.moveX : 0;
      const rawY = Number.isFinite(cmd.moveY) ? cmd.moveY : 0;
      const len = Math.hypot(rawX, rawY);
      if (len > 1) {
        def.moveX = rawX / len;
        def.moveY = rawY / len;
      } else {
        def.moveX = rawX;
        def.moveY = rawY;
      }
      def.vx = def.moveX * DEFENDER_SPEED;
      def.vy = def.moveY * DEFENDER_SPEED;
      def.manualAim = Boolean(cmd.manualAim);
      if (Number.isFinite(cmd.aimAngle)) {
        def.aimAngle = cmd.aimAngle;
      }
      def.manualAttack = Boolean(cmd.manualAttack);
      if (def.manualAttack) {
        def.swingBufferTimer = Math.max(def.swingBufferTimer, SWING_INPUT_BUFFER);
      }
      continue;
    }

    if (cmd.type === 'DASH' || cmd.type === 'DEF_DASH') {
      const def = state.defenders.find((d) => d.id === cmd.actorId);
      if (!def || def.downed || def.flawStumbleTimer > 0 || def.ultWindupTimer > 0) continue;

      if (def.dashCooldown <= 0 && def.dashTimer <= 0) {
        executeDash(state, def);
      } else {
        // 140ms dash input buffer so taps pressed just before readiness fire on frame 1
        def.dashBufferTimer = DASH_INPUT_BUFFER;
      }
      continue;
    }

    if (cmd.type === 'BUILD') {
      const def = state.defenders.find((d) => d.id === cmd.actorId);
      if (!def) continue;

      const check = validateBuildPlacement(state, def, cmd.kind, cmd.tileX, cmd.tileY);
      if (!check.ok) continue;

      const cfg = DEPLOYABLE_CONFIG[cmd.kind];
      def.scrap -= cfg.cost;
      const dep: DeployableState = {
        id: nextId(state, 'dep'),
        kind: cmd.kind,
        ownerId: def.id,
        tileX: cmd.tileX,
        tileY: cmd.tileY,
        x: cmd.tileX + 0.5,
        y: cmd.tileY + 0.5,
        hp: cfg.maxHp,
        maxHp: cfg.maxHp,
        fusing: false,
        fuseTimer: 0,
        fireCooldown: 0,
        aimAngle: 0,
      };
      state.deployables.push(dep);
      continue;
    }

    if (cmd.type === 'DIR_CAST') {
      const check = validateDirectorCast(state, cmd.actorId, cmd.cast, cmd.x, cmd.y);
      if (!check.ok) continue;

      state.director.dread -= check.cost;
      state.director.castsCount += 1;

      let spawnCount = 0;
      let spawnDuration = 0;
      if (cmd.cast === 'FRENZY') {
        state.director.frenzyCooldown = DIRECTOR_CAST_CONFIG.FRENZY.cooldown;
      } else {
        const spawnCfg = DIRECTOR_CAST_CONFIG[cmd.cast];
        spawnCount = spawnCfg.zombieCount;
        spawnDuration = spawnCfg.spawnDuration;
      }
      const cfg = DIRECTOR_CAST_CONFIG[cmd.cast];
      const spawnInterval = spawnDuration > 0 && spawnCount > 0 ? spawnDuration / spawnCount : 0;

      state.telegraphs.push({
        id: nextId(state, 'tel'),
        kind: cmd.cast,
        x: cmd.x,
        y: cmd.y,
        radius: cfg.radius,
        duration: cfg.telegraphDuration,
        remaining: cfg.telegraphDuration,
        spawningActive: false,
        spawnsRemaining: spawnCount,
        spawnInterval,
        spawnAccumulator: 0,
      });
    }
  }
}

/** Step 3: Tick Telegraphs, HORDE_12 streaming rifts, and active Frenzy zones. */
function step3TelegraphsAndFrenzy(state: MatchState, dt: number): void {
  // Update active Frenzy zones
  for (let i = state.frenzyZones.length - 1; i >= 0; i--) {
    const zone = state.frenzyZones[i];
    zone.remaining -= dt;
    if (zone.remaining <= 0) {
      state.frenzyZones.splice(i, 1);
    }
  }

  // Update Telegraphs
  for (let i = state.telegraphs.length - 1; i >= 0; i--) {
    const tel = state.telegraphs[i];

    if (!tel.spawningActive) {
      tel.remaining -= dt;
      if (tel.remaining > 0) continue;

      if (tel.kind === 'SINGLE') {
        spawnZombie(state, tel.x, tel.y);
        state.telegraphs.splice(i, 1);
      } else if (tel.kind === 'PACK_5') {
        const count = DIRECTOR_CAST_CONFIG.PACK_5.zombieCount;
        for (let k = 0; k < count; k++) {
          const angle = (k / count) * Math.PI * 2 + nextRand(state) * 0.4;
          const r = 0.65 + nextRand(state) * 0.7;
          spawnZombie(state, tel.x + Math.cos(angle) * r, tel.y + Math.sin(angle) * r);
        }
        state.telegraphs.splice(i, 1);
      } else if (tel.kind === 'HORDE_12') {
        // Transition into 2.0s active rift spawning 12 zombies over 2.0s
        tel.spawningActive = true;
        tel.remaining = DIRECTOR_CAST_CONFIG.HORDE_12.spawnDuration;
        tel.spawnAccumulator = tel.spawnInterval; // Spawn first immediately upon rift open
      } else if (tel.kind === 'FRENZY') {
        state.frenzyZones.push({
          id: nextId(state, 'frz'),
          x: tel.x,
          y: tel.y,
          radius: DIRECTOR_CAST_CONFIG.FRENZY.radius,
          remaining: DIRECTOR_CAST_CONFIG.FRENZY.duration,
          duration: DIRECTOR_CAST_CONFIG.FRENZY.duration,
        });
        state.telegraphs.splice(i, 1);
      }
      continue;
    }

    // Active HORDE_12 rift streaming spawns
    tel.remaining = Math.max(0, tel.remaining - dt);
    tel.spawnAccumulator += dt;
    while (tel.spawnsRemaining > 0 && tel.spawnAccumulator >= tel.spawnInterval) {
      tel.spawnAccumulator -= tel.spawnInterval;
      tel.spawnsRemaining -= 1;
      const angle = nextRand(state) * Math.PI * 2;
      const r = nextRand(state) * (tel.radius * 0.75);
      spawnZombie(state, tel.x + Math.cos(angle) * r, tel.y + Math.sin(angle) * r);
    }

    if (tel.spawnsRemaining <= 0 && tel.remaining <= 0) {
      state.telegraphs.splice(i, 1);
    }
  }
}

/** Step 4: Update Defenders (revive/respawn, movement/dash, auto & manual sword attacks). */
function step4Defenders(state: MatchState, dt: number): void {
  const reviveR2 = DEFENDER_REVIVE_RADIUS * DEFENDER_REVIVE_RADIUS;

  for (let idx = 0; idx < state.defenders.length; idx++) {
    const def = state.defenders[idx];

    if (def.downed) {
      def.respawnTimer = Math.max(0, def.respawnTimer - dt);

      // Check teammate revive within 1.5 tiles for 2.5s
      let teammateNearby = false;
      for (const mate of state.defenders) {
        if (mate.id === def.id || mate.downed) continue;
        if (distSq(def.x, def.y, mate.x, mate.y) <= reviveR2) {
          teammateNearby = true;
          break;
        }
      }

      if (teammateNearby) {
        def.reviveProgress += dt;
        if (def.reviveProgress >= DEFENDER_REVIVE_TIME) {
          // Instant revive in place
          def.downed = false;
          def.hp = def.maxHp;
          def.respawnTimer = 0;
          def.reviveProgress = 0;
          continue;
        }
      } else {
        def.reviveProgress = 0;
      }

      if (def.respawnTimer <= 0) {
        // 10s Respawn at Keep
        const spawn = getDefenderSpawnPos(idx);
        const pos = { x: spawn.x, y: spawn.y };
        resolveStaticCollisions(pos, def.radius, state.deployables);
        def.x = pos.x;
        def.y = pos.y;
        def.downed = false;
        def.hp = def.maxHp;
        def.reviveProgress = 0;
      }
      continue;
    }

    // Living defender timers
    if (def.attackCooldown > 0) def.attackCooldown = Math.max(0, def.attackCooldown - dt);
    if (def.dashCooldown > 0) def.dashCooldown = Math.max(0, def.dashCooldown - dt);
    if (def.invulnTimer > 0) def.invulnTimer = Math.max(0, def.invulnTimer - dt);
    if (def.swingBufferTimer > 0) def.swingBufferTimer = Math.max(0, def.swingBufferTimer - dt);
    if (def.dashBufferTimer > 0) def.dashBufferTimer = Math.max(0, def.dashBufferTimer - dt);

    // Mumei transient status timers (non-retained BLK, Watermelon Intercept, 3-hit swing step reset)
    if (def.blockTimer > 0) {
      def.blockTimer = Math.max(0, def.blockTimer - dt);
      if (def.blockTimer <= 0) {
        def.block = 0;
      }
    }
    if (def.interceptTimer > 0) {
      def.interceptTimer = Math.max(0, def.interceptTimer - dt);
      if (def.interceptTimer <= 0) {
        def.interceptTargetKind = null;
        def.interceptTargetId = null;
      }
    }
    if (def.swingStepResetTimer > 0) {
      def.swingStepResetTimer = Math.max(0, def.swingStepResetTimer - dt);
      if (def.swingStepResetTimer <= 0) {
        def.swingStep = 0;
      }
    }

    // Weak in the Knees (FLAW): brief 0.5s comic stumble freeze, then clears cleanly
    if (def.flawStumbleTimer > 0) {
      def.flawStumbleTimer = Math.max(0, def.flawStumbleTimer - dt);
      def.vx = 0;
      def.vy = 0;
      def.swingRequested = false;
      def.swingBufferTimer = 0;
      def.dashBufferTimer = 0;
      continue;
    }

    // CRUEL SUN wind-up: slowed 0.4x movement, suppresses swings/dash, resolves on 0
    if (def.ultWindupTimer > 0) {
      def.ultWindupTimer = Math.max(0, def.ultWindupTimer - dt);
      const posW = { x: def.x, y: def.y };
      const slowSpeed = DEFENDER_SPEED * MUMEI_CONFIG.cruelSun.windupMoveMult;
      def.vx = def.moveX * slowSpeed;
      def.vy = def.moveY * slowSpeed;
      if (Math.abs(def.moveX) > 1e-4 || Math.abs(def.moveY) > 1e-4) {
        posW.x += def.vx * dt;
        posW.y += def.vy * dt;
      } else {
        def.vx = 0;
        def.vy = 0;
      }
      resolveStaticCollisions(posW, def.radius, state.deployables);
      def.x = Number.isFinite(posW.x) ? posW.x : def.x;
      def.y = Number.isFinite(posW.y) ? posW.y : def.y;
      def.swingRequested = false;

      if (def.ultWindupTimer <= 0) {
        resolveCruelSun(state, def);
      }
      continue;
    }

    // Fire buffered dash on exact frame of readiness (cancels swing recovery immediately)
    if (def.dashBufferTimer > 0 && def.dashCooldown <= 0 && def.dashTimer <= 0) {
      executeDash(state, def);
    }

    // Movement or Dash burst (zero acceleration ramp, zero deceleration friction, never frozen by swings)
    const pos = { x: def.x, y: def.y };
    if (def.dashTimer > 0) {
      const dashStep = Math.min(dt, def.dashTimer);
      const dashSpeed = DASH_DISTANCE / DASH_DURATION;
      def.vx = def.dashDirX * dashSpeed;
      def.vy = def.dashDirY * dashSpeed;
      pos.x += def.vx * dashStep;
      pos.y += def.vy * dashStep;
      def.dashTimer = Math.max(0, def.dashTimer - dt);
      if (def.dashTimer === 0) {
        // Snap right back to current stick/key input velocity the instant dash ends
        def.vx = def.moveX * DEFENDER_SPEED;
        def.vy = def.moveY * DEFENDER_SPEED;
      }
    } else {
      def.vx = def.moveX * DEFENDER_SPEED;
      def.vy = def.moveY * DEFENDER_SPEED;
      if (Math.abs(def.moveX) > 1e-4 || Math.abs(def.moveY) > 1e-4) {
        pos.x += def.vx * dt;
        pos.y += def.vy * dt;
        if (!def.manualAim) {
          def.facingAngle = Math.atan2(def.moveY, def.moveX);
        }
      } else {
        def.vx = 0;
        def.vy = 0;
      }
    }

    if (def.manualAim) {
      def.facingAngle = def.aimAngle;
    }

    resolveStaticCollisions(pos, def.radius, state.deployables);
    def.x = Number.isFinite(pos.x) ? pos.x : def.x;
    def.y = Number.isFinite(pos.y) ? pos.y : def.y;

    // Dashing past Keep / Turret / living Ally arms Watermelon Intercept on closest target
    if (def.dashTimer > 0 && def.heroId === 'mumei') {
      armWatermelonIntercept(state, def, false);
    }

    // Auto-attack swings automatically when any living zombie is in active sword reach (even while moving).
    // Independent DEF_SWING / swingBufferTimer / manualAttack triggers swing without affecting movement.
    const swingIntent = def.swingRequested || def.swingBufferTimer > 0 || def.manualAttack;
    def.swingRequested = false;

    if (def.attackCooldown <= 0) {
      const spec = getActiveSwingSpec(def);
      let nearestInReach: ZombieState | null = null;
      let nearestInReachDist = Number.POSITIVE_INFINITY;
      let nearestKiteTarget: ZombieState | null = null;
      let nearestKiteDist = Number.POSITIVE_INFINITY;
      const kiteRange = spec.reach * 1.8;

      for (const z of state.zombies) {
        if (z.hp <= 0) continue;
        const d = dist(def.x, def.y, z.x, z.y);
        if (d <= spec.reach + z.radius && d < nearestInReachDist) {
          nearestInReachDist = d;
          nearestInReach = z;
        }
        if (d <= kiteRange + z.radius && d < nearestKiteDist) {
          nearestKiteDist = d;
          nearestKiteTarget = z;
        }
      }

      if (nearestInReach) {
        const useManual = def.manualAim || def.bufferedSwingManualAim;
        const swingAngle = useManual
          ? def.bufferedSwingAimAngle ?? def.aimAngle
          : Math.atan2(nearestInReach.y - def.y, nearestInReach.x - def.x);
        performSwordSwing(state, def, swingAngle);
        def.swingBufferTimer = 0;
        def.bufferedSwingAimAngle = null;
        def.bufferedSwingManualAim = false;
      } else if (swingIntent) {
        const useManual = def.manualAim || def.bufferedSwingManualAim;
        let swingAngle: number;
        if (useManual) {
          swingAngle = def.bufferedSwingAimAngle ?? def.aimAngle;
        } else if (nearestKiteTarget) {
          // Mobile aim-while-kiting: auto-snap manual swing toward nearest enemy within 1.8x reach
          swingAngle = Math.atan2(nearestKiteTarget.y - def.y, nearestKiteTarget.x - def.x);
        } else {
          swingAngle = def.facingAngle;
        }
        performSwordSwing(state, def, swingAngle);
        def.swingBufferTimer = 0;
        def.bufferedSwingAimAngle = null;
        def.bufferedSwingManualAim = false;
      }
    }
  }
}

/** Step 5: Update Deployables (Barrel 0.4s fuses + chain detonations, Turret attacks). */
function step5Deployables(state: MatchState, dt: number): void {
  // 5a. Barrel fuses
  for (const dep of state.deployables) {
    if (dep.kind !== 'BARREL' || dep.hp <= 0 || !dep.fusing) continue;
    dep.fuseTimer -= dt;
    if (dep.fuseTimer <= 0) {
      detonateBarrelChain(state, dep);
    }
  }

  // 5b. Turret fire
  const turretCfg = DEPLOYABLE_CONFIG.TURRET;
  const turretRangeSq = turretCfg.range * turretCfg.range;

  for (const dep of state.deployables) {
    if (dep.kind !== 'TURRET' || dep.hp <= 0) continue;
    if (dep.fireCooldown > 0) {
      dep.fireCooldown = Math.max(0, dep.fireCooldown - dt);
    }
    if (dep.fireCooldown > 0) continue;

    let nearest: ZombieState | null = null;
    let bestD2 = turretRangeSq;
    for (const z of state.zombies) {
      if (z.hp <= 0) continue;
      const d2 = distSq(dep.x, dep.y, z.x, z.y);
      if (d2 <= bestD2) {
        bestD2 = d2;
        nearest = z;
      }
    }

    if (nearest) {
      dep.aimAngle = Math.atan2(nearest.y - dep.y, nearest.x - dep.x);
      dep.fireCooldown = turretCfg.fireInterval;
      const markBonus = (nearest.markStacks || 0) * MUMEI_CONFIG.mark.bonusDamagePerStack;
      const boltDamage = turretCfg.damage + markBonus;
      nearest.hp -= boltDamage;
      pushEvent(state, {
        kind: 'DAMAGE',
        targetId: nearest.id,
        targetKind: 'ZOMBIE',
        x: nearest.x,
        y: nearest.y,
        amount: Math.round(boltDamage),
        crit: markBonus > 0,
        ttl: 0.2,
      });
      pushEvent(state, {
        kind: 'TRACER',
        fromX: dep.x,
        fromY: dep.y,
        toX: nearest.x,
        toY: nearest.y,
        ttl: 0.14,
      });
      if (nearest.hp <= 0) {
        nearest.hp = 0;
        const dx = nearest.x - dep.x;
        const dy = nearest.y - dep.y;
        const d = Math.hypot(dx, dy);
        const nx = d > 1e-5 ? dx / d : Math.cos(dep.aimAngle);
        const ny = d > 1e-5 ? dy / d : Math.sin(dep.aimAngle);
        pushEvent(state, {
          kind: 'ZOMBIE_DEATH',
          x: nearest.x,
          y: nearest.y,
          impulseX: nx * 4.5,
          impulseY: ny * 4.5,
          frenzied: nearest.frenzied,
          cause: 'TURRET',
          ttl: 0.25,
        });
        awardKillCredit(state, dep.ownerId, 'TURRET', false);
      }
    }
  }
}

/** Step 6: Update Zombies (MRK/SCR status decay & burn, targeting, steering, attacks). */
function step6Zombies(state: MatchState, dt: number): void {
  const callbacks = {
    onDamageDefender: (defender: DefenderState, dmg: number) =>
      applyDefenderDamage(state, defender, dmg, { isAttack: true, bypassBlock: false }),
    onDamageKeep: (dmg: number) => damageKeep(state, dmg),
    onDamageDeployable: (dep: DeployableState, dmg: number) => damageDeployableByZombie(state, dep, dmg),
  };

  for (const z of state.zombies) {
    if (z.hp <= 0) continue;

    // MRK decay (1 stack every 4.0s)
    if (z.markStacks > 0) {
      z.markDecayTimer -= dt;
      if (z.markDecayTimer <= 0) {
        z.markStacks = Math.max(0, z.markStacks - 1);
        z.markDecayTimer = z.markStacks > 0 ? MUMEI_CONFIG.mark.decayInterval : 0;
      }
    }

    // SCR burn DoT (tickDMG * stacks every 1.5s, isAttack: false, then decay 1 stack)
    if (z.scorchStacks > 0) {
      z.scorchTickTimer -= dt;
      if (z.scorchTickTimer <= 0) {
        const burnDmg = MUMEI_CONFIG.scorch.tickDamagePerStack * z.scorchStacks;
        z.hp -= burnDmg;
        pushEvent(state, {
          kind: 'DAMAGE',
          targetId: z.id,
          targetKind: 'ZOMBIE',
          x: z.x,
          y: z.y,
          amount: Math.round(burnDmg),
          crit: false,
          ttl: 0.2,
        });
        z.scorchStacks = Math.max(0, z.scorchStacks - 1);
        const wasFromUlt = z.scorchFromUlt;
        const ownerId = z.scorchSourceOwnerId ?? '';
        if (z.hp <= 0) {
          z.hp = 0;
          pushEvent(state, {
            kind: 'ZOMBIE_DEATH',
            x: z.x,
            y: z.y,
            impulseX: 0,
            impulseY: -3.0,
            frenzied: z.frenzied,
            cause: 'SCORCH',
            ttl: 0.25,
          });
          awardKillCredit(state, ownerId, 'SCORCH', wasFromUlt);
          continue;
        }
        if (z.scorchStacks > 0) {
          z.scorchTickTimer = MUMEI_CONFIG.scorch.tickInterval;
        } else {
          z.scorchTickTimer = 0;
          z.scorchFromUlt = false;
          z.scorchSourceOwnerId = null;
        }
      }
    }

    stepZombiePathingAndCombat(state, z, dt, callbacks);
  }
  resolveZombiePairwiseSeparation(state);
}

/** Step 7: Cleanup dead entities/events & resolve Wave transitions / Win conditions. */
function step7CleanupAndEndConditions(state: MatchState, dt: number): void {
  // Prune dead zombies and destroyed deployables
  state.zombies = state.zombies.filter((z) => z.hp > 0);
  state.deployables = state.deployables.filter((dep) => dep.hp > 0);

  // Decay transient VFX events
  for (let i = state.events.length - 1; i >= 0; i--) {
    state.events[i].ttl -= dt;
    if (state.events[i].ttl <= 0) {
      state.events.splice(i, 1);
    }
  }

  // End conditions (EXACT priority: Keep HP <= 0 checked FIRST so simultaneous tie awards win to DIRECTOR)
  if (state.keep.hp <= 0) {
    state.keep.hp = 0;
    state.phase = 'ENDED';
    state.winner = 'DIRECTOR';
    return;
  }

  if (state.phase === 'SIEGE' && state.phaseTimer <= 0) {
    if (state.wave >= TOTAL_WAVES) {
      state.phase = 'ENDED';
      state.winner = 'DEFENDERS';
    } else {
      state.wave += 1;
      state.phase = 'PREP';
      state.phaseTimer = PREP_DURATION;
      // Guarantee every 20s PREP phase is a clean breather with zero leftover threats
      state.zombies = [];
      state.telegraphs = [];
      state.frenzyZones = [];
      // Clear transient Mumei combat statuses on wave end while carrying over ultCharge!
      for (const def of state.defenders) {
        clearDefenderTransientStatus(def);
      }
    }
  } else if (state.phase === 'PREP' && state.phaseTimer <= 0) {
    state.phase = 'SIEGE';
    state.phaseTimer = SIEGE_DURATION;
  }
}

/**
 * Advance simulation by one fixed step (default FIXED_DT = 0.05s / 20 Hz)
 * executing the exact 7-step tick order.
 */
export function stepMatch(state: MatchState, dt: number = FIXED_DT): void {
  if (state.phase === 'ENDED') return;
  if (!Number.isFinite(dt) || dt <= 0) return;
  const safeDt = Math.min(dt, 0.1);

  step1ClockDreadAndDirectorAi(state, safeDt);
  step2ProcessCommands(state);
  step3TelegraphsAndFrenzy(state, safeDt);
  step4Defenders(state, safeDt);
  step5Deployables(state, safeDt);
  step6Zombies(state, safeDt);
  step7CleanupAndEndConditions(state, safeDt);
}

/** Build a JSON-serializable snapshot of MatchState for 10 Hz WebSocket broadcast. */
export function toMatchSnapshot(state: MatchState): MatchSnapshot {
  const { commandQueue: _discard, ...snapshot } = state;
  return snapshot;
}

/** Fast shallow-struct clone of MatchSnapshot for zero-aliasing local ticks (avoids structuredClone cost). */
export function cloneMatchSnapshot(state: MatchState): MatchSnapshot {
  return {
    roomCode: state.roomCode,
    tick: state.tick,
    time: state.time,
    wave: state.wave,
    phase: state.phase,
    phaseTimer: state.phaseTimer,
    winner: state.winner,
    keep: { ...state.keep },
    defenders: state.defenders.map((d) => ({ ...d })),
    zombies: state.zombies.map((z) => ({ ...z })),
    deployables: state.deployables.map((dep) => ({ ...dep })),
    telegraphs: state.telegraphs.map((tel) => ({ ...tel })),
    frenzyZones: state.frenzyZones.map((zone) => ({ ...zone })),
    director: { ...state.director },
    events: state.events.map((ev) => ({ ...ev })),
    nextEntityId: state.nextEntityId,
    nextEventId: state.nextEventId,
    rngState: state.rngState,
  };
}
