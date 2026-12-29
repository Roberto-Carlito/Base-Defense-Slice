// Pure TypeScript 2D sword spring & swing whip physics.
// ZERO React, Canvas, or DOM imports so Vitest can test it in Node.

import type { DefenderState, SwordTier } from '../shared/contracts.js';

export interface SwordTrailPoint {
  x: number;
  y: number;
  alpha: number;
}

export interface SwordPose {
  angle: number;
  recoil: number; // world-space radial pull-back offset in tiles
  bobY: number; // vertical breathing / stride bob in tiles
  activeSwing: boolean;
  swingProgress: number; // 0..1 when swinging
  tier: SwordTier;
  reach: number;
  trail: SwordTrailPoint[];
}

interface SwordRigState {
  currentAngle: number;
  angularVelocity: number;
  swingSide: 1 | -1; // alternates forehand/backhand sweeps
  swingTimer: number;
  swingDuration: number;
  swingStartAngle: number;
  swingEndAngle: number;
  recoil: number;
  recoilVel: number;
  bobPhase: number;
  tier: SwordTier;
  reach: number;
  trail: SwordTrailPoint[];
}

const MAX_TRAIL_POINTS = 6;

function normalizeAngle(angle: number): number {
  let a = angle;
  while (a > Math.PI) a -= Math.PI * 2;
  while (a < -Math.PI) a += Math.PI * 2;
  return a;
}

/**
 * Whip-like sword swing easing:
 * Fast snap through the middle of the arc, slight overshoot at apex, quick settle.
 */
function whipEase(t: number): number {
  const clamped = t < 0 ? 0 : t > 1 ? 1 : t;
  // Back-out curve tuned for crisp melee snap + tiny overshoot
  const c1 = 1.45;
  const c3 = c1 + 1;
  const inv = clamped - 1;
  return 1 + c3 * inv * inv * inv + c1 * inv * inv;
}

function getSwingDuration(tier: SwordTier): number {
  if (tier === 3) return 0.24;
  if (tier === 2) return 0.19;
  return 0.16;
}

function getSpringParams(tier: SwordTier): { stiffness: number; damping: number } {
  if (tier === 3) return { stiffness: 120, damping: 14 }; // heavier greatsword inertia
  if (tier === 2) return { stiffness: 175, damping: 17 }; // balanced broadsword
  return { stiffness: 230, damping: 20 }; // snappy short sword
}

export class SwordPhysicsSystem {
  private rigs = new Map<string, SwordRigState>();

  private getOrCreate(actorId: string, initialAngle: number, tier: SwordTier): SwordRigState {
    let rig = this.rigs.get(actorId);
    if (!rig) {
      rig = {
        currentAngle: initialAngle,
        angularVelocity: 0,
        swingSide: 1,
        swingTimer: 0,
        swingDuration: getSwingDuration(tier),
        swingStartAngle: initialAngle,
        swingEndAngle: initialAngle,
        recoil: 0,
        recoilVel: 0,
        bobPhase: 0,
        tier,
        reach: tier === 3 ? 2.45 : tier === 2 ? 2.0 : 1.55,
        trail: [],
      };
      this.rigs.set(actorId, rig);
    }
    return rig;
  }

  public triggerSwing(
    actorId: string,
    centerAngle: number,
    coneDeg: number,
    tier: SwordTier,
    reach: number,
  ): void {
    const rig = this.getOrCreate(actorId, centerAngle, tier);
    rig.swingSide = rig.swingSide === 1 ? -1 : 1;
    const halfCone = ((coneDeg * Math.PI) / 180) * 0.5;
    // Slightly widen arc visually past half-cone for dramatic Guardian Tales sweep
    const visualHalf = Math.min(Math.PI * 0.85, halfCone * 1.05);

    rig.swingStartAngle = centerAngle - rig.swingSide * visualHalf;
    rig.swingEndAngle = centerAngle + rig.swingSide * visualHalf;
    rig.swingDuration = getSwingDuration(tier);
    rig.swingTimer = rig.swingDuration;
    rig.currentAngle = rig.swingStartAngle;
    rig.angularVelocity = 0;
    rig.tier = tier;
    rig.reach = reach;

    // Tactile hilt recoil kick (stronger on heavier swords)
    rig.recoil = tier === 3 ? 0.22 : tier === 2 ? 0.14 : 0.09;
    rig.recoilVel = -0.6;
    rig.trail = [];
  }

  public cancelSwing(actorId: string): void {
    const rig = this.rigs.get(actorId);
    if (!rig) return;
    rig.swingTimer = 0;
    rig.recoil = 0;
    rig.recoilVel = 0;
    rig.angularVelocity = 0;
    rig.trail.length = 0;
  }

  public step(defenders: DefenderState[], dt: number): void {
    const stepDt = Number.isFinite(dt) ? (dt > 0.05 ? 0.05 : dt < 0 ? 0 : dt) : 0;

    for (const def of defenders) {
      const rig = this.getOrCreate(def.id, def.facingAngle, def.swordTier);
      rig.tier = def.swordTier;

      // Dash cancels swing recovery visually as well so sword snaps into dash posture
      if (def.dashTimer > 0 && rig.swingTimer > 0) {
        rig.swingTimer = 0;
        rig.recoil = 0;
        rig.recoilVel = 0;
        rig.trail.length = 0;
      }

      const speed = Math.hypot(def.vx, def.vy);
      rig.bobPhase += stepDt * (speed > 0.4 ? 12.5 : 4.2);

      // Spring-damper recoil settle back to 0
      const recoilForce = -180 * rig.recoil - 18 * rig.recoilVel;
      rig.recoilVel += recoilForce * stepDt;
      rig.recoil += rig.recoilVel * stepDt;
      if (Math.abs(rig.recoil) < 0.002 && Math.abs(rig.recoilVel) < 0.01) {
        rig.recoil = 0;
        rig.recoilVel = 0;
      }

      if (rig.swingTimer > 0) {
        rig.swingTimer = Math.max(0, rig.swingTimer - stepDt);
        const progress = 1 - rig.swingTimer / Math.max(0.001, rig.swingDuration);
        const eased = whipEase(progress);
        const prevAngle = rig.currentAngle;
        rig.currentAngle = rig.swingStartAngle + (rig.swingEndAngle - rig.swingStartAngle) * eased;
        rig.angularVelocity = stepDt > 1e-5 ? (rig.currentAngle - prevAngle) / stepDt : 0;

        // Sample blade tip position reusing trail slot objects to minimize GC churn
        const tipDist = rig.tier === 3 ? 2.15 : rig.tier === 2 ? 1.75 : 1.35;
        const tipX = def.x + Math.cos(rig.currentAngle) * (tipDist - rig.recoil);
        const tipY = def.y - 0.42 + Math.sin(rig.currentAngle) * (tipDist - rig.recoil);

        if (rig.trail.length < MAX_TRAIL_POINTS) {
          rig.trail.unshift({ x: tipX, y: tipY, alpha: 1.0 });
        } else {
          const recycled = rig.trail.pop()!;
          recycled.x = tipX;
          recycled.y = tipY;
          recycled.alpha = 1.0;
          rig.trail.unshift(recycled);
        }
      } else {
        // Spring-damper follow toward rest angle offset by swingSide + subtle movement tilt
        const restOffset = rig.swingSide * 0.48;
        const moveTilt = speed > 0.4 ? Math.sin(rig.bobPhase) * 0.14 : Math.sin(rig.bobPhase) * 0.05;
        const targetAngle = def.facingAngle + restOffset + moveTilt;
        const delta = normalizeAngle(targetAngle - rig.currentAngle);
        const { stiffness, damping } = getSpringParams(rig.tier);
        const accel = stiffness * delta - damping * rig.angularVelocity;
        rig.angularVelocity += accel * stepDt;
        rig.currentAngle = normalizeAngle(rig.currentAngle + rig.angularVelocity * stepDt);

        // Fade out remaining trail points swiftly once swing ends
        for (let i = rig.trail.length - 1; i >= 0; i--) {
          rig.trail[i].alpha -= stepDt * 9.5;
          if (rig.trail[i].alpha <= 0) {
            rig.trail.splice(i, 1);
          }
        }
      }

      // Decay alpha along trail while active
      if (rig.swingTimer > 0) {
        for (let i = 0; i < rig.trail.length; i++) {
          rig.trail[i].alpha = 1 - i / MAX_TRAIL_POINTS;
        }
      }
    }
  }

  public getSwordPose(actorId: string): SwordPose | null {
    const rig = this.rigs.get(actorId);
    if (!rig) return null;
    const activeSwing = rig.swingTimer > 0;
    const swingProgress = activeSwing ? 1 - rig.swingTimer / Math.max(0.001, rig.swingDuration) : 0;
    return {
      angle: rig.currentAngle,
      recoil: rig.recoil,
      bobY: Math.sin(rig.bobPhase) * 0.045,
      activeSwing,
      swingProgress,
      tier: rig.tier,
      reach: rig.reach,
      trail: rig.trail,
    };
  }

  public prune(activeIds: Set<string>): void {
    for (const id of this.rigs.keys()) {
      if (!activeIds.has(id)) {
        this.rigs.delete(id);
      }
    }
  }

  public clear(): void {
    this.rigs.clear();
  }
}
