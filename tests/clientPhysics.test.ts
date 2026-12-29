import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { DefenderState } from '../src/shared/contracts.js';
import { RagdollSystem } from '../src/client/ragdoll.js';
import { SwordPhysicsSystem } from '../src/client/swordPhysics.js';

function makeDefender(id = 'def_1', tier: 1 | 2 | 3 = 1): DefenderState {
  return {
    id,
    name: 'Knight',
    heroId: 'knight',
    x: 12,
    y: 16,
    radius: 0.4,
    hp: 100,
    maxHp: 100,
    scrap: 60,
    combo: tier === 3 ? 40 : tier === 2 ? 15 : 0,
    swordTier: tier,
    facingAngle: 0,
    swingStep: 0,
    swingStepResetTimer: 0,
    block: 0,
    blockTimer: 0,
    interceptTargetKind: null,
    interceptTargetId: null,
    interceptTimer: 0,
    ultCharge: 0,
    ultMaxCharge: 0,
    ultWindupTimer: 0,
    ultTargetX: 12,
    ultTargetY: 16,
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
}

describe('Client 2D Sword & Ragdoll Physics (Headless)', () => {
  it('swordPhysics.ts and ragdoll.ts have ZERO React, Canvas, or DOM imports', () => {
    for (const file of ['swordPhysics.ts', 'ragdoll.ts']) {
      const content = fs.readFileSync(path.resolve(process.cwd(), 'src/client', file), 'utf8');
      expect(content).not.toMatch(/from\s+['"]react/);
      expect(content).not.toMatch(/\b(window|document|HTMLCanvasElement|CanvasRenderingContext2D)\b/);
    }
  });

  it('SwordPhysicsSystem alternates swing direction, builds trail, and settles back via spring damper', () => {
    const physics = new SwordPhysicsSystem();
    const def = makeDefender('def_1', 3);

    // First swing starts on one side of centerAngle
    physics.triggerSwing(def.id, 0, 220, 3, 3.1);
    const start1 = physics.getSwordPose(def.id)!;
    expect(start1.activeSwing).toBe(true);
    expect(start1.recoil).toBeGreaterThan(0);

    // Step midway through swing -> populates tip trail & sweeps angle across center
    for (let i = 0; i < 6; i++) {
      physics.step([def], 1 / 60);
    }
    const mid1 = physics.getSwordPose(def.id)!;
    expect(mid1.trail.length).toBeGreaterThanOrEqual(4);
    expect(mid1.angle).not.toBe(start1.angle);

    // Second swing alternates to the opposite side (forehand <-> backhand)
    physics.triggerSwing(def.id, 0, 220, 3, 3.1);
    const start2 = physics.getSwordPose(def.id)!;
    expect(Math.sign(start2.angle)).toBe(-Math.sign(start1.angle));

    // Step 1 second so swing completes, trail clears, and recoil settles back to 0
    for (let i = 0; i < 60; i++) {
      physics.step([def], 1 / 60);
    }
    const settled = physics.getSwordPose(def.id)!;
    expect(settled.activeSwing).toBe(false);
    expect(Math.abs(settled.recoil)).toBeLessThan(0.05);
    expect(settled.trail).toHaveLength(0);
  });

  it('RagdollSystem applies directional impulse, bounces above ground, preserves bone constraints, caps at 32, and expires', () => {
    const system = new RagdollSystem();

    const rag = system.spawnFromDeathEvent({
      id: 1,
      kind: 'ZOMBIE_DEATH',
      x: 15,
      y: 16,
      impulseX: 10.5,
      impulseY: 0,
      frenzied: false,
      cause: 'SWORD',
      ttl: 0.25,
    });
    expect(system.getRagdolls()).toHaveLength(1);
    expect(system.getParticles()).toHaveLength(5);

    const startPelvisX = rag.nodes[2].x;
    for (let i = 0; i < 90; i++) {
      system.step(1 / 60);
      for (const n of rag.nodes) {
        expect(n.z).toBeGreaterThanOrEqual(0);
        expect(Number.isFinite(n.x)).toBe(true);
        expect(Number.isFinite(n.y)).toBe(true);
      }
    }

    // Traveled forward along +X impulse
    expect(rag.nodes[2].x).toBeGreaterThan(startPelvisX + 0.5);

    // Distance constraints kept bones stable (no explosion / stretching)
    for (const bone of rag.bones) {
      const a = rag.nodes[bone.a];
      const b = rag.nodes[bone.b];
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      expect(len).toBeGreaterThan(bone.restLen * 0.4);
      expect(len).toBeLessThan(bone.restLen * 2.0);
    }

    // Lifetime fade and expiry after 4.5s
    for (let i = 0; i < 150; i++) {
      system.step(1 / 60);
    }
    expect(rag.alpha).toBeLessThan(1);
    for (let i = 0; i < 80; i++) {
      system.step(1 / 60);
    }
    expect(system.getRagdolls()).toHaveLength(0);

    // Cap max simultaneous ragdolls at 32
    for (let i = 0; i < 65; i++) {
      system.spawnFromDeathEvent({
        id: 100 + i,
        kind: 'ZOMBIE_DEATH',
        x: 10 + (i % 5),
        y: 10,
        impulseX: 6,
        impulseY: 2,
        frenzied: i % 2 === 0,
        cause: 'EXPLOSION',
        ttl: 0.25,
      });
    }
    expect(system.getRagdolls()).toHaveLength(32);
  });

  it('SwordPhysicsSystem cancels active swing on cancelSwing() or dash, and RagdollSystem stays finite under NaN/huge inputs', () => {
    const physics = new SwordPhysicsSystem();
    const def = makeDefender('def_dash', 2);
    physics.triggerSwing(def.id, 0, 150, 2, 2.6);
    expect(physics.getSwordPose(def.id)?.activeSwing).toBe(true);

    physics.cancelSwing(def.id);
    expect(physics.getSwordPose(def.id)?.activeSwing).toBe(false);
    expect(physics.getSwordPose(def.id)?.trail).toHaveLength(0);

    // Active swing also cancels immediately inside step() when def.dashTimer > 0
    physics.triggerSwing(def.id, 0, 150, 2, 2.6);
    physics.step([def], 1 / 60);
    expect(physics.getSwordPose(def.id)?.activeSwing).toBe(true);
    def.dashTimer = 0.15;
    physics.step([def], 1 / 60);
    expect(physics.getSwordPose(def.id)?.activeSwing).toBe(false);
    expect(physics.getSwordPose(def.id)?.trail).toHaveLength(0);

    // NaN / extreme impulse and dt resilience in RagdollSystem
    const system = new RagdollSystem();
    const rag = system.spawnFromDeathEvent({
      id: 999,
      kind: 'ZOMBIE_DEATH',
      x: 12,
      y: 12,
      impulseX: Number.NaN,
      impulseY: 99999,
      frenzied: true,
      cause: 'EXPLOSION',
      ttl: 0.25,
    });
    system.step(Number.NaN);
    system.step(5.0);
    for (const n of rag.nodes) {
      expect(Number.isFinite(n.x)).toBe(true);
      expect(Number.isFinite(n.y)).toBe(true);
      expect(Number.isFinite(n.z)).toBe(true);
    }
  });
});
