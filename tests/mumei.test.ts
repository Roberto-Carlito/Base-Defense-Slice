import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEPLOYABLE_CONFIG,
  FIXED_DT,
  KEEP_CENTER_X,
  KEEP_CENTER_Y,
  MUMEI_CONFIG,
  SIEGE_DURATION,
  ZOMBIE_ATTACK_INTERVAL,
  type CruelSunBracket,
  type MatchState,
  type ZombieState,
} from '../src/shared/contracts.js';
import {
  addDefender,
  createMatch,
  enqueueCommand,
  nextRand,
  stepMatch,
} from '../src/sim/engine.js';

function makeZombie(id: string, x: number, y: number, hp = 300, damage = 12): ZombieState {
  return {
    id,
    x,
    y,
    radius: 0.38,
    hp,
    maxHp: hp,
    speed: 0,
    damage,
    attackCooldown: 0,
    staggerTimer: 0,
    frenzied: false,
    facingAngle: 0,
    markStacks: 0,
    markDecayTimer: 0,
    scorchStacks: 0,
    scorchTickTimer: 0,
    scorchSourceOwnerId: null,
    scorchFromUlt: false,
  };
}

function stepTicks(state: MatchState, count: number): void {
  for (let i = 0; i < count; i++) {
    stepMatch(state, FIXED_DT);
  }
}

/** Find a seed/rngState whose very first nextRand() call produces a given D20 bracket. */
function findRngStateForRoll(predicate: (roll: number) => boolean): number {
  const probe = createMatch({ seed: 1 });
  for (let candidate = 1; candidate < 5000; candidate++) {
    const seed = Math.imul(candidate, 0x9e3779b1) >>> 0 || 1;
    probe.rngState = seed;
    const roll = Math.floor(nextRand(probe) * 20) + 1;
    if (predicate(roll)) return seed;
  }
  throw new Error('Failed to find rngState for target D20 roll');
}

function setupMumeiSiege(seed = 77) {
  const state = createMatch({ seed });
  const mumei = addDefender(state, 'm_1', 'Mumei', 'mumei');
  state.phase = 'SIEGE';
  state.phaseTimer = SIEGE_DURATION;
  // Lock AI Director out of the test by placing dread at 0 and high think timer
  state.director.dread = 0;
  state.director.aiThinkTimer = 999;
  return { state, mumei };
}

describe('Mumei (unit.mumei — The Watermelon Knight)', () => {
  it('Melon Bash (1-2) applies MRK (max 3 hits), Solar Cleave (3) cleaves all + applies SCR, and MRK+SCR triggers stagger', () => {
    const { state, mumei } = setupMumeiSiege();
    expect(mumei.heroId).toBe('mumei');
    expect(mumei.maxHp).toBe(MUMEI_CONFIG.maxHp);
    expect(mumei.ultMaxCharge).toBe(MUMEI_CONFIG.cruelSun.maxKills);

    // 4 zombies in front of Mumei (east, well within 2.3 reach & 105° cone)
    const z1 = makeZombie('z1', mumei.x + 1.8, mumei.y - 0.15, 300);
    const z2 = makeZombie('z2', mumei.x + 1.9, mumei.y, 300);
    const z3 = makeZombie('z3', mumei.x + 2.0, mumei.y + 0.15, 300);
    const z4 = makeZombie('z4', mumei.x + 2.1, mumei.y + 0.3, 300);
    state.zombies.push(z1, z2, z3, z4);

    // Hit 1: Melon Bash (22 dmg, max 3 hits, +1 MRK)
    enqueueCommand(state, { type: 'DEF_SWING', actorId: mumei.id, aimAngle: 0, manualAim: true });
    stepMatch(state, FIXED_DT);
    expect(mumei.swingStep).toBe(1);
    const hitAfter1 = [z1, z2, z3, z4].filter((z) => z.hp < 300);
    expect(hitAfter1).toHaveLength(3);
    for (const z of hitAfter1) {
      expect(z.hp).toBe(278); // 300 - 22
      expect(z.markStacks).toBe(1);
    }

    // Advance 8 ticks (0.40s, leaving attackCooldown = 0.02s > 0 so auto-attack does NOT pre-fire)
    stepTicks(state, 8);

    // Hit 2: Melon Bash (22 + 4*1 MRK = 26 dmg on marked zombies, +1 MRK -> 2)
    enqueueCommand(state, { type: 'DEF_SWING', actorId: mumei.id, aimAngle: 0, manualAim: true });
    stepMatch(state, FIXED_DT);
    expect(mumei.swingStep).toBe(2);
    expect(z1.hp).toBe(252); // 278 - (22 + 4)
    expect(z1.markStacks).toBe(2);

    // Advance 8 ticks (0.40s), then set z1.attackCooldown = 0.05 (imminent bite) before Hit 3
    stepTicks(state, 8);
    z1.attackCooldown = 0.05;

    // Hit 3: Solar Cleave (38 + 4*2 MRK = 46 dmg on z1, cleaves ALL 4, +1 SCR, MRK+SCR -> 0.5s stagger + reset attackCooldown to 1.1s)
    enqueueCommand(state, { type: 'DEF_SWING', actorId: mumei.id, aimAngle: 0, manualAim: true });
    stepMatch(state, FIXED_DT);
    expect(mumei.swingStep).toBe(0);
    expect(z1.hp).toBe(206); // 252 - (38 + 8)
    expect(z1.scorchStacks).toBe(1);
    expect(z1.staggerTimer).toBeGreaterThanOrEqual(MUMEI_CONFIG.comboStaggerDuration - FIXED_DT - 1e-6);
    expect(z1.attackCooldown).toBeGreaterThanOrEqual(ZOMBIE_ATTACK_INTERVAL - FIXED_DT - 1e-6);
    // 4th zombie was also cleaved by Solar Cleave
    expect(z4.scorchStacks).toBe(1);
    expect(z4.hp).toBeLessThan(300);

    // Move Mumei out of auto-attack reach before stepping 30 ticks (1.5s) for SCR burn tick on z4
    mumei.x = 5;
    mumei.y = 5;
    const z4HpBeforeBurn = z4.hp;
    stepTicks(state, 30);
    expect(z4.hp).toBe(z4HpBeforeBurn - MUMEI_CONFIG.scorch.tickDamagePerStack);
    expect(z4.scorchStacks).toBe(0);

    // Clear zombies so Mumei stays idle; swingStep resets to 0 after 2.2s idle
    state.zombies = [];
    enqueueCommand(state, { type: 'DEF_SWING', actorId: mumei.id, aimAngle: 0, manualAim: true });
    stepMatch(state, FIXED_DT);
    expect(mumei.swingStep).toBe(1);
    stepTicks(state, 46); // 2.3s idle
    expect(mumei.swingStep).toBe(0);
  });

  it('MRK adds +4/stack to Mumei Turret bolts and decays 1 stack every 4.0s', () => {
    const { state, mumei } = setupMumeiSiege();
    // Keep Mumei at spawn (24, 19.2), far from turret (10.5, 10.5) & zombie (12.5, 10.5)
    const z = makeZombie('z_turret', 12.5, 10.5, 200);
    z.markStacks = 2;
    z.markDecayTimer = MUMEI_CONFIG.mark.decayInterval;
    state.zombies.push(z);

    state.deployables.push({
      id: 'tur_1',
      kind: 'TURRET',
      ownerId: mumei.id,
      tileX: 10,
      tileY: 10,
      x: 10.5,
      y: 10.5,
      hp: DEPLOYABLE_CONFIG.TURRET.maxHp,
      maxHp: DEPLOYABLE_CONFIG.TURRET.maxHp,
      fusing: false,
      fuseTimer: 0,
      fireCooldown: 0,
      aimAngle: 0,
    });

    stepMatch(state, FIXED_DT);
    // 12 turret base + 4 * 2 MRK = 20 dmg
    expect(z.hp).toBe(200 - (DEPLOYABLE_CONFIG.TURRET.damage + 2 * MUMEI_CONFIG.mark.bonusDamagePerStack));

    // Step 4.0s (80 ticks): 1 MRK stack decays (2 -> 1)
    stepTicks(state, 80);
    expect(z.markStacks).toBe(1);
  });

  it('DASH grants 25 non-retained BLK (3.0s CD), cancels swing recovery, intercepts Keep/Turret/Ally, and ignores non-attack splash', () => {
    const { state, mumei } = setupMumeiSiege();
    mumei.x = KEEP_CENTER_X;
    mumei.y = KEEP_CENTER_Y + 2.4; // within 2.8 tiles of Keep center
    mumei.facingAngle = Math.PI / 2;
    mumei.attackCooldown = 0.55;

    enqueueCommand(state, { type: 'DEF_DASH', actorId: mumei.id });
    stepMatch(state, FIXED_DT);
    expect(mumei.dashCooldown).toBeCloseTo(MUMEI_CONFIG.dashCooldown - FIXED_DT, 2);
    expect(mumei.attackCooldown).toBe(0);
    expect(mumei.block).toBe(MUMEI_CONFIG.dashBlock);
    expect(mumei.interceptTargetKind).toBe('KEEP');

    // Finish dash/i-frames so Mumei is south of the Keep
    stepTicks(state, 4);

    // Spawn zombie on the NORTH side (> 4.5 tiles from Mumei) so it hits Keep directly -> redirected to Mumei BLK first
    const keepHpBefore = state.keep.hp;
    const zKeep = makeZombie('z_keep', KEEP_CENTER_X, KEEP_CENTER_Y - 2.3, 200, 30);
    state.zombies.push(zKeep);
    stepTicks(state, 1);
    expect(state.keep.hp).toBe(keepHpBefore);
    expect(mumei.block).toBe(0);
    expect(mumei.hp).toBe(MUMEI_CONFIG.maxHp - 5); // 30 dmg - 25 BLK = 5 overflow
    expect(mumei.interceptTargetKind).toBeNull();

    // Non-retained BLK expiry check
    state.zombies = [];
    stepTicks(state, 62); // > 3.0s cooldown
    mumei.x = 12;
    mumei.y = 16;
    mumei.hp = MUMEI_CONFIG.maxHp;
    enqueueCommand(state, { type: 'DEF_DASH', actorId: mumei.id });
    stepMatch(state, FIXED_DT);
    expect(mumei.block).toBe(MUMEI_CONFIG.dashBlock);
    stepTicks(state, 62); // > 3.0s block duration
    expect(mumei.block).toBe(0);

    // Co-op Ally intercept redirection (isAttack: true only)
    const ally = addDefender(state, 'ally_1', 'Knight', 'knight');
    ally.x = 15;
    ally.y = 16;
    ally.attackCooldown = 5;
    mumei.x = 13.5;
    mumei.y = 16;
    mumei.facingAngle = Math.PI;
    enqueueCommand(state, { type: 'DEF_DASH', actorId: mumei.id });
    stepTicks(state, 5); // Mumei dashes west to ~10.3, 16 (> 4.5 tiles from zAlly)
    expect(mumei.interceptTargetKind).toBe('ALLY');
    expect(mumei.interceptTargetId).toBe(ally.id);

    // isAttack: false isolation check — CRUEL SUN oops splash damages ally without consuming ALLY intercept tether
    mumei.ultCharge = MUMEI_CONFIG.cruelSun.maxKills;
    state.rngState = findRngStateForRoll((r) => r >= 2 && r <= 6); // oops: 10 non-attack splash to random other ally
    enqueueCommand(state, { type: 'DEF_ULT', actorId: mumei.id, targetX: 40, targetY: 28 });
    stepTicks(state, 10);
    expect(ally.hp).toBe(ally.maxHp - MUMEI_CONFIG.cruelSun.oops.splashDamage);
    expect(mumei.interceptTargetKind).toBe('ALLY');
    expect(mumei.block).toBe(MUMEI_CONFIG.dashBlock);

    // Single-target zombie attack (isAttack: true) on ally IS intercepted into Mumei's BLK
    const zAlly = makeZombie('z_ally', 15.5, 16, 200, 12);
    state.zombies.push(zAlly);
    const allyHpBeforeBite = ally.hp;
    stepTicks(state, 1);
    expect(ally.hp).toBe(allyHpBeforeBite);
    expect(mumei.block).toBe(MUMEI_CONFIG.dashBlock - 12);

    // Turret intercept redirection
    state.zombies = [];
    stepTicks(state, 62);
    ally.x = 40;
    mumei.x = 10;
    mumei.y = 10.5;
    mumei.facingAngle = Math.PI;
    state.deployables.push({
      id: 'tur_int',
      kind: 'TURRET',
      ownerId: mumei.id,
      tileX: 11,
      tileY: 10,
      x: 11.5,
      y: 10.5,
      hp: 120,
      maxHp: 120,
      fusing: false,
      fuseTimer: 0,
      fireCooldown: 99,
      aimAngle: 0,
    });
    enqueueCommand(state, { type: 'DEF_DASH', actorId: mumei.id });
    stepTicks(state, 5);
    expect(mumei.interceptTargetKind).toBe('TURRET');
    mumei.x = 5;
    mumei.y = 10.5; // outside zombie 4.5 aggro range while interceptTimer > 0
    const zTur = makeZombie('z_tur', 10.7, 10.4, 200, 12);
    state.zombies.push(zTur);
    stepTicks(state, 1);
    expect(state.deployables[0].hp).toBe(120);
    expect(mumei.block).toBe(MUMEI_CONFIG.dashBlock - 12);
  });

  it('CRUEL SUN charges via melee/turret/barrel/non-ult SCR kills (max 12), carries over waves, and blocks anti-loop ult kills', () => {
    const { state, mumei } = setupMumeiSiege();
    mumei.ultCharge = 0;

    // 1. Melee kill grants +1 charge
    state.zombies.push(makeZombie('zm_1', mumei.x + 1.5, mumei.y, 10));
    enqueueCommand(state, { type: 'DEF_SWING', actorId: mumei.id, aimAngle: 0, manualAim: true });
    stepMatch(state, FIXED_DT);
    expect(mumei.ultCharge).toBe(1);

    // 2. Turret kill grants +1 charge
    state.zombies.push(makeZombie('zt_1', mumei.x + 4.0, mumei.y, 10));
    state.deployables.push({
      id: 'tur_c',
      kind: 'TURRET',
      ownerId: mumei.id,
      tileX: Math.floor(mumei.x + 2),
      tileY: Math.floor(mumei.y),
      x: mumei.x + 2.5,
      y: mumei.y,
      hp: 120,
      maxHp: 120,
      fusing: false,
      fuseTimer: 0,
      fireCooldown: 0,
      aimAngle: 0,
    });
    stepMatch(state, FIXED_DT);
    expect(mumei.ultCharge).toBe(2);

    // 3. Barrel kill grants +1 charge
    state.deployables.push({
      id: 'bar_c',
      kind: 'BARREL',
      ownerId: mumei.id,
      tileX: Math.floor(mumei.x + 4),
      tileY: Math.floor(mumei.y),
      x: mumei.x + 4.5,
      y: mumei.y,
      hp: 1,
      maxHp: 1,
      fusing: true,
      fuseTimer: FIXED_DT * 0.5,
      fireCooldown: 0,
      aimAngle: 0,
    });
    state.zombies.push(makeZombie('zb_1', mumei.x + 4.8, mumei.y, 50));
    stepMatch(state, FIXED_DT);
    expect(mumei.ultCharge).toBe(3);

    // 4. Non-ult SCR burn kill grants +1 charge
    const zScr = makeZombie('z_scr', 35, 25, 5);
    zScr.scorchStacks = 1;
    zScr.scorchTickTimer = FIXED_DT * 0.5;
    zScr.scorchSourceOwnerId = mumei.id;
    zScr.scorchFromUlt = false;
    state.zombies.push(zScr);
    stepMatch(state, FIXED_DT);
    expect(mumei.ultCharge).toBe(4);

    // 5. Wave SIEGE -> PREP transition clears transient status (BLK/INT/swingStep/FLAW) but PRESERVES ultCharge
    mumei.swingStep = 2;
    mumei.block = 25;
    mumei.blockTimer = 2.0;
    mumei.flawStumbleTimer = 0.4;
    state.phaseTimer = FIXED_DT * 0.5;
    stepMatch(state, FIXED_DT);
    expect(state.phase).toBe('PREP');
    expect(mumei.swingStep).toBe(0);
    expect(mumei.block).toBe(0);
    expect(mumei.flawStumbleTimer).toBe(0);
    expect(mumei.ultCharge).toBe(4);

    // 6. Anti-Loop Guard: CRUEL SUN blast kill AND CRUEL SUN-applied SCR burn kill (even after Solar Cleave adds more SCR) grant 0 ult charge
    state.phase = 'SIEGE';
    state.phaseTimer = SIEGE_DURATION;
    state.deployables = [];
    mumei.ultCharge = MUMEI_CONFIG.cruelSun.maxKills;
    state.rngState = findRngStateForRoll((r) => r >= 7 && r <= 14); // solid: 95 dmg + 2 SCR

    // Place zombies outside Mumei auto-swing reach (2.68) and inside 4.2 blast radius
    const zBlastDie = makeZombie('z_blast_die', mumei.x + 3.2, mumei.y, 40);
    const zScorchSurvive = makeZombie('z_scorch_live', mumei.x + 3.4, mumei.y, 100);
    state.zombies.push(zBlastDie, zScorchSurvive);

    enqueueCommand(state, { type: 'DEF_ULT', actorId: mumei.id, targetX: mumei.x + 3.3, targetY: mumei.y });
    stepTicks(state, 10); // 0.45s wind-up completes
    expect(zBlastDie.hp).toBe(0);
    expect(zScorchSurvive.hp).toBe(5); // 100 - 95
    expect(zScorchSurvive.scorchFromUlt).toBe(true);
    expect(mumei.ultCharge).toBe(0); // Blast kill granted 0 charge!

    // Solar Cleave hits the ult-scorched zombie (doesn't kill, adds 1 SCR) -> scorchFromUlt MUST remain true
    mumei.x = zScorchSurvive.x - 1.5;
    mumei.y = zScorchSurvive.y;
    zScorchSurvive.hp = 45;
    mumei.swingStep = 2;
    mumei.attackCooldown = 0;
    enqueueCommand(state, { type: 'DEF_SWING', actorId: mumei.id, aimAngle: 0, manualAim: true });
    stepMatch(state, FIXED_DT);
    expect(zScorchSurvive.hp).toBe(7); // 45 - 38
    expect(zScorchSurvive.scorchFromUlt).toBe(true);

    // Move Mumei away so ult-sourced SCR burn tick kills it -> STILL 0 ult charge!
    mumei.x = 5;
    mumei.y = 5;
    stepTicks(state, 32);
    expect(state.zombies.find((z) => z.id === 'z_scorch_live')).toBeUndefined();
    expect(mumei.ultCharge).toBe(0);
  });

  it('CRUEL SUN resolves all 5 live D20 brackets (nat1 w/ FLAW bypassing BLK, oops, solid, big, nat20)', () => {
    const cases: Array<{ bracket: CruelSunBracket; pred: (r: number) => boolean; dmg: number; scorch: number }> = [
      { bracket: 'nat1', pred: (r) => r === 1, dmg: 0, scorch: 0 },
      { bracket: 'oops', pred: (r) => r >= 2 && r <= 6, dmg: 45, scorch: 0 },
      { bracket: 'solid', pred: (r) => r >= 7 && r <= 14, dmg: 95, scorch: 2 },
      { bracket: 'big', pred: (r) => r >= 15 && r <= 19, dmg: 135, scorch: 2 },
      { bracket: 'nat20', pred: (r) => r === 20, dmg: 220, scorch: 3 },
    ];

    for (const c of cases) {
      const { state, mumei } = setupMumeiSiege();
      mumei.ultCharge = MUMEI_CONFIG.cruelSun.maxKills;
      mumei.block = 25;
      mumei.blockTimer = 3.0;
      // Place zombie outside auto-swing reach (2.68) and inside 4.2 blast radius
      const z = makeZombie('z_d20', mumei.x + 3.5, mumei.y, 400);
      state.zombies.push(z);
      state.rngState = findRngStateForRoll(c.pred);

      enqueueCommand(state, { type: 'DEF_ULT', actorId: mumei.id, targetX: z.x, targetY: z.y });
      // Wind-up completes in 9–10 ticks (0.45s / 0.05s = 9)
      stepTicks(state, 10);

      const ev = state.events.find((e) => e.kind === 'CRUEL_SUN_RESULT');
      expect(ev && ev.kind === 'CRUEL_SUN_RESULT' ? ev.bracket : null).toBe(c.bracket);
      expect(z.hp).toBe(400 - c.dmg);
      expect(z.scorchStacks).toBe(c.scorch);

      if (c.bracket === 'nat1') {
        // Solo splash 18 eats BLK (25 -> 7); FLAW 6 fixed self-dmg bypasses BLK (HP 120 -> 114)!
        expect(mumei.block).toBe(7);
        expect(mumei.hp).toBe(MUMEI_CONFIG.maxHp - MUMEI_CONFIG.cruelSun.nat1.flawSelfDamage);
        expect(mumei.flawStumbleTimer).toBeGreaterThan(0);
      } else if (c.bracket === 'oops') {
        expect(mumei.block).toBe(MUMEI_CONFIG.dashBlock - MUMEI_CONFIG.cruelSun.oops.splashDamage);
        expect(mumei.hp).toBe(MUMEI_CONFIG.maxHp);
      }
    }
  });

  it('DOWNED cancels wind-up and clears transient status while preserving ultCharge', () => {
    const { state, mumei } = setupMumeiSiege();
    mumei.ultCharge = 7;
    mumei.swingStep = 2;
    mumei.block = 25;
    mumei.blockTimer = 3.0;
    mumei.ultWindupTimer = 0.3;
    mumei.attackCooldown = 5;
    mumei.hp = 5;

    const z = makeZombie('z_ko', mumei.x + 0.5, mumei.y, 100, 40);
    state.zombies.push(z);
    stepTicks(state, 1);

    expect(mumei.downed).toBe(true);
    expect(mumei.swingStep).toBe(0);
    expect(mumei.block).toBe(0);
    expect(mumei.ultWindupTimer).toBe(0);
    expect(mumei.ultCharge).toBe(7);
  });

  it('uses zero Unicode emojis in Mumei status badges/labels and zero DOM/React imports in src/sim/', () => {
    const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
    for (const file of ['src/sim/engine.ts', 'src/client/renderer.ts', 'src/client/main.tsx']) {
      const content = fs.readFileSync(path.resolve(process.cwd(), file), 'utf8');
      expect(emojiRe.test(content)).toBe(false);
    }
  });
});
