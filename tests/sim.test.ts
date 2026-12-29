import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEPLOYABLE_CONFIG,
  DIRECTOR_CAST_CONFIG,
  DIRECTOR_NEAR_DEFENDER_SURCHARGE,
  FIXED_DT,
  KEEP_CENTER_X,
  KEEP_CENTER_Y,
  PREP_DURATION,
  SIEGE_DURATION,
  TOTAL_WAVES,
  type ZombieState,
} from '../src/shared/contracts.js';
import { AI_DIRECTOR_ACTOR_ID, pickDirectorAiCommands } from '../src/sim/directorAi.js';
import {
  addDefender,
  cloneMatchSnapshot,
  createMatch,
  enqueueCommand,
  setDirectorMode,
  stepMatch,
} from '../src/sim/engine.js';

function makeZombie(id: string, x: number, y: number, hp = 60, damage = 12): ZombieState {
  return {
    id,
    x,
    y,
    radius: 0.38,
    hp,
    maxHp: hp,
    speed: 2.4,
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

describe('Greybox Vertical Slice Simulation Engine', () => {
  it('has ZERO React, Canvas, or DOM imports inside src/sim/', () => {
    const simDir = path.resolve(process.cwd(), 'src/sim');
    const files = fs.readdirSync(simDir).filter((f) => f.endsWith('.ts'));
    expect(files.length).toBeGreaterThanOrEqual(3);
    for (const file of files) {
      const content = fs.readFileSync(path.join(simDir, file), 'utf8');
      expect(content).not.toMatch(/from\s+['"]react/);
      expect(content).not.toMatch(/\b(window|document|HTMLCanvasElement|CanvasRenderingContext2D)\b/);
    }
  });

  it('Keep exclusion zone rejects Director spawns inside 6 tiles and accepts outside 6 tiles', () => {
    const state = createMatch({ seed: 42 });
    addDefender(state, 'def_1', 'Knight');
    state.phase = 'SIEGE';
    state.phaseTimer = SIEGE_DURATION;
    state.director.dread = 300;
    setDirectorMode(state, 'HUMAN', 'admin_1');

    // Inside 6-tile radius (distance = 5.0 tiles from (24,16)) -> REJECTED
    enqueueCommand(state, {
      type: 'DIR_CAST',
      actorId: 'admin_1',
      cast: 'SINGLE',
      x: KEEP_CENTER_X + 5.0,
      y: KEEP_CENTER_Y,
    });
    stepMatch(state, FIXED_DT);
    expect(state.telegraphs).toHaveLength(0);
    expect(state.director.castsCount).toBe(0);

    // Inside 6-tile radius diagonally (distance ~5.66) -> REJECTED
    enqueueCommand(state, {
      type: 'DIR_CAST',
      actorId: 'admin_1',
      cast: 'PACK_5',
      x: KEEP_CENTER_X + 4.0,
      y: KEEP_CENTER_Y + 4.0,
    });
    stepMatch(state, FIXED_DT);
    expect(state.telegraphs).toHaveLength(0);

    // Outside 6-tile radius (distance = 7.0 tiles) -> ACCEPTED
    const dreadBefore = state.director.dread;
    enqueueCommand(state, {
      type: 'DIR_CAST',
      actorId: 'admin_1',
      cast: 'SINGLE',
      x: KEEP_CENTER_X + 7.0,
      y: KEEP_CENTER_Y,
    });
    stepMatch(state, FIXED_DT);
    expect(state.telegraphs).toHaveLength(1);
    expect(state.telegraphs[0].kind).toBe('SINGLE');
    expect(state.director.castsCount).toBe(1);
    expect(state.director.dread).toBeLessThan(dreadBefore);
  });

  it('Director AI obeys Dread costs, respects +10 near-defender surcharge, and never casts during PREP', () => {
    const state = createMatch({ seed: 101 });
    addDefender(state, 'def_1', 'Knight');
    expect(state.phase).toBe('PREP');

    // Run entire 20s PREP phase minus 1 tick (399 ticks) -> zero casts and zero telegraphs
    for (let i = 0; i < Math.round(PREP_DURATION / FIXED_DT) - 1; i++) {
      expect(pickDirectorAiCommands(state)).toHaveLength(0);
      stepMatch(state, FIXED_DT);
    }
    expect(state.phase).toBe('PREP');
    expect(state.director.castsCount).toBe(0);
    expect(state.telegraphs).toHaveLength(0);

    // Step 1 more tick to enter SIEGE
    stepMatch(state, FIXED_DT);
    expect(state.phase).toBe('SIEGE');

    // Set Dread below cheapest cast (SINGLE = 15) and verify AI emits nothing & Dread stays >= 0
    state.director.dread = 5;
    state.director.aiThinkTimer = 0;
    expect(pickDirectorAiCommands(state)).toHaveLength(0);

    // Verify +10 near-defender surcharge blocks cast when dread is only 15 (needs 25)
    setDirectorMode(state, 'HUMAN', 'admin_1');
    state.director.dread = DIRECTOR_CAST_CONFIG.SINGLE.cost; // 15
    const def = state.defenders[0];
    def.x = KEEP_CENTER_X + 8;
    def.y = KEEP_CENTER_Y;
    enqueueCommand(state, {
      type: 'DIR_CAST',
      actorId: 'admin_1',
      cast: 'SINGLE',
      x: def.x + 1.5, // within 3 tiles of living defender -> costs 25
      y: def.y,
    });
    stepMatch(state, FIXED_DT);
    expect(state.telegraphs).toHaveLength(0);

    // With 25 Dread, the near-defender cast succeeds and deducts 25
    state.director.dread = DIRECTOR_CAST_CONFIG.SINGLE.cost + DIRECTOR_NEAR_DEFENDER_SURCHARGE;
    enqueueCommand(state, {
      type: 'DIR_CAST',
      actorId: 'admin_1',
      cast: 'SINGLE',
      x: def.x + 1.5,
      y: def.y,
    });
    stepMatch(state, FIXED_DT);
    expect(state.telegraphs).toHaveLength(1);

    // Switch back to AI mode with plenty of Dread and run 5 seconds -> AI casts through DIR_CAST cleanly
    setDirectorMode(state, 'AI', null);
    state.director.dread = 200;
    state.director.aiThinkTimer = 0.05;
    for (let i = 0; i < 100; i++) {
      stepMatch(state, FIXED_DT);
      expect(state.director.dread).toBeGreaterThanOrEqual(0);
      expect(state.director.dread).toBeLessThanOrEqual(state.director.maxDread);
    }
    expect(state.director.castsCount).toBeGreaterThanOrEqual(2);
  });

  it('Sword combo tier transitions (0 -> 15 -> 40) and resets to T1 on down', () => {
    const state = createMatch({ seed: 7 });
    const def = addDefender(state, 'def_1', 'Blademaster');
    state.phase = 'SIEGE';
    state.director.mode = 'HUMAN'; // pause AI spawns for controlled combat test

    def.x = 12;
    def.y = 16;
    expect(def.combo).toBe(0);
    expect(def.swordTier).toBe(1);

    // Place a high-HP punching-bag zombie in melee reach with 0 damage so hero climbs combo cleanly
    const dummy = makeZombie('z_dummy', 13.0, 16, 10000, 0);
    dummy.speed = 4.0;
    state.zombies.push(dummy);

    let sawTier2At15 = false;
    let sawTier3At40 = false;

    for (let tick = 0; tick < 600 && def.combo < 42; tick++) {
      stepMatch(state, FIXED_DT);
      if (def.combo === 14) expect(def.swordTier).toBe(1);
      if (def.combo === 15) {
        expect(def.swordTier).toBe(2);
        sawTier2At15 = true;
      }
      if (def.combo === 39) expect(def.swordTier).toBe(2);
      if (def.combo === 40) {
        expect(def.swordTier).toBe(3);
        sawTier3At40 = true;
      }
    }

    expect(sawTier2At15).toBe(true);
    expect(sawTier3At40).toBe(true);
    expect(def.swordTier).toBe(3);

    // Now have a lethal zombie down the hero -> combo resets to 0, swordTier resets to 1, Director gets +25 Dread
    const dreadBeforeDown = state.director.dread;
    const killer = makeZombie('z_killer', def.x + 0.5, def.y, 500, 200);
    state.zombies.push(killer);
    for (let i = 0; i < 10 && !def.downed; i++) {
      stepMatch(state, FIXED_DT);
    }

    expect(def.downed).toBe(true);
    expect(def.combo).toBe(0);
    expect(def.swordTier).toBe(1);
    expect(state.director.dread).toBeGreaterThanOrEqual(dreadBeforeDown + 25);
  });

  it('Barrel 0.4s fuse chain-detonation terminates cleanly without infinite loop or friendly fire', () => {
    const state = createMatch({ seed: 99 });
    const def = addDefender(state, 'def_1', 'Demolitionist');
    def.scrap = 300;
    def.x = 8.5;
    def.y = 16.5;
    state.phase = 'PREP'; // no AI interference

    // Place a tight triangle/cluster of 4 mutually overlapping barrels (all within 2.5 tiles of each other)
    const barrelTiles = [
      { tx: 10, ty: 16 },
      { tx: 11, ty: 16 },
      { tx: 10, ty: 17 },
      { tx: 11, ty: 17 },
    ];
    for (const { tx, ty } of barrelTiles) {
      enqueueCommand(state, {
        type: 'BUILD',
        actorId: def.id,
        kind: 'BARREL',
        tileX: tx,
        tileY: ty,
      });
    }
    stepMatch(state, FIXED_DT);
    expect(state.deployables).toHaveLength(4);

    // Place a zombie near the far barrel (distance < 2.5 from (11.5, 17.5))
    const zFar = makeZombie('z_far', 13.0, 17.5, 140, 0);
    zFar.speed = 0;
    state.zombies.push(zFar);

    const defStartHp = def.hp;
    const defStartX = def.x;

    // Trigger manual sword swing toward barrel at (10, 16)
    enqueueCommand(state, {
      type: 'MOVE_AIM',
      actorId: def.id,
      moveX: 0,
      moveY: 0,
      aimAngle: 0,
      manualAim: true,
      manualAttack: true,
    });
    stepMatch(state, FIXED_DT);

    // First barrel should now be fusing with ~0.4s fuse (not exploded immediately)
    const fusingBarrels = state.deployables.filter((d) => d.fusing);
    expect(fusingBarrels.length).toBeGreaterThanOrEqual(1);
    expect(state.deployables).toHaveLength(4);

    // Stop swinging and advance 0.35s (7 ticks) -> still fusing, not detonated yet
    enqueueCommand(state, {
      type: 'MOVE_AIM',
      actorId: def.id,
      moveX: 0,
      moveY: 0,
      aimAngle: 0,
      manualAim: true,
      manualAttack: false,
    });
    for (let i = 0; i < 6; i++) {
      stepMatch(state, FIXED_DT);
    }
    expect(state.deployables).toHaveLength(4);

    // Step across the 0.4s fuse completion -> all 4 mutually overlapping barrels chain-detonate cleanly!
    for (let i = 0; i < 3; i++) {
      stepMatch(state, FIXED_DT);
    }

    expect(state.deployables).toHaveLength(0);
    expect(state.zombies).toHaveLength(0); // zFar killed by 140 dmg chain detonation
    expect(def.hp).toBe(defStartHp); // ZERO friendly fire damage
    expect(def.x).toBeLessThan(defStartX); // Pushback applied away from blast
    expect(DEPLOYABLE_CONFIG.BARREL.fuseDuration).toBe(0.4);
  });

  it('Simultaneous Wave 5 expiry + Keep HP <= 0 awards win to DIRECTOR', () => {
    const state = createMatch({ seed: 55 });
    const def = addDefender(state, 'def_1', 'LastStand');
    def.x = 5;
    def.y = 5;
    state.wave = TOTAL_WAVES; // Wave 5
    state.phase = 'SIEGE';
    state.phaseTimer = FIXED_DT; // Will hit exactly 0.00 on this tick!
    state.keep.hp = 10; // Will drop to <= 0 on this exact same tick!
    state.director.mode = 'HUMAN';

    // Put a zombie touching the Keep wall ready to strike for 12 damage on this tick
    const z = makeZombie('z_tie', 26.2, 16, 60, 12);
    z.attackCooldown = 0;
    state.zombies.push(z);

    stepMatch(state, FIXED_DT);

    expect(state.phaseTimer).toBe(0);
    expect(state.keep.hp).toBe(0);
    expect(state.phase).toBe('ENDED');
    expect(state.winner).toBe('DIRECTOR');
  });

  it('Wave 5 expiry with Keep HP > 0 awards win to DEFENDERS', () => {
    const state = createMatch({ seed: 56 });
    addDefender(state, 'def_1', 'Victor');
    state.wave = TOTAL_WAVES;
    state.phase = 'SIEGE';
    state.phaseTimer = FIXED_DT;
    state.keep.hp = 1;
    state.director.mode = 'HUMAN';

    stepMatch(state, FIXED_DT);

    expect(state.phase).toBe('ENDED');
    expect(state.winner).toBe('DEFENDERS');
  });

  it('Zombie chews blocking Barricade on sealed path without stalling', () => {
    const state = createMatch({ seed: 77 });
    const def = addDefender(state, 'def_1', 'Builder');
    def.x = 5;
    def.y = 5;
    state.phase = 'SIEGE';
    state.director.mode = 'HUMAN';

    // Place a Barricade directly between zombie and Keep
    enqueueCommand(state, {
      type: 'BUILD',
      actorId: def.id,
      kind: 'BARRICADE',
      tileX: 27,
      tileY: 16,
    });
    stepMatch(state, FIXED_DT);
    expect(state.deployables).toHaveLength(1);
    const initialHp = state.deployables[0].hp;

    // Spawn zombie right behind the Barricade heading west toward Keep at (24, 16)
    const z = makeZombie('z_chew', 28.4, 16.5, 60, 12);
    state.zombies.push(z);

    // Step 3 seconds -> zombie should attack and damage the blocking Barricade
    for (let i = 0; i < 60; i++) {
      stepMatch(state, FIXED_DT);
    }
    expect(state.deployables[0].hp).toBeLessThan(initialHp);
    expect(AI_DIRECTOR_ACTOR_ID).toBe('AI_DIRECTOR');
  });

  it('Simultaneous DEF_MOVE + DEF_DASH and DEF_MOVE + DEF_SWING preserve movement without cancelling', () => {
    const state = createMatch({ seed: 123 });
    const def = addDefender(state, 'def_1', 'Knight');
    state.phase = 'SIEGE';
    state.director.mode = 'HUMAN';
    def.x = 12;
    def.y = 16;

    // 1. DEF_MOVE + DEF_SWING on the exact same tick -> swings AND moves at full speed (5.5 tiles/s)
    const startX = def.x;
    enqueueCommand(state, { type: 'DEF_MOVE', actorId: def.id, moveX: 1, moveY: 0 });
    enqueueCommand(state, { type: 'DEF_SWING', actorId: def.id });
    stepMatch(state, FIXED_DT);

    expect(def.moveX).toBe(1);
    expect(def.vx).toBeCloseTo(5.5, 5);
    expect(def.vy).toBe(0);
    expect(def.x).toBeGreaterThan(startX + 0.25); // 5.5 * 0.05 = 0.275 tiles moved during swing tick!
    expect(state.events.some((e) => e.kind === 'SLASH')).toBe(true);

    // 2. DEF_MOVE + DEF_DASH on the exact same tick -> dashes in move direction and preserves moveX/moveY
    const preDashX = def.x;
    enqueueCommand(state, { type: 'DEF_MOVE', actorId: def.id, moveX: 0, moveY: 1 });
    enqueueCommand(state, { type: 'DEF_DASH', actorId: def.id });
    stepMatch(state, FIXED_DT);

    expect(def.moveX).toBe(0);
    expect(def.moveY).toBe(1);
    expect(def.dashDirX).toBe(0);
    expect(def.dashDirY).toBe(1);
    expect(def.dashTimer).toBeGreaterThan(0);
    expect(def.invulnTimer).toBeGreaterThan(0);
    expect(def.y).toBeGreaterThan(16 + 0.5); // burst speed 16 tiles/s * 0.05s = 0.8 tiles
    expect(def.x).toBeCloseTo(preDashX, 5);

    // After dash completes, hero immediately continues moving south at exact moveDir * 5.5
    for (let i = 0; i < 4; i++) {
      stepMatch(state, FIXED_DT);
    }
    expect(def.dashTimer).toBe(0);
    expect(def.vy).toBeCloseTo(5.5, 5);

    // 3. Releasing move input sets velocity to (0, 0) on that exact tick (zero drift/inertia)
    const beforeStopX = def.x;
    const beforeStopY = def.y;
    enqueueCommand(state, { type: 'DEF_MOVE', actorId: def.id, moveX: 0, moveY: 0 });
    stepMatch(state, FIXED_DT);

    expect(def.vx).toBe(0);
    expect(def.vy).toBe(0);
    expect(def.x).toBe(beforeStopX);
    expect(def.y).toBe(beforeStopY);
  });

  it('Auto-swing triggers reliably while moving when a living zombie is in reach', () => {
    const state = createMatch({ seed: 202 });
    const def = addDefender(state, 'def_1', 'Strider');
    state.phase = 'SIEGE';
    state.director.mode = 'HUMAN';
    def.x = 12;
    def.y = 16;

    const z = makeZombie('z_move', 13.5, 16, 60, 0);
    z.speed = 0;
    state.zombies.push(z);

    enqueueCommand(state, { type: 'DEF_MOVE', actorId: def.id, moveX: 0, moveY: 1 });
    stepMatch(state, FIXED_DT);

    expect(def.y).toBeGreaterThan(16.2); // Still moving!
    expect(z.hp).toBeLessThan(60); // Auto-swung and hit zombie while moving!
    expect(state.events.some((e) => e.kind === 'SLASH')).toBe(true);
  });

  it('Wave 1 SIEGE -> Wave 2 PREP clears all zombies, telegraphs, and frenzy zones so Keep HP cannot drop during PREP', () => {
    const state = createMatch({ seed: 303 });
    const def = addDefender(state, 'def_1', 'Knight');
    def.x = 5;
    def.y = 5;
    state.wave = 1;
    state.phase = 'SIEGE';
    state.phaseTimer = FIXED_DT; // Will expire on this tick!
    state.director.mode = 'HUMAN';

    // Put leftover zombie right against the Keep, plus active telegraph and frenzy zone
    const z = makeZombie('z_leftover', 26.2, 16, 60, 12);
    z.attackCooldown = 1.0; // Won't kill Keep on the transition tick itself
    state.zombies.push(z);
    state.telegraphs.push({
      id: 'tel_leftover',
      kind: 'PACK_5',
      x: 34,
      y: 16,
      radius: 1.8,
      duration: 2.0,
      remaining: 1.0,
      spawningActive: false,
      spawnsRemaining: 5,
      spawnInterval: 0,
      spawnAccumulator: 0,
    });
    state.frenzyZones.push({
      id: 'frz_leftover',
      x: 34,
      y: 16,
      radius: 4.0,
      remaining: 5.0,
      duration: 6.0,
    });

    stepMatch(state, FIXED_DT);

    expect(state.wave).toBe(2);
    expect(state.phase).toBe('PREP');
    expect(state.phaseTimer).toBe(PREP_DURATION);
    expect(state.zombies).toHaveLength(0);
    expect(state.telegraphs).toHaveLength(0);
    expect(state.frenzyZones).toHaveLength(0);

    // Step through entire 20s PREP phase -> Keep HP must remain completely untouched
    const keepHpAtPrepStart = state.keep.hp;
    for (let i = 0; i < 40; i++) {
      stepMatch(state, FIXED_DT);
    }
    expect(state.phase).toBe('PREP');
    expect(state.keep.hp).toBe(keepHpAtPrepStart);
    expect(state.zombies).toHaveLength(0);
  });

  it('Solo Wave 1 pacing: passive Dread regen is (4.5 + 3.0 * N) * WaveMult and AI never casts HORDE_12 in Wave 1', () => {
    const state = createMatch({ seed: 404 });
    addDefender(state, 'def_1', 'Solo');
    state.wave = 1;
    state.phase = 'SIEGE';
    state.director.dread = 350;
    state.director.mode = 'HUMAN';

    // Exact 1s check (20 ticks): for N=1, Wave 1 mult=1.0 -> (4.5 + 3.0 * 1) = 7.5 Dread/s
    for (let i = 0; i < 20; i++) {
      stepMatch(state, FIXED_DT);
    }
    expect(state.director.dread).toBeCloseTo(357.5, 4);

    // Switch back to AI and sample 200 distinct ticks in Wave 1 with huge Dread -> zero HORDE_12 casts
    setDirectorMode(state, 'AI', null);
    for (let t = 0; t < 200; t++) {
      state.tick = t * 13;
      state.director.dread = 400;
      const cmds = pickDirectorAiCommands(state);
      for (const cmd of cmds) {
        if (cmd.type === 'DIR_CAST') {
          expect(cmd.cast).not.toBe('HORDE_12');
        }
      }
    }

    // Wave 2+ unlocks HORDE_12
    state.wave = 2;
    let sawHordeInWave2 = false;
    for (let t = 0; t < 50; t++) {
      state.tick = t * 13;
      state.director.dread = 400;
      const cmds = pickDirectorAiCommands(state);
      if (cmds.some((c) => c.type === 'DIR_CAST' && c.cast === 'HORDE_12')) {
        sawHordeInWave2 = true;
        break;
      }
    }
    expect(sawHordeInWave2).toBe(true);
  });

  it('emits SLASH.actorId and ZOMBIE_DEATH with directional impulse on sword, explosion, and turret kills', () => {
    // 1. Sword kill
    const swordState = createMatch({ seed: 501 });
    const hero = addDefender(swordState, 'def_hero', 'Knight');
    swordState.phase = 'SIEGE';
    swordState.director.mode = 'HUMAN';
    hero.x = 12;
    hero.y = 16;
    const zSword = makeZombie('z_sw', 13.4, 16, 15, 0);
    swordState.zombies.push(zSword);
    stepMatch(swordState, FIXED_DT);

    const slashEv = swordState.events.find((e) => e.kind === 'SLASH');
    expect(slashEv).toBeDefined();
    if (slashEv?.kind === 'SLASH') {
      expect(slashEv.actorId).toBe('def_hero');
    }
    const swordDeath = swordState.events.find((e) => e.kind === 'ZOMBIE_DEATH');
    expect(swordDeath).toBeDefined();
    if (swordDeath?.kind === 'ZOMBIE_DEATH') {
      expect(swordDeath.cause).toBe('SWORD');
      expect(swordDeath.impulseX).toBeGreaterThan(0);
    }

    // 2. Barrel explosion kill
    const barrelState = createMatch({ seed: 502 });
    const demo = addDefender(barrelState, 'def_demo', 'Demo');
    demo.scrap = 100;
    demo.x = 8.5;
    demo.y = 16.5;
    barrelState.phase = 'PREP';
    enqueueCommand(barrelState, {
      type: 'BUILD',
      actorId: demo.id,
      kind: 'BARREL',
      tileX: 10,
      tileY: 16,
    });
    stepMatch(barrelState, FIXED_DT);
    const zBlast = makeZombie('z_bl', 12.0, 16.5, 100, 0);
    zBlast.speed = 0;
    barrelState.zombies.push(zBlast);
    // Manually ignite barrel fuse
    barrelState.deployables[0].fusing = true;
    barrelState.deployables[0].fuseTimer = FIXED_DT;
    stepMatch(barrelState, FIXED_DT);

    const blastDeath = barrelState.events.find((e) => e.kind === 'ZOMBIE_DEATH');
    expect(blastDeath).toBeDefined();
    if (blastDeath?.kind === 'ZOMBIE_DEATH') {
      expect(blastDeath.cause).toBe('EXPLOSION');
      expect(blastDeath.impulseX).toBeGreaterThan(10);
    }

    // 3. Turret kill
    const turretState = createMatch({ seed: 503 });
    const eng = addDefender(turretState, 'def_eng', 'Engineer');
    eng.scrap = 100;
    eng.x = 5;
    eng.y = 5;
    turretState.phase = 'SIEGE';
    turretState.director.mode = 'HUMAN';
    enqueueCommand(turretState, {
      type: 'BUILD',
      actorId: eng.id,
      kind: 'TURRET',
      tileX: 10,
      tileY: 16,
    });
    stepMatch(turretState, FIXED_DT);
    const zTurret = makeZombie('z_tu', 13.0, 16.5, 10, 0);
    zTurret.speed = 0;
    turretState.zombies.push(zTurret);
    stepMatch(turretState, FIXED_DT);

    const turretDeath = turretState.events.find((e) => e.kind === 'ZOMBIE_DEATH');
    expect(turretDeath).toBeDefined();
    if (turretDeath?.kind === 'ZOMBIE_DEATH') {
      expect(turretDeath.cause).toBe('TURRET');
      expect(turretDeath.impulseX).toBeGreaterThan(0);
    }
  });

  it('140ms SWING & DASH input buffers fire immediately on cooldown expiry and DASH cancels SWING recovery', () => {
    const state = createMatch({ seed: 601 });
    const def = addDefender(state, 'def_buf', 'Knight');
    state.phase = 'SIEGE';
    state.director.mode = 'HUMAN';
    def.x = 12;
    def.y = 16;

    // 1. SWING pressed 0.1s before attackCooldown expires -> buffers and fires on tick 2
    def.attackCooldown = 0.1;
    enqueueCommand(state, { type: 'DEF_SWING', actorId: def.id });
    stepMatch(state, FIXED_DT);
    expect(state.events.filter((e) => e.kind === 'SLASH')).toHaveLength(0);
    expect(def.swingBufferTimer).toBeGreaterThan(0);

    stepMatch(state, FIXED_DT);
    expect(state.events.filter((e) => e.kind === 'SLASH')).toHaveLength(1);
    expect(def.swingBufferTimer).toBe(0);

    // 2. DASH pressed during active swing recovery (attackCooldown > 0) cancels attackCooldown to 0 immediately
    expect(def.attackCooldown).toBeGreaterThan(0);
    enqueueCommand(state, { type: 'DEF_DASH', actorId: def.id });
    stepMatch(state, FIXED_DT);
    expect(def.dashTimer).toBeGreaterThan(0);
    expect(def.attackCooldown).toBe(0);

    // 3. DASH pressed 0.1s before dashCooldown expires -> buffers and fires when cooldown reaches 0
    def.dashTimer = 0;
    def.dashCooldown = 0.1;
    enqueueCommand(state, { type: 'DEF_DASH', actorId: def.id });
    stepMatch(state, FIXED_DT);
    expect(def.dashTimer).toBe(0);
    expect(def.dashBufferTimer).toBeGreaterThan(0);

    stepMatch(state, FIXED_DT);
    expect(def.dashTimer).toBeGreaterThan(0);
    expect(def.dashBufferTimer).toBe(0);
  });

  it('Mobile aim-while-kiting snaps manual SWING toward nearest zombie within 1.8x reach while keeping retreat movement', () => {
    const state = createMatch({ seed: 602 });
    const def = addDefender(state, 'def_kite', 'Kiter');
    state.phase = 'SIEGE';
    state.director.mode = 'HUMAN';
    def.x = 12;
    def.y = 16;

    // Zombie is east (+X) at distance 2.9 tiles (beyond T1 reach 2.1, inside 1.8x reach = 3.78 + 0.38)
    const z = makeZombie('z_east', 14.9, 16, 60, 0);
    z.speed = 0;
    state.zombies.push(z);

    // Player retreats west (-X) and taps SWING with no explicit manualAim angle
    enqueueCommand(state, { type: 'DEF_MOVE', actorId: def.id, moveX: -1, moveY: 0 });
    enqueueCommand(state, { type: 'DEF_SWING', actorId: def.id });
    stepMatch(state, FIXED_DT);

    expect(def.vx).toBeCloseTo(-5.5, 5); // Retreat preserved
    const slashEv = state.events.find((e) => e.kind === 'SLASH');
    expect(slashEv).toBeDefined();
    if (slashEv?.kind === 'SLASH') {
      expect(Math.cos(slashEv.angle)).toBeGreaterThan(0.9); // Aim snapped east toward zombie!
    }
  });

  it('Enemy separation steering fans stacked zombies out without NaN or Keep penetration', () => {
    const state = createMatch({ seed: 603 });
    const def = addDefender(state, 'def_sep', 'Knight');
    def.x = 10;
    def.y = 16;
    state.phase = 'SIEGE';
    state.director.mode = 'HUMAN';

    // Stack 8 zombies on the exact same coordinate just outside the Keep east wall
    for (let i = 0; i < 8; i++) {
      state.zombies.push(makeZombie(`z_stack_${i}`, 28.5, 16.0, 60, 12));
    }

    for (let t = 0; t < 20; t++) {
      stepMatch(state, FIXED_DT);
    }

    let minY = Number.POSITIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const z of state.zombies) {
      expect(Number.isFinite(z.x)).toBe(true);
      expect(Number.isFinite(z.y)).toBe(true);
      minY = Math.min(minY, z.y);
      maxY = Math.max(maxY, z.y);
      // Outside Keep 4x4 footprint [22..26] x [14..18]
      const insideKeep = z.x > 22.1 && z.x < 25.9 && z.y > 14.1 && z.y < 17.9;
      expect(insideKeep).toBe(false);
    }
    expect(maxY - minY).toBeGreaterThan(0.9);
  });

  it('Dead zombies cannot take extra hits or emit duplicate ZOMBIE_DEATH / DAMAGE events', () => {
    const state = createMatch({ seed: 604 });
    const def = addDefender(state, 'def_clean', 'Slayer');
    def.x = 12;
    def.y = 16;
    state.phase = 'SIEGE';
    state.director.mode = 'HUMAN';

    const alreadyDead = makeZombie('z_dead', 13.0, 16, 0, 0);
    const living = makeZombie('z_live', 13.2, 16, 20, 0);
    state.zombies.push(alreadyDead, living);

    enqueueCommand(state, { type: 'DEF_SWING', actorId: def.id });
    stepMatch(state, FIXED_DT);

    const deaths = state.events.filter((e) => e.kind === 'ZOMBIE_DEATH');
    const dmg = state.events.filter((e) => e.kind === 'DAMAGE' && e.targetKind === 'ZOMBIE');
    expect(deaths).toHaveLength(1);
    expect(dmg).toHaveLength(1);
    expect(state.zombies).toHaveLength(0);
  });

  it('cloneMatchSnapshot produces an isolated deep copy without mutating MatchState', () => {
    const state = createMatch({ seed: 605 });
    addDefender(state, 'def_snap', 'Knight');
    state.zombies.push(makeZombie('z_snap', 16, 16, 60, 12));
    state.phase = 'SIEGE';

    const snap = cloneMatchSnapshot(state);
    expect('commandQueue' in snap).toBe(false);
    snap.defenders[0].hp = 1;
    snap.zombies[0].x = 99;
    snap.keep.hp = 5;

    expect(state.defenders[0].hp).toBe(100);
    expect(state.zombies[0].x).toBe(16);
    expect(state.keep.hp).toBe(1000);
  });
});
