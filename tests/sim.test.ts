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
    stepMatch(state, FIXED_DT);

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
});
