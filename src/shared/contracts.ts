// Shared simulation contracts, wire protocol, and locked game constants.
// ZERO React, Canvas, or DOM dependencies.

export const FIXED_DT = 0.05; // 20 Hz simulation tick
export const SNAPSHOT_INTERVAL_TICKS = 2; // 10 Hz snapshot broadcast

// 1. Arena & Camera
export const ARENA_WIDTH = 48;
export const ARENA_HEIGHT = 32;
export const TILE_SIZE = 32;

export const KEEP_CENTER_X = 24;
export const KEEP_CENTER_Y = 16;
export const KEEP_SIZE = 4;
export const KEEP_MIN_X = KEEP_CENTER_X - KEEP_SIZE / 2; // 22
export const KEEP_MAX_X = KEEP_CENTER_X + KEEP_SIZE / 2; // 26
export const KEEP_MIN_Y = KEEP_CENTER_Y - KEEP_SIZE / 2; // 14
export const KEEP_MAX_Y = KEEP_CENTER_Y + KEEP_SIZE / 2; // 18
export const KEEP_EXCLUSION_RADIUS = 6;
export const KEEP_BASE_HP = 1000;
export const KEEP_HP_PER_EXTRA_DEFENDER = 250;

export const CAMERA_MIN_ZOOM = 0.65;
export const CAMERA_MAX_ZOOM = 1.5;
export const CAMERA_DEFAULT_ZOOM = 1.0;

// 2. Waves & End Conditions
export const TOTAL_WAVES = 5;
export const PREP_DURATION = 20; // 0:20
export const SIEGE_DURATION = 100; // 1:40

// 3. Shared Base Defender (Sword-Only Greybox)
export const DEFENDER_MAX_HP = 100;
export const DEFENDER_SPEED = 5.5;
export const DEFENDER_RADIUS = 0.4;
export const DEFENDER_STARTING_SCRAP = 60;
export const DEFENDER_RESPAWN_TIME = 10;
export const DEFENDER_REVIVE_RADIUS = 1.5;
export const DEFENDER_REVIVE_TIME = 2.5;

export const DASH_DISTANCE = 3.2;
export const DASH_DURATION = 0.2;
export const DASH_IFRAMES = 0.2;
export const DASH_COOLDOWN = 3.5;
export const SWING_INPUT_BUFFER = 0.14; // 140ms mobile input buffer
export const DASH_INPUT_BUFFER = 0.14; // 140ms mobile input buffer

export type SwordTier = 1 | 2 | 3;

export interface SwordSpec {
  tier: SwordTier;
  name: string;
  comboThreshold: number;
  attacksPerSecond: number;
  damage: number;
  coneDeg: number;
  reach: number;
  knockback: number;
  maxHits: number; // Infinity for cleave all
  staggerDuration: number;
}

export const SWORD_TIERS: Record<SwordTier, SwordSpec> = {
  1: {
    tier: 1,
    name: 'Short Sword',
    comboThreshold: 0,
    attacksPerSecond: 2.4,
    damage: 22,
    coneDeg: 110,
    reach: 2.1,
    knockback: 0.35,
    maxHits: 3,
    staggerDuration: 0,
  },
  2: {
    tier: 2,
    name: 'Broadsword',
    comboThreshold: 15,
    attacksPerSecond: 2.0,
    damage: 34,
    coneDeg: 150,
    reach: 2.6,
    knockback: 0.6,
    maxHits: Number.POSITIVE_INFINITY,
    staggerDuration: 0,
  },
  3: {
    tier: 3,
    name: 'Greatsword',
    comboThreshold: 40,
    attacksPerSecond: 1.3,
    damage: 58,
    coneDeg: 220,
    reach: 3.1,
    knockback: 1.0,
    maxHits: Number.POSITIVE_INFINITY,
    staggerDuration: 0.15,
  },
};

export function getSwordTier(combo: number): SwordTier {
  if (combo >= SWORD_TIERS[3].comboThreshold) return 3;
  if (combo >= SWORD_TIERS[2].comboThreshold) return 2;
  return 1;
}

// Mumei (unit.mumei — The Watermelon Knight) locked kit constants
export type HeroId = 'knight' | 'mumei';
export type CruelSunBracket = 'nat1' | 'oops' | 'solid' | 'big' | 'nat20';
export type InterceptTargetKind = 'KEEP' | 'TURRET' | 'ALLY';

export const MUMEI_CONFIG = {
  maxHp: 120,
  dashCooldown: 3.0,
  dashBlock: 25,
  blockDuration: 3.0,
  interceptArmRadius: 2.8,
  interceptDuration: 4.0,
  swingStepResetTime: 2.2,
  melonBash: {
    damage: 22,
    cooldown: 0.42,
    reach: 2.3,
    coneDeg: 105,
    knockback: 0.35,
    maxHits: 3,
    markStacksApplied: 1,
  },
  solarCleave: {
    damage: 38,
    cooldown: 0.62,
    reach: 3.0,
    coneDeg: 200,
    knockback: 0.75,
    scorchStacksApplied: 1,
  },
  mark: {
    bonusDamagePerStack: 4,
    maxStacks: 3,
    decayInterval: 4.0,
  },
  scorch: {
    tickDamagePerStack: 6,
    tickInterval: 1.5,
    maxStacks: 5,
  },
  comboStaggerDuration: 0.5,
  cruelSun: {
    maxKills: 12,
    windupDuration: 0.45,
    windupMoveMult: 0.4,
    autoTargetRange: 4.5,
    radius: 4.2,
    hitStopDuration: 0.08,
    nat1: {
      enemyDamage: 0,
      splashDamage: 18,
      flawSelfDamage: 6,
      flawStumbleDuration: 0.5,
    },
    oops: {
      enemyDamage: 45,
      splashDamage: 10,
    },
    solid: {
      enemyDamage: 95,
      scorchStacks: 2,
    },
    big: {
      enemyDamage: 135,
      scorchStacks: 2,
    },
    nat20: {
      enemyDamage: 220,
      scorchStacks: 3,
    },
  },
} as const;

export function getCruelSunBracket(roll: number): CruelSunBracket {
  if (roll <= 1) return 'nat1';
  if (roll <= 6) return 'oops';
  if (roll <= 14) return 'solid';
  if (roll <= 19) return 'big';
  return 'nat20';
}

// Deployables
export type DeployableKind = 'BARRICADE' | 'BARREL' | 'TURRET';

export const DEPLOYABLE_CONFIG = {
  BARRICADE: {
    cost: 20,
    maxHp: 180,
    solid: true,
  },
  BARREL: {
    cost: 35,
    maxHp: 1,
    solid: false,
    fuseDuration: 0.4,
    explosionRadius: 2.5,
    explosionDamage: 140,
    defenderPushback: 1.5,
  },
  TURRET: {
    cost: 75,
    maxHp: 120,
    solid: true,
    damage: 12,
    fireInterval: 0.6,
    range: 6.0,
    maxPerDefender: 2,
  },
} as const;

// 4. Basic Zombie
export const ZOMBIE_BASE_HP = 60;
export const ZOMBIE_BASE_SPEED = 2.4;
export const ZOMBIE_BASE_DAMAGE = 12;
export const ZOMBIE_ATTACK_INTERVAL = 1.1;
export const ZOMBIE_RADIUS = 0.38;
export const ZOMBIE_AGGRO_RANGE = 4.5;
export const ZOMBIE_KILL_SCRAP = 10;
export const ZOMBIE_HP_WAVE_MULT = [1.0, 1.25, 1.55, 1.9, 2.3] as const;
export const ZOMBIE_SPEED_WAVE_MULT = [1.0, 1.05, 1.1, 1.15, 1.2] as const;

// 5. Director
export type DirectorMode = 'AI' | 'HUMAN';
export type DirectorCastKind = 'SINGLE' | 'PACK_5' | 'HORDE_12' | 'FRENZY';

export const DIRECTOR_START_DREAD = 100;
export const DIRECTOR_MAX_DREAD = 400;
export const DIRECTOR_REGEN_BASE = 4.5;
export const DIRECTOR_REGEN_PER_DEFENDER = 3.0;
export const DIRECTOR_REGEN_WAVE_MULT = [1.0, 1.15, 1.3, 1.45, 1.6] as const;
export const DIRECTOR_ALL_DOWN_REGEN_MULT = 1.5;

export const DIRECTOR_DREAD_DEPLOYABLE_DESTROYED = 8;
export const DIRECTOR_DREAD_DEFENDER_DOWNED = 25;
export const DIRECTOR_DREAD_KEEP_DAMAGE_STEP = 50;
export const DIRECTOR_DREAD_KEEP_DAMAGE_REWARD = 5;

export const DIRECTOR_NEAR_DEFENDER_RADIUS = 3.0;
export const DIRECTOR_NEAR_DEFENDER_SURCHARGE = 10;
export const DIRECTOR_AI_THINK_MIN = 1.5;
export const DIRECTOR_AI_THINK_MAX = 2.5;

export const DIRECTOR_CAST_CONFIG = {
  SINGLE: {
    cost: 15,
    telegraphDuration: 1.5,
    radius: 0.9,
    zombieCount: 1,
    spawnDuration: 0,
    cooldown: 0,
  },
  PACK_5: {
    cost: 65,
    telegraphDuration: 2.0,
    radius: 1.8,
    zombieCount: 5,
    spawnDuration: 0,
    cooldown: 0,
  },
  HORDE_12: {
    cost: 140,
    telegraphDuration: 2.5,
    radius: 2.6,
    zombieCount: 12,
    spawnDuration: 2.0,
    cooldown: 0,
  },
  FRENZY: {
    cost: 50,
    telegraphDuration: 0.8,
    radius: 4.0,
    duration: 6.0,
    speedMult: 1.35,
    damageMult: 1.3,
    cooldown: 10.0,
  },
} as const;

// Match State Types
export type MatchPhase = 'PREP' | 'SIEGE' | 'ENDED';
export type MatchWinner = 'DEFENDERS' | 'DIRECTOR' | null;
export type PlayerRole = 'DEFENDER' | 'DIRECTOR';

export interface KeepState {
  x: number;
  y: number;
  size: number;
  hp: number;
  maxHp: number;
  damageAccum: number; // Tracks damage toward 50-HP Director Dread spikes
}

export interface DefenderState {
  id: string;
  name: string;
  heroId: HeroId;
  x: number;
  y: number;
  radius: number;
  hp: number;
  maxHp: number;
  scrap: number;
  combo: number;
  swordTier: SwordTier;
  facingAngle: number;
  // Mumei 3-hit chain, non-retained Block, Watermelon Intercept, Cruel Sun, & Flaw state
  swingStep: 0 | 1 | 2;
  swingStepResetTimer: number;
  block: number;
  blockTimer: number;
  interceptTargetKind: InterceptTargetKind | null;
  interceptTargetId: string | null;
  interceptTimer: number;
  ultCharge: number;
  ultMaxCharge: number;
  ultWindupTimer: number;
  ultTargetX: number;
  ultTargetY: number;
  flawStumbleTimer: number;
  // Input state (independent move / aim / swing intents)
  moveX: number;
  moveY: number;
  vx: number;
  vy: number;
  manualAim: boolean;
  aimAngle: number;
  manualAttack: boolean;
  swingRequested: boolean;
  swingBufferTimer: number;
  dashBufferTimer: number;
  bufferedSwingAimAngle: number | null;
  bufferedSwingManualAim: boolean;
  // Combat & movement timers
  attackCooldown: number;
  dashCooldown: number;
  dashTimer: number;
  dashDirX: number;
  dashDirY: number;
  invulnTimer: number;
  // Downed / revive state
  downed: boolean;
  respawnTimer: number;
  reviveProgress: number;
  // Connection state
  connected: boolean;
  kills: number;
}

export interface ZombieState {
  id: string;
  x: number;
  y: number;
  radius: number;
  hp: number;
  maxHp: number;
  speed: number;
  damage: number;
  attackCooldown: number;
  staggerTimer: number;
  frenzied: boolean;
  facingAngle: number;
  // Mumei status badges (MRK & SCR)
  markStacks: number;
  markDecayTimer: number;
  scorchStacks: number;
  scorchTickTimer: number;
  scorchSourceOwnerId: string | null;
  scorchFromUlt: boolean;
}

export interface DeployableState {
  id: string;
  kind: DeployableKind;
  ownerId: string;
  tileX: number;
  tileY: number;
  x: number; // tileX + 0.5
  y: number; // tileY + 0.5
  hp: number;
  maxHp: number;
  // Barrel fuse fields
  fusing: boolean;
  fuseTimer: number;
  // Turret fields
  fireCooldown: number;
  aimAngle: number;
}

export interface TelegraphState {
  id: string;
  kind: DirectorCastKind;
  x: number;
  y: number;
  radius: number;
  duration: number;
  remaining: number;
  // HORDE_12 streaming rift state after telegraph finishes
  spawningActive: boolean;
  spawnsRemaining: number;
  spawnInterval: number;
  spawnAccumulator: number;
}

export interface FrenzyZoneState {
  id: string;
  x: number;
  y: number;
  radius: number;
  remaining: number;
  duration: number;
}

export interface DirectorState {
  mode: DirectorMode;
  controllerId: string | null;
  dread: number;
  maxDread: number;
  frenzyCooldown: number;
  aiThinkTimer: number;
  castsCount: number;
}

export type SimEvent =
  | {
      id: number;
      kind: 'SLASH';
      actorId: string;
      heroId?: HeroId;
      swingStep?: 1 | 2 | 3;
      isSolarCleave?: boolean;
      x: number;
      y: number;
      angle: number;
      coneDeg: number;
      reach: number;
      tier: SwordTier;
      ttl: number;
    }
  | {
      id: number;
      kind: 'EXPLOSION';
      x: number;
      y: number;
      radius: number;
      ttl: number;
    }
  | {
      id: number;
      kind: 'TRACER';
      fromX: number;
      fromY: number;
      toX: number;
      toY: number;
      ttl: number;
    }
  | {
      id: number;
      kind: 'ZOMBIE_DEATH';
      x: number;
      y: number;
      impulseX: number;
      impulseY: number;
      frenzied: boolean;
      cause: 'SWORD' | 'EXPLOSION' | 'TURRET' | 'CRUEL_SUN' | 'SCORCH';
      ttl: number;
    }
  | {
      id: number;
      kind: 'DAMAGE';
      targetId: string;
      targetKind: 'ZOMBIE' | 'DEFENDER' | 'KEEP';
      x: number;
      y: number;
      amount: number;
      crit: boolean;
      ttl: number;
    }
  | {
      id: number;
      kind: 'CRUEL_SUN_RESULT';
      actorId: string;
      x: number;
      y: number;
      radius: number;
      roll: number;
      bracket: CruelSunBracket;
      success: boolean;
      ttl: number;
    }
  | {
      id: number;
      kind: 'INTERCEPT';
      actorId: string;
      fromX: number;
      fromY: number;
      toX: number;
      toY: number;
      blocked: number;
      overflow: number;
      ttl: number;
    }
  | {
      id: number;
      kind: 'STATUS_POP';
      x: number;
      y: number;
      label: string;
      tone: 'GOLD' | 'RED' | 'GREEN' | 'PURPLE' | 'SLATE';
      ttl: number;
    };

// Client Commands (shared by Defenders, Human Director, and AI Director)
export type ClientCommand =
  | {
      type: 'DEF_MOVE';
      actorId: string;
      moveX: number;
      moveY: number;
    }
  | {
      type: 'DEF_DASH';
      actorId: string;
    }
  | {
      type: 'DEF_SWING';
      actorId: string;
      aimAngle?: number;
      manualAim?: boolean;
    }
  | {
      type: 'DEF_ULT';
      actorId: string;
      targetX?: number;
      targetY?: number;
    }
  | {
      type: 'MOVE_AIM';
      actorId: string;
      moveX: number;
      moveY: number;
      aimAngle: number;
      manualAim: boolean;
      manualAttack?: boolean;
    }
  | {
      type: 'DASH';
      actorId: string;
    }
  | {
      type: 'BUILD';
      actorId: string;
      kind: DeployableKind;
      tileX: number;
      tileY: number;
    }
  | {
      type: 'DIR_CAST';
      actorId: string; // 'AI_DIRECTOR' or human director clientId
      cast: DirectorCastKind;
      x: number;
      y: number;
    };

export interface MatchState {
  roomCode: string;
  tick: number;
  time: number;
  wave: number; // 1..5
  phase: MatchPhase;
  phaseTimer: number;
  winner: MatchWinner;
  keep: KeepState;
  defenders: DefenderState[];
  zombies: ZombieState[];
  deployables: DeployableState[];
  telegraphs: TelegraphState[];
  frenzyZones: FrenzyZoneState[];
  director: DirectorState;
  events: SimEvent[];
  commandQueue: ClientCommand[];
  nextEntityId: number;
  nextEventId: number;
  rngState: number;
}

// Snapshot sent over WebSocket (strips internal commandQueue)
export type MatchSnapshot = Omit<MatchState, 'commandQueue'>;

// WebSocket Wire Messages
export type ClientWireMessage =
  | {
      type: 'JOIN_ROOM';
      roomCode?: string;
      name?: string;
      role?: PlayerRole;
      heroId?: HeroId;
      adminKey?: string;
      reconnectToken?: string;
    }
  | {
      type: 'CMD';
      command: ClientCommand;
    }
  | {
      type: 'RESTART_MATCH';
    }
  | {
      type: 'PING';
      ts: number;
    };

export type ServerWireMessage =
  | {
      type: 'JOINED';
      roomCode: string;
      entityId: string;
      role: PlayerRole;
      heroId?: HeroId;
      reconnectToken: string;
      snapshot: MatchSnapshot;
    }
  | {
      type: 'SNAPSHOT';
      snapshot: MatchSnapshot;
    }
  | {
      type: 'ERROR';
      code: string;
      message: string;
    }
  | {
      type: 'PONG';
      ts: number;
    };

export function computeKeepMaxHp(activeDefenders: number): number {
  const count = Math.max(1, activeDefenders);
  return KEEP_BASE_HP + KEEP_HP_PER_EXTRA_DEFENDER * (count - 1);
}
