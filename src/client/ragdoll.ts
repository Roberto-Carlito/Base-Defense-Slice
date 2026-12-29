// Pure TypeScript 2D articulated zombie death ragdoll physics (Verlet + 2.5D vertical bounce).
// ZERO React, Canvas, or DOM imports so Vitest can test it in Node.

import {
  ARENA_HEIGHT,
  ARENA_WIDTH,
  KEEP_MAX_X,
  KEEP_MAX_Y,
  KEEP_MIN_X,
  KEEP_MIN_Y,
  type SimEvent,
} from '../shared/contracts.js';

export type ZombieDeathEvent = Extract<SimEvent, { kind: 'ZOMBIE_DEATH' }>;

export interface RagdollNode {
  x: number;
  y: number;
  prevX: number;
  prevY: number;
  z: number; // height off ground in tiles (>= 0)
  vz: number;
}

export interface RagdollBone {
  a: number;
  b: number;
  restLen: number;
}

export interface ZombieRagdoll {
  id: number;
  frenzied: boolean;
  age: number;
  maxAge: number;
  alpha: number;
  // Indices: 0=head, 1=neck, 2=pelvis, 3=leftHand, 4=rightHand, 5=feet
  nodes: [RagdollNode, RagdollNode, RagdollNode, RagdollNode, RagdollNode, RagdollNode];
  bones: RagdollBone[];
}

export interface ImpactParticle {
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  color: string;
  size: number;
  age: number;
  maxAge: number;
}

const MAX_RAGDOLLS = 32;
const MAX_PARTICLES = 120;
const RAGDOLL_FADE_START = 3.2;
const RAGDOLL_LIFETIME = 4.5;
const GRAVITY = 28.0;
const BOUNCE_RESTITUTION = 0.38;
const GROUND_FRICTION = 0.86;
const AIR_DRAG = 0.99;
const CONSTRAINT_ITERATIONS = 3;

const DEFAULT_BONES: RagdollBone[] = [
  { a: 0, b: 1, restLen: 0.28 }, // head - neck
  { a: 1, b: 2, restLen: 0.3 }, // neck - pelvis
  { a: 1, b: 3, restLen: 0.26 }, // neck - leftHand
  { a: 1, b: 4, restLen: 0.26 }, // neck - rightHand
  { a: 2, b: 5, restLen: 0.28 }, // pelvis - feet
];

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

export class RagdollSystem {
  private ragdolls: ZombieRagdoll[] = [];
  private particles: ImpactParticle[] = [];
  private nextId = 1;
  private rngState = 0x7a3b91cd;

  private rand(): number {
    let x = this.rngState >>> 0;
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    this.rngState = x >>> 0;
    return this.rngState / 0x100000000;
  }

  private randRange(min: number, max: number): number {
    return min + this.rand() * (max - min);
  }

  public spawnFromDeathEvent(ev: ZombieDeathEvent): ZombieRagdoll {
    const id = this.nextId++;
    const cx = Number.isFinite(ev.x) ? ev.x : ARENA_WIDTH * 0.5;
    const cy = Number.isFinite(ev.y) ? ev.y : ARENA_HEIGHT * 0.5;
    const impX = Number.isFinite(ev.impulseX) ? clamp(ev.impulseX, -20, 20) : 0;
    const impY = Number.isFinite(ev.impulseY) ? clamp(ev.impulseY, -20, 20) : 0;
    const impMag = Math.hypot(impX, impY);

    // Stronger upward pop on explosions and heavy T3 sword hits
    const baseVz =
      ev.cause === 'EXPLOSION'
        ? 9.5 + impMag * 0.25
        : impMag >= 9.0
          ? 7.6
          : ev.cause === 'SWORD'
            ? 5.8
            : 4.2;

    // Reference dt for seeding Verlet prevPos from initial velocity
    const seedDt = 1 / 60;
    const makeNode = (ox: number, oy: number, oz: number, velScale: number, scatter: number): RagdollNode => {
      const ang = this.randRange(-scatter, scatter);
      const cos = Math.cos(ang);
      const sin = Math.sin(ang);
      const rvx = (impX * cos - impY * sin) * velScale + this.randRange(-1.4, 1.4);
      const rvy = (impX * sin + impY * cos) * velScale + this.randRange(-1.4, 1.4);
      const x = cx + ox;
      const y = cy + oy;
      return {
        x,
        y,
        prevX: x - rvx * seedDt,
        prevY: y - rvy * seedDt,
        z: oz,
        vz: baseVz * this.randRange(0.75, 1.25),
      };
    };

    const nodes: ZombieRagdoll['nodes'] = [
      makeNode(0, -0.58, 0.72, 1.22, 0.35), // 0: head
      makeNode(0, -0.32, 0.5, 1.0, 0.22), // 1: neck
      makeNode(0, -0.04, 0.28, 0.85, 0.2), // 2: pelvis
      makeNode(-0.26, -0.24, 0.45, 1.15, 0.55), // 3: leftHand
      makeNode(0.26, -0.24, 0.45, 1.15, 0.55), // 4: rightHand
      makeNode(0, 0.22, 0.08, 0.65, 0.3), // 5: feet
    ];

    const ragdoll: ZombieRagdoll = {
      id,
      frenzied: ev.frenzied,
      age: 0,
      maxAge: RAGDOLL_LIFETIME,
      alpha: 1,
      nodes,
      bones: DEFAULT_BONES.map((b) => ({ ...b })),
    };

    this.ragdolls.push(ragdoll);
    if (this.ragdolls.length > MAX_RAGDOLLS) {
      this.ragdolls.splice(0, this.ragdolls.length - MAX_RAGDOLLS);
    }

    // Spawn 5 crisp pixel impact droplets popping outward on kill
    const dropletColors = ev.frenzied
      ? ['#d94862', '#881337', '#f0abfc']
      : ['#8bbf57', '#4d7c0f', '#a3e635'];
    for (let i = 0; i < 5; i++) {
      const ang = this.randRange(-0.85, 0.85);
      const cos = Math.cos(ang);
      const sin = Math.sin(ang);
      const spd = this.randRange(0.45, 0.95);
      this.particles.push({
        x: cx + this.randRange(-0.15, 0.15),
        y: cy - 0.25 + this.randRange(-0.1, 0.1),
        z: this.randRange(0.25, 0.65),
        vx: (impX * cos - impY * sin) * spd + this.randRange(-1.2, 1.2),
        vy: (impX * sin + impY * cos) * spd + this.randRange(-1.2, 1.2),
        vz: this.randRange(4.0, 8.2),
        color: dropletColors[i % dropletColors.length],
        size: this.randRange(0.08, 0.13),
        age: 0,
        maxAge: this.randRange(0.65, 1.25),
      });
    }
    if (this.particles.length > MAX_PARTICLES) {
      this.particles.splice(0, this.particles.length - MAX_PARTICLES);
    }

    return ragdoll;
  }

  private resolveStaticBounds(node: RagdollNode): void {
    const pad = 0.2;
    const vx = node.x - node.prevX;
    const vy = node.y - node.prevY;

    // Arena walls
    if (node.x < pad) {
      node.x = pad;
      node.prevX = node.x + vx * 0.4;
    } else if (node.x > ARENA_WIDTH - pad) {
      node.x = ARENA_WIDTH - pad;
      node.prevX = node.x + vx * 0.4;
    }
    if (node.y < pad) {
      node.y = pad;
      node.prevY = node.y + vy * 0.4;
    } else if (node.y > ARENA_HEIGHT - pad) {
      node.y = ARENA_HEIGHT - pad;
      node.prevY = node.y + vy * 0.4;
    }

    // Soft bounce out of central 4x4 Keep footprint
    if (
      node.x > KEEP_MIN_X - pad &&
      node.x < KEEP_MAX_X + pad &&
      node.y > KEEP_MIN_Y - pad &&
      node.y < KEEP_MAX_Y + pad
    ) {
      const left = node.x - (KEEP_MIN_X - pad);
      const right = KEEP_MAX_X + pad - node.x;
      const top = node.y - (KEEP_MIN_Y - pad);
      const bottom = KEEP_MAX_Y + pad - node.y;
      const minPen = Math.min(left, right, top, bottom);
      if (minPen === left) {
        node.x = KEEP_MIN_X - pad;
        node.prevX = node.x + vx * 0.45;
      } else if (minPen === right) {
        node.x = KEEP_MAX_X + pad;
        node.prevX = node.x + vx * 0.45;
      } else if (minPen === top) {
        node.y = KEEP_MIN_Y - pad;
        node.prevY = node.y + vy * 0.45;
      } else {
        node.y = KEEP_MAX_Y + pad;
        node.prevY = node.y + vy * 0.45;
      }
    }
  }

  public step(dt: number): void {
    const stepDt = Number.isFinite(dt) ? (dt > 0.05 ? 0.05 : dt < 0 ? 0 : dt) : 0;
    if (stepDt <= 0) return;

    // 1. Update articulated ragdolls (O(1) swap-remove on expiry)
    for (let i = this.ragdolls.length - 1; i >= 0; i--) {
      const rag = this.ragdolls[i];
      rag.age += stepDt;
      if (rag.age >= rag.maxAge) {
        const last = this.ragdolls.pop()!;
        if (i < this.ragdolls.length) {
          this.ragdolls[i] = last;
        }
        continue;
      }

      if (rag.age >= RAGDOLL_FADE_START) {
        rag.alpha = clamp(
          1 - (rag.age - RAGDOLL_FADE_START) / (rag.maxAge - RAGDOLL_FADE_START),
          0,
          1,
        );
      } else {
        rag.alpha = 1;
      }

      // Verlet + 2.5D vertical bounce integration per node
      for (const n of rag.nodes) {
        const onGround = n.z <= 0.001 && Math.abs(n.vz) < 0.25;
        const damping = onGround ? GROUND_FRICTION : AIR_DRAG;
        const vx = (n.x - n.prevX) * damping;
        const vy = (n.y - n.prevY) * damping;

        n.prevX = n.x;
        n.prevY = n.y;
        n.x += vx;
        n.y += vy;

        n.vz -= GRAVITY * stepDt;
        n.z += n.vz * stepDt;
        if (n.z <= 0) {
          n.z = 0;
          if (n.vz < -1.1) {
            n.vz = -n.vz * BOUNCE_RESTITUTION;
          } else {
            n.vz = 0;
          }
        }
      }

      // Distance constraint relaxation (3 iterations keeps limbs intact & crisp)
      for (let iter = 0; iter < CONSTRAINT_ITERATIONS; iter++) {
        for (const bone of rag.bones) {
          const a = rag.nodes[bone.a];
          const b = rag.nodes[bone.b];
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const dist = Math.hypot(dx, dy);
          if (dist < 1e-5) continue;
          const diff = (dist - bone.restLen) / dist;
          const ox = dx * 0.5 * diff;
          const oy = dy * 0.5 * diff;
          a.x += ox;
          a.y += oy;
          b.x -= ox;
          b.y -= oy;
        }
        for (const n of rag.nodes) {
          this.resolveStaticBounds(n);
        }
      }
    }

    // 2. Update impact pixel droplets (O(1) swap-remove on expiry)
    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i];
      p.age += stepDt;
      if (p.age >= p.maxAge) {
        const last = this.particles.pop()!;
        if (i < this.particles.length) {
          this.particles[i] = last;
        }
        continue;
      }
      if (p.z > 0 || p.vz > 0) {
        p.x += p.vx * stepDt;
        p.y += p.vy * stepDt;
        p.vz -= GRAVITY * stepDt;
        p.z += p.vz * stepDt;
        if (p.z <= 0) {
          p.z = 0;
          p.vz = Math.abs(p.vz) > 1.2 ? Math.abs(p.vz) * 0.3 : 0;
          p.vx *= 0.4;
          p.vy *= 0.4;
        }
      }
    }
  }

  public getRagdolls(): readonly ZombieRagdoll[] {
    return this.ragdolls;
  }

  public getParticles(): readonly ImpactParticle[] {
    return this.particles;
  }

  public clear(): void {
    this.ragdolls = [];
    this.particles = [];
  }
}
