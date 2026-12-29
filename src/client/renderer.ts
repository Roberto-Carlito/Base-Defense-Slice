import {
  ARENA_HEIGHT,
  ARENA_WIDTH,
  CAMERA_DEFAULT_ZOOM,
  CAMERA_MAX_ZOOM,
  CAMERA_MIN_ZOOM,
  DEPLOYABLE_CONFIG,
  DIRECTOR_CAST_CONFIG,
  DIRECTOR_NEAR_DEFENDER_RADIUS,
  KEEP_CENTER_X,
  KEEP_CENTER_Y,
  KEEP_EXCLUSION_RADIUS,
  KEEP_MIN_X,
  KEEP_MIN_Y,
  KEEP_SIZE,
  MUMEI_CONFIG,
  TILE_SIZE,
  type DefenderState,
  type DeployableKind,
  type DeployableState,
  type DirectorCastKind,
  type MatchSnapshot,
  type MatchState,
  type PlayerRole,
  type ZombieState,
} from '../shared/contracts.js';
import { validateBuildPlacement, validateDirectorCast } from '../sim/engine.js';
import { clampIndicatorToSafeViewport, getHudSafeInsets } from './layout.js';
import { RagdollSystem, type ZombieRagdoll } from './ragdoll.js';
import { createSpriteAtlas, type SpriteAtlas } from './sprites.js';
import { SwordPhysicsSystem } from './swordPhysics.js';

export interface RenderOverlayState {
  localEntityId: string | null;
  localRole: PlayerRole;
  isLocalMode: boolean;
  selectedBuild: DeployableKind | null;
  selectedCast: DirectorCastKind | null;
  pointerWorldX: number;
  pointerWorldY: number;
  pointerActive: boolean;
}

interface DrawItem {
  sortY: number;
  draw: (ctx: CanvasRenderingContext2D) => void;
}

interface DamageNumberSlot {
  active: boolean;
  x: number;
  y: number;
  vy: number;
  age: number;
  maxAge: number;
  text: string;
  color: string;
  crit: boolean;
}

const MAX_DAMAGE_NUMBERS = 32;
const ZOMBIE_HIT_FLASH_MS = 110;

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

/**
 * 60 fps 2D Canvas renderer with 3/4 top-down flat geometric extrusion,
 * Y-sorted draw order, 10 Hz -> 60 fps snapshot interpolation, zoom (0.65x-1.5x),
 * Keep exclusion zone ring, and safe-margin off-screen Keep directional arrow.
 */
export class GameRenderer {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;

  private prevSnapshot: MatchSnapshot | null = null;
  private currSnapshot: MatchSnapshot | null = null;
  private snapshotReceivedAt = 0;
  private snapshotIntervalMs = 100;

  private prevDefenderPos = new Map<string, { x: number; y: number }>();
  private prevZombiePos = new Map<string, { x: number; y: number }>();

  public camX = KEEP_CENTER_X;
  public camY = KEEP_CENTER_Y;
  public zoom = CAMERA_DEFAULT_ZOOM;

  private rafId: number | null = null;
  private getOverlay: () => RenderOverlayState;

  private atlas: SpriteAtlas;
  private floorCanvas: HTMLCanvasElement;
  private vignetteCanvas: HTMLCanvasElement | null = null;
  private vignetteW = 0;
  private vignetteH = 0;

  private swordPhysics = new SwordPhysicsSystem();
  private ragdolls = new RagdollSystem();
  private seenEventIds = new Set<number>();
  private zombieHitFlashUntil = new Map<string, number>();
  private damageNumbers: DamageNumberSlot[] = Array.from({ length: MAX_DAMAGE_NUMBERS }, () => ({
    active: false,
    x: 0,
    y: 0,
    vy: 0,
    age: 0,
    maxAge: 0.65,
    text: '',
    color: '#ffffff',
    crit: false,
  }));
  private damageCursor = 0;
  private lastSeenTick = -1;
  private lastFrameAt = 0;
  private hitStopTimer = 0;
  private solarFlashAlpha = 0;

  private debugEnabled = false;
  private avgFrameMs = 16.67;
  private avgRenderMs = 1.0;

  constructor(canvas: HTMLCanvasElement, getOverlay: () => RenderOverlayState) {
    this.canvas = canvas;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Could not initialize 2D canvas context');
    }
    this.ctx = ctx;
    this.getOverlay = getOverlay;
    this.atlas = createSpriteAtlas();
    this.floorCanvas = this.bakeArenaFloorCanvas();
    this.debugEnabled =
      typeof window !== 'undefined' &&
      new URLSearchParams(window.location.search).get('debug') === '1';
  }

  private bakeArenaFloorCanvas(): HTMLCanvasElement {
    const c = document.createElement('canvas');
    c.width = ARENA_WIDTH * TILE_SIZE;
    c.height = ARENA_HEIGHT * TILE_SIZE;
    const fctx = c.getContext('2d');
    if (!fctx) return c;

    // Base arena floor
    fctx.fillStyle = '#1f2631';
    fctx.fillRect(0, 0, c.width, c.height);

    // Subtle tile checkerboard accents
    fctx.fillStyle = '#232b37';
    for (let y = 0; y < ARENA_HEIGHT; y++) {
      for (let x = y % 2; x < ARENA_WIDTH; x += 2) {
        fctx.fillRect(x * TILE_SIZE, y * TILE_SIZE, TILE_SIZE, TILE_SIZE);
      }
    }

    // Crisp tactical grid lines
    fctx.strokeStyle = 'rgba(148, 163, 184, 0.08)';
    fctx.lineWidth = Math.max(1, TILE_SIZE * 0.04);
    fctx.beginPath();
    for (let x = 0; x <= ARENA_WIDTH; x++) {
      const px = x * TILE_SIZE;
      fctx.moveTo(px, 0);
      fctx.lineTo(px, c.height);
    }
    for (let y = 0; y <= ARENA_HEIGHT; y++) {
      const py = y * TILE_SIZE;
      fctx.moveTo(0, py);
      fctx.lineTo(c.width, py);
    }
    fctx.stroke();

    // Arena border extrusion frame
    fctx.strokeStyle = '#475569';
    fctx.lineWidth = TILE_SIZE * 0.2;
    fctx.strokeRect(0, 0, c.width, c.height);
    return c;
  }

  private ensureVignetteCanvas(width: number, height: number): HTMLCanvasElement {
    if (this.vignetteCanvas && this.vignetteW === width && this.vignetteH === height) {
      return this.vignetteCanvas;
    }
    const c = this.vignetteCanvas ?? document.createElement('canvas');
    c.width = Math.max(1, Math.floor(width));
    c.height = Math.max(1, Math.floor(height));
    const vctx = c.getContext('2d');
    if (vctx) {
      const cx = c.width * 0.5;
      const cy = c.height * 0.5;
      const innerR = Math.min(c.width, c.height) * 0.28;
      const outerR = Math.hypot(cx, cy);
      const grad = vctx.createRadialGradient(cx, cy, innerR, cx, cy, outerR);
      grad.addColorStop(0, 'rgba(220, 38, 38, 0)');
      grad.addColorStop(0.65, 'rgba(220, 38, 38, 0.14)');
      grad.addColorStop(1, 'rgba(185, 28, 28, 0.55)');
      vctx.clearRect(0, 0, c.width, c.height);
      vctx.fillStyle = grad;
      vctx.fillRect(0, 0, c.width, c.height);
    }
    this.vignetteCanvas = c;
    this.vignetteW = width;
    this.vignetteH = height;
    return c;
  }

  public resetTransientEffects(): void {
    this.ragdolls.clear();
    this.swordPhysics.clear();
    this.seenEventIds.clear();
    this.zombieHitFlashUntil.clear();
    this.prevDefenderPos.clear();
    this.prevZombiePos.clear();
    this.lastSeenTick = -1;
    this.prevSnapshot = null;
    this.damageCursor = 0;
    this.hitStopTimer = 0;
    this.solarFlashAlpha = 0;
    for (let i = 0; i < this.damageNumbers.length; i++) {
      this.damageNumbers[i].active = false;
    }
  }

  private spawnDamageNumber(
    x: number,
    y: number,
    amount: number,
    targetKind: 'ZOMBIE' | 'DEFENDER' | 'KEEP',
    crit: boolean,
    eventId: number,
  ): void {
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(amount) || amount <= 0) {
      return;
    }
    const slot = this.damageNumbers[this.damageCursor];
    this.damageCursor = (this.damageCursor + 1) % this.damageNumbers.length;
    const jitter = ((eventId % 7) - 3) * 0.08;
    slot.active = true;
    slot.x = x + jitter;
    slot.y = y - (targetKind === 'KEEP' ? 1.5 : 0.95);
    slot.vy = crit ? -2.0 : -1.45;
    slot.age = 0;
    slot.maxAge = crit ? 0.72 : 0.58;
    slot.text = `${Math.round(amount)}`;
    slot.crit = crit;
    slot.color = crit
      ? '#fef08a'
      : targetKind === 'DEFENDER'
        ? '#f87171'
        : targetKind === 'KEEP'
          ? '#fb923c'
          : '#ffffff';
  }

  public pushSnapshot(snapshot: MatchSnapshot): void {
    const now = performance.now();

    // Detect match restart and clear transient ragdoll/sword/damage state
    if (this.lastSeenTick !== -1 && snapshot.tick < this.lastSeenTick) {
      this.resetTransientEffects();
      this.prevSnapshot = snapshot;
    } else if (this.currSnapshot) {
      const dt = now - this.snapshotReceivedAt;
      if (dt > 20 && dt < 500) {
        this.snapshotIntervalMs = lerp(this.snapshotIntervalMs, dt, 0.25);
      }
      this.prevSnapshot = this.currSnapshot;
    } else {
      this.prevSnapshot = snapshot;
    }

    // Build O(1) lookup maps for previous entity positions
    this.prevDefenderPos.clear();
    this.prevZombiePos.clear();
    if (this.prevSnapshot) {
      for (let i = 0; i < this.prevSnapshot.defenders.length; i++) {
        const d = this.prevSnapshot.defenders[i];
        this.prevDefenderPos.set(d.id, { x: d.x, y: d.y });
      }
      for (let i = 0; i < this.prevSnapshot.zombies.length; i++) {
        const z = this.prevSnapshot.zombies[i];
        this.prevZombiePos.set(z.id, { x: z.x, y: z.y });
      }
    }

    this.lastSeenTick = snapshot.tick;
    this.currSnapshot = snapshot;
    this.snapshotReceivedAt = now;

    // Trigger visual physics & pooled feedback from newly arrived simulation events
    for (let i = 0; i < snapshot.events.length; i++) {
      const ev = snapshot.events[i];
      if (this.seenEventIds.has(ev.id)) continue;
      this.seenEventIds.add(ev.id);

      if (ev.kind === 'SLASH') {
        this.swordPhysics.triggerSwing(ev.actorId, ev.angle, ev.coneDeg, ev.tier, ev.reach);
      } else if (ev.kind === 'ZOMBIE_DEATH') {
        this.ragdolls.spawnFromDeathEvent(ev);
      } else if (ev.kind === 'DAMAGE') {
        if (ev.targetKind === 'ZOMBIE') {
          this.zombieHitFlashUntil.set(ev.targetId, now + ZOMBIE_HIT_FLASH_MS);
        }
        this.spawnDamageNumber(ev.x, ev.y, ev.amount, ev.targetKind, ev.crit, ev.id);
      } else if (ev.kind === 'CRUEL_SUN_RESULT' && ev.success) {
        this.hitStopTimer = MUMEI_CONFIG.cruelSun.hitStopDuration;
        this.solarFlashAlpha = ev.bracket === 'nat20' ? 0.36 : ev.bracket === 'big' ? 0.24 : 0.16;
      }
    }

    if (this.seenEventIds.size > 500) {
      const liveIds = new Set(snapshot.events.map((e) => e.id));
      for (const id of this.seenEventIds) {
        if (!liveIds.has(id)) this.seenEventIds.delete(id);
      }
    }

    if (this.zombieHitFlashUntil.size > 128) {
      for (const [id, until] of this.zombieHitFlashUntil) {
        if (until <= now) this.zombieHitFlashUntil.delete(id);
      }
    }
  }

  public setZoom(nextZoom: number): number {
    this.zoom = clamp(nextZoom, CAMERA_MIN_ZOOM, CAMERA_MAX_ZOOM);
    return this.zoom;
  }

  public adjustZoom(multiplier: number): number {
    return this.setZoom(this.zoom * multiplier);
  }

  public panCamera(dxTiles: number, dyTiles: number): void {
    this.camX = clamp(this.camX + dxTiles, 0, ARENA_WIDTH);
    this.camY = clamp(this.camY + dyTiles, 0, ARENA_HEIGHT);
  }

  public screenToWorld(clientX: number, clientY: number): { x: number; y: number } {
    const rect = this.canvas.getBoundingClientRect();
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    const scale = TILE_SIZE * this.zoom;
    return {
      x: this.camX + (sx - rect.width * 0.5) / scale,
      y: this.camY + (sy - rect.height * 0.5) / scale,
    };
  }

  public worldToScreen(wx: number, wy: number): { x: number; y: number } {
    const rect = this.canvas.getBoundingClientRect();
    const scale = TILE_SIZE * this.zoom;
    return {
      x: rect.width * 0.5 + (wx - this.camX) * scale,
      y: rect.height * 0.5 + (wy - this.camY) * scale,
    };
  }

  public start(): void {
    if (this.rafId !== null) return;
    const loop = (now: number) => {
      this.render(now);
      this.rafId = requestAnimationFrame(loop);
    };
    this.rafId = requestAnimationFrame(loop);
  }

  public stop(): void {
    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  private resizeIfNeeded(): { width: number; height: number } {
    const dpr = window.devicePixelRatio || 1;
    const width = this.canvas.clientWidth || window.innerWidth;
    const height = this.canvas.clientHeight || window.innerHeight;
    const targetW = Math.floor(width * dpr);
    const targetH = Math.floor(height * dpr);
    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
    }
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    return { width, height };
  }

  private getInterpolatedPos(
    id: string,
    currX: number,
    currY: number,
    prevMap: Map<string, { x: number; y: number }>,
    alpha: number,
  ): { x: number; y: number } {
    const prev = prevMap.get(id);
    if (!prev) return { x: currX, y: currY };
    // Avoid interpolating across large respawns/teleports
    if (Math.hypot(currX - prev.x, currY - prev.y) > 5) {
      return { x: currX, y: currY };
    }
    return {
      x: lerp(prev.x, currX, alpha),
      y: lerp(prev.y, currY, alpha),
    };
  }

  private render(now: number): void {
    const renderStart = this.debugEnabled ? performance.now() : 0;
    const { width, height } = this.resizeIfNeeded();
    const ctx = this.ctx;

    // Background void outside arena
    ctx.fillStyle = '#0f131a';
    ctx.fillRect(0, 0, width, height);

    const snap = this.currSnapshot;
    if (!snap) {
      ctx.fillStyle = '#94a3b8';
      ctx.font = '600 16px ui-sans-serif, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Connecting to arena...', width * 0.5, height * 0.5);
      return;
    }

    const overlay = this.getOverlay();
    const alpha = clamp((now - this.snapshotReceivedAt) / Math.max(40, this.snapshotIntervalMs), 0, 1);

    // Build rendered entity positions: zero interpolation lag on local hero in ROOM LOCAL,
    // snappy reconciliation on local hero in multiplayer, smooth O(1) map interpolation for remote entities/zombies.
    const interpDefenders = snap.defenders.map((d) => {
      if (d.id === overlay.localEntityId) {
        if (overlay.isLocalMode || (Math.abs(d.vx) < 1e-4 && Math.abs(d.vy) < 1e-4)) {
          return d;
        }
        const localAlpha = clamp(alpha * 1.85, 0, 1);
        const p = this.getInterpolatedPos(d.id, d.x, d.y, this.prevDefenderPos, localAlpha);
        return { ...d, x: p.x, y: p.y };
      }
      const p = this.getInterpolatedPos(d.id, d.x, d.y, this.prevDefenderPos, alpha);
      return { ...d, x: p.x, y: p.y };
    });
    const interpZombies = snap.zombies.map((z) => {
      const p = this.getInterpolatedPos(z.id, z.x, z.y, this.prevZombiePos, alpha);
      return { ...z, x: p.x, y: p.y };
    });

    const rawFrameMs = this.lastFrameAt === 0 ? 16.67 : Math.max(1, now - this.lastFrameAt);
    const frameDt = this.lastFrameAt === 0 ? 1 / 60 : clamp(rawFrameMs / 1000, 0.001, 0.05);
    this.lastFrameAt = now;
    if (this.debugEnabled) {
      this.avgFrameMs = lerp(this.avgFrameMs, Math.min(rawFrameMs, 100), 0.1);
    }

    // Visual hit-stop for CRUEL SUN solar flare impacts (zero sim delay)
    let physDt = frameDt;
    if (this.hitStopTimer > 0) {
      this.hitStopTimer = Math.max(0, this.hitStopTimer - frameDt);
      physDt = frameDt * 0.12;
    }
    if (this.solarFlashAlpha > 0) {
      this.solarFlashAlpha = Math.max(0, this.solarFlashAlpha - frameDt * 1.4);
    }

    // Step visual 2D sword spring physics, articulated zombie ragdolls, and pooled damage numbers
    this.swordPhysics.step(interpDefenders, physDt);
    this.swordPhysics.prune(new Set(interpDefenders.map((d) => d.id)));
    this.ragdolls.step(physDt);
    this.stepDamageNumbers(physDt);

    // Camera locks tightly to local hero (Director pans manually)
    let localHero: DefenderState | null = null;
    if (overlay.localRole === 'DEFENDER' && overlay.localEntityId) {
      localHero = interpDefenders.find((d) => d.id === overlay.localEntityId) ?? null;
      if (localHero) {
        if (overlay.isLocalMode) {
          this.camX = localHero.x;
          this.camY = localHero.y;
        } else {
          this.camX = lerp(this.camX, localHero.x, 0.55);
          this.camY = lerp(this.camY, localHero.y, 0.55);
        }
      }
    }

    const scale = TILE_SIZE * this.zoom;

    ctx.save();
    ctx.imageSmoothingEnabled = false;
    ctx.translate(width * 0.5 - this.camX * scale, height * 0.5 - this.camY * scale);
    ctx.scale(scale, scale);

    // 1. Cached arena ground floor (single blit)
    this.drawArenaGround(ctx);

    // 2. Keep Exclusion Zone dashed ring (shown during telegraphs or in Director mode)
    if (snap.telegraphs.length > 0 || overlay.localRole === 'DIRECTOR') {
      this.drawKeepExclusionRing(ctx, now);
    }

    // 3. Active Frenzy zones & Telegraphs (ground layer)
    this.drawFrenzyZones(ctx, snap, now);
    this.drawTelegraphs(ctx, snap, now);

    // 4. Build / Director placement preview (ground layer)
    this.drawPlacementPreview(ctx, snap, overlay);

    // 4b. Ground-layer ragdoll shadows & pixel impact droplets + Watermelon Intercept tethers
    this.drawRagdollGroundEffects(ctx);
    this.drawInterceptTethers(ctx, snap, interpDefenders, now);

    // 5. Y-sorted 3/4 entities + pixel sprites + fallen articulated ragdolls
    const drawList: DrawItem[] = [];

    // Keep (sorted by bottom wall y = KEEP_MIN_Y + KEEP_SIZE)
    drawList.push({
      sortY: KEEP_MIN_Y + KEEP_SIZE,
      draw: (c) => this.drawKeep(c, snap),
    });

    // Deployables
    for (const dep of snap.deployables) {
      drawList.push({
        sortY: dep.tileY + 1,
        draw: (c) => this.drawDeployable(c, dep, now),
      });
    }

    // Fallen articulated zombie ragdolls (sorted behind standing units at same foot line)
    for (const rag of this.ragdolls.getRagdolls()) {
      drawList.push({
        sortY: rag.nodes[2].y + 0.05,
        draw: (c) => this.drawRagdoll(c, rag),
      });
    }

    // Defenders
    for (const def of interpDefenders) {
      drawList.push({
        sortY: def.y + def.radius,
        draw: (c) => this.drawDefender(c, def, def.id === overlay.localEntityId, now),
      });
    }

    // Zombies
    for (const z of interpZombies) {
      drawList.push({
        sortY: z.y + z.radius,
        draw: (c) => this.drawZombie(c, z, now),
      });
    }

    drawList.sort((a, b) => a.sortY - b.sortY);
    for (const item of drawList) {
      item.draw(ctx);
    }

    // 6. Combat VFX (Crisp slash arcs, explosions, tracers, CRUEL SUN, pooled damage numbers)
    this.drawEvents(ctx, snap);
    this.drawDamageNumbers(ctx);

    ctx.restore();

    // 6b. Crisp solar flare screen flash (no gradient allocation)
    if (this.solarFlashAlpha > 0.01) {
      ctx.save();
      ctx.fillStyle = `rgba(253, 224, 71, ${this.solarFlashAlpha.toFixed(3)})`;
      ctx.fillRect(0, 0, width, height);
      ctx.restore();
    }

    // 7. Cached low-HP pulsing screen-edge danger vignette
    if (localHero && !localHero.downed && localHero.hp / Math.max(1, localHero.maxHp) < 0.3) {
      const vig = this.ensureVignetteCanvas(width, height);
      const pulseAlpha = 0.515 + 0.165 * Math.sin(now * 0.011);
      ctx.save();
      ctx.globalAlpha = pulseAlpha;
      ctx.drawImage(vig, 0, 0, width, height);
      ctx.restore();
    }

    // 8. Screen-space Off-screen Keep Arrow (safe-clamped away from HUD/joystick/action dock)
    this.drawOffscreenKeepArrow(ctx, snap, overlay, width, height);

    // 9. Optional ?debug=1 FPS + frame-time badge
    if (this.debugEnabled) {
      const renderMs = performance.now() - renderStart;
      this.avgRenderMs = lerp(this.avgRenderMs, renderMs, 0.15);
      const insets = getHudSafeInsets(width, height, overlay.localRole);
      const fps = Math.round(1000 / Math.max(1, this.avgFrameMs));
      ctx.save();
      ctx.fillStyle = 'rgba(15, 23, 42, 0.85)';
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.55)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.roundRect(10, insets.top + 4, 152, 22, 6);
      ctx.fill();
      ctx.stroke();
      ctx.fillStyle = '#e0f2fe';
      ctx.font = '700 10px ui-monospace, SFMono-Regular, monospace';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.fillText(
        `${fps} FPS · ${this.avgRenderMs.toFixed(1)}ms · Z:${snap.zombies.length}`,
        17,
        insets.top + 15,
      );
      ctx.restore();
    }
  }

  private drawInterceptTethers(
    ctx: CanvasRenderingContext2D,
    snap: MatchSnapshot,
    defenders: DefenderState[],
    now: number,
  ): void {
    for (let i = 0; i < defenders.length; i++) {
      const def = defenders[i];
      if (def.heroId !== 'mumei' || def.downed || def.interceptTimer <= 0 || !def.interceptTargetId) {
        continue;
      }
      let tx: number | null = null;
      let ty: number | null = null;
      if (def.interceptTargetKind === 'KEEP') {
        tx = KEEP_CENTER_X;
        ty = KEEP_CENTER_Y;
      } else if (def.interceptTargetKind === 'TURRET') {
        const dep = snap.deployables.find((d) => d.id === def.interceptTargetId);
        if (dep) {
          tx = dep.x;
          ty = dep.y;
        }
      } else if (def.interceptTargetKind === 'ALLY') {
        const mate = defenders.find((m) => m.id === def.interceptTargetId && !m.downed);
        if (mate) {
          tx = mate.x;
          ty = mate.y;
        }
      }
      if (tx === null || ty === null) continue;

      ctx.save();
      ctx.strokeStyle = 'rgba(52, 211, 153, 0.85)';
      ctx.lineWidth = 0.08;
      ctx.setLineDash([0.28, 0.2]);
      ctx.lineDashOffset = -(now * 0.004);
      ctx.beginPath();
      ctx.moveTo(def.x, def.y - 0.35);
      ctx.lineTo(tx, ty - 0.35);
      ctx.stroke();

      ctx.setLineDash([]);
      ctx.strokeStyle = 'rgba(244, 114, 182, 0.9)';
      ctx.lineWidth = 0.06;
      ctx.beginPath();
      ctx.arc(tx, ty - 0.1, def.interceptTargetKind === 'KEEP' ? 2.45 : 0.72, 0, Math.PI * 2);
      ctx.stroke();

      this.drawWorldPillLabel(ctx, tx, ty - (def.interceptTargetKind === 'KEEP' ? 2.1 : 1.05), 'INT', '#34d399', '#a7f3d0');
      ctx.restore();
    }
  }

  private stepDamageNumbers(dt: number): void {
    for (let i = 0; i < this.damageNumbers.length; i++) {
      const d = this.damageNumbers[i];
      if (!d.active) continue;
      d.age += dt;
      if (d.age >= d.maxAge) {
        d.active = false;
        continue;
      }
      d.y += d.vy * dt;
      d.vy *= 0.92;
    }
  }

  private drawDamageNumbers(ctx: CanvasRenderingContext2D): void {
    ctx.save();
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let i = 0; i < this.damageNumbers.length; i++) {
      const d = this.damageNumbers[i];
      if (!d.active) continue;
      const t = clamp(d.age / d.maxAge, 0, 1);
      ctx.globalAlpha = 1 - t * t;
      ctx.font = d.crit
        ? '900 0.54px ui-sans-serif, system-ui, sans-serif'
        : '800 0.42px ui-sans-serif, system-ui, sans-serif';
      ctx.strokeStyle = 'rgba(15, 23, 42, 0.9)';
      ctx.lineWidth = 0.08;
      ctx.strokeText(d.text, d.x, d.y);
      ctx.fillStyle = d.color;
      ctx.fillText(d.text, d.x, d.y);
    }
    ctx.restore();
  }

  private drawArenaGround(ctx: CanvasRenderingContext2D): void {
    ctx.drawImage(this.floorCanvas, 0, 0, ARENA_WIDTH, ARENA_HEIGHT);
  }

  private drawKeepExclusionRing(ctx: CanvasRenderingContext2D, now: number): void {
    ctx.save();
    ctx.strokeStyle = 'rgba(248, 113, 113, 0.42)';
    ctx.lineWidth = 0.08;
    ctx.setLineDash([0.45, 0.35]);
    ctx.lineDashOffset = -(now * 0.002);
    ctx.beginPath();
    ctx.arc(KEEP_CENTER_X, KEEP_CENTER_Y, KEEP_EXCLUSION_RADIUS, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();
  }

  private drawWorldPillLabel(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    text: string,
    borderColor: string,
    textColor: string,
  ): void {
    ctx.font = '800 0.34px ui-sans-serif, system-ui, sans-serif';
    const w = Math.max(1.2, ctx.measureText(text).width + 0.44);
    const h = 0.52;
    ctx.fillStyle = 'rgba(15, 23, 42, 0.88)';
    ctx.strokeStyle = borderColor;
    ctx.lineWidth = 0.06;
    ctx.beginPath();
    ctx.roundRect(x - w * 0.5, y - h * 0.5, w, h, 0.16);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = textColor;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(text, x, y + 0.01);
  }

  private drawFrenzyZones(ctx: CanvasRenderingContext2D, snap: MatchSnapshot, now: number): void {
    for (const zone of snap.frenzyZones) {
      const pulse = 0.5 + 0.5 * Math.sin(now * 0.01);
      ctx.save();
      ctx.fillStyle = `rgba(192, 38, 211, ${0.14 + pulse * 0.08})`;
      ctx.beginPath();
      ctx.arc(zone.x, zone.y, zone.radius, 0, Math.PI * 2);
      ctx.fill();

      ctx.strokeStyle = 'rgba(232, 121, 249, 0.8)';
      ctx.lineWidth = 0.1;
      ctx.beginPath();
      ctx.arc(zone.x, zone.y, zone.radius, 0, Math.PI * 2);
      ctx.stroke();

      // Remaining duration inner arc
      const ratio = clamp(zone.remaining / zone.duration, 0, 1);
      ctx.strokeStyle = 'rgba(240, 171, 252, 0.9)';
      ctx.lineWidth = 0.14;
      ctx.beginPath();
      ctx.arc(zone.x, zone.y, zone.radius - 0.18, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * ratio);
      ctx.stroke();

      // Crisp world-space pill label (zero Unicode emojis)
      this.drawWorldPillLabel(
        ctx,
        zone.x,
        zone.y - zone.radius + 0.42,
        'FRENZY (+35% SPD)',
        '#e879f9',
        '#f5d0fe',
      );
      ctx.restore();
    }
  }

  private drawTelegraphs(ctx: CanvasRenderingContext2D, snap: MatchSnapshot, now: number): void {
    for (const tel of snap.telegraphs) {
      ctx.save();
      const progress = tel.spawningActive
        ? 1
        : clamp(1 - tel.remaining / Math.max(0.01, tel.duration), 0, 1);

      const isFrenzy = tel.kind === 'FRENZY';
      const isHorde = tel.kind === 'HORDE_12';
      const strokeColor = isFrenzy
        ? 'rgba(217, 70, 239, 0.95)'
        : isHorde
          ? 'rgba(239, 68, 68, 0.95)'
          : 'rgba(249, 115, 22, 0.9)';
      const fillColor = isFrenzy
        ? 'rgba(192, 38, 211, 0.18)'
        : isHorde
          ? 'rgba(220, 38, 38, 0.22)'
          : 'rgba(249, 115, 22, 0.16)';

      // Outer ring
      ctx.fillStyle = fillColor;
      ctx.beginPath();
      ctx.arc(tel.x, tel.y, tel.radius, 0, Math.PI * 2);
      ctx.fill();

      ctx.strokeStyle = strokeColor;
      ctx.lineWidth = 0.1;
      ctx.beginPath();
      ctx.arc(tel.x, tel.y, tel.radius, 0, Math.PI * 2);
      ctx.stroke();

      // Expanding fill indicator
      ctx.fillStyle = strokeColor.replace('0.95', '0.28').replace('0.9', '0.26');
      ctx.beginPath();
      ctx.arc(tel.x, tel.y, tel.radius * progress, 0, Math.PI * 2);
      ctx.fill();

      // Distinct telegraph signatures
      if (tel.kind === 'PACK_5') {
        ctx.fillStyle = '#fdba74';
        for (let k = 0; k < 5; k++) {
          const ang = (k / 5) * Math.PI * 2 + now * 0.002;
          const px = tel.x + Math.cos(ang) * (tel.radius * 0.55);
          const py = tel.y + Math.sin(ang) * (tel.radius * 0.55);
          ctx.beginPath();
          ctx.arc(px, py, 0.14, 0, Math.PI * 2);
          ctx.fill();
        }
      } else if (tel.kind === 'HORDE_12') {
        ctx.strokeStyle = tel.spawningActive ? '#fef08a' : '#fca5a5';
        ctx.lineWidth = 0.09;
        ctx.setLineDash([0.35, 0.25]);
        ctx.lineDashOffset = -(now * 0.004);
        ctx.beginPath();
        ctx.arc(tel.x, tel.y, tel.radius * 0.65, 0, Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);
      }

      // Label + countdown timer (zero Unicode emojis)
      const title =
        tel.kind === 'FRENZY'
          ? 'FRENZY BUFF'
          : tel.kind === 'HORDE_12'
            ? 'HORDE ×12'
            : tel.kind === 'PACK_5'
              ? 'PACK ×5'
              : 'SPAWN ×1';
      const timeLabel = tel.spawningActive ? 'LIVE' : `${Math.max(0, tel.remaining).toFixed(1)}s`;
      const pillBorder = isFrenzy ? '#e879f9' : isHorde ? '#ef4444' : '#f97316';
      const pillText = isFrenzy ? '#f5d0fe' : isHorde ? '#fecaca' : '#ffedd5';
      this.drawWorldPillLabel(
        ctx,
        tel.x,
        tel.y - tel.radius - 0.34,
        `${title} · ${timeLabel}`,
        pillBorder,
        pillText,
      );
      ctx.restore();
    }
  }

  private drawPlacementPreview(
    ctx: CanvasRenderingContext2D,
    snap: MatchSnapshot,
    overlay: RenderOverlayState,
  ): void {
    if (!overlay.pointerActive || snap.phase === 'ENDED') return;

    const fakeMatch = snap as unknown as MatchState;

    if (overlay.localRole === 'DEFENDER' && overlay.selectedBuild && overlay.localEntityId) {
      const def = snap.defenders.find((d) => d.id === overlay.localEntityId);
      if (!def || def.downed) return;
      const tileX = Math.floor(overlay.pointerWorldX);
      const tileY = Math.floor(overlay.pointerWorldY);
      const check = validateBuildPlacement(fakeMatch, def, overlay.selectedBuild, tileX, tileY);

      ctx.save();
      ctx.fillStyle = check.ok ? 'rgba(52, 211, 153, 0.3)' : 'rgba(239, 68, 68, 0.3)';
      ctx.strokeStyle = check.ok ? '#34d399' : '#ef4444';
      ctx.lineWidth = 0.08;
      ctx.fillRect(tileX, tileY, 1, 1);
      ctx.strokeRect(tileX, tileY, 1, 1);

      if (overlay.selectedBuild === 'TURRET') {
        ctx.strokeStyle = 'rgba(56, 189, 248, 0.35)';
        ctx.setLineDash([0.3, 0.25]);
        ctx.beginPath();
        ctx.arc(tileX + 0.5, tileY + 0.5, DEPLOYABLE_CONFIG.TURRET.range, 0, Math.PI * 2);
        ctx.stroke();
      } else if (overlay.selectedBuild === 'BARREL') {
        ctx.strokeStyle = 'rgba(251, 146, 60, 0.4)';
        ctx.setLineDash([0.25, 0.2]);
        ctx.beginPath();
        ctx.arc(tileX + 0.5, tileY + 0.5, DEPLOYABLE_CONFIG.BARREL.explosionRadius, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.restore();
      return;
    }

    if (overlay.localRole === 'DIRECTOR' && overlay.selectedCast && overlay.localEntityId) {
      const castCfg = DIRECTOR_CAST_CONFIG[overlay.selectedCast];
      const check = validateDirectorCast(
        fakeMatch,
        overlay.localEntityId,
        overlay.selectedCast,
        overlay.pointerWorldX,
        overlay.pointerWorldY,
      );

      ctx.save();
      ctx.fillStyle = check.ok ? 'rgba(168, 85, 247, 0.18)' : 'rgba(239, 68, 68, 0.18)';
      ctx.strokeStyle = check.ok ? '#c084fc' : '#ef4444';
      ctx.lineWidth = 0.09;
      ctx.setLineDash([0.3, 0.2]);
      ctx.beginPath();
      ctx.arc(overlay.pointerWorldX, overlay.pointerWorldY, castCfg.radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();

      // Highlight surcharge ring if within 3 tiles of a defender
      if (check.surcharge) {
        ctx.setLineDash([]);
        ctx.fillStyle = '#fbbf24';
        ctx.font = 'bold 0.45px ui-sans-serif, system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.fillText(`+10 DREAD (${check.cost})`, overlay.pointerWorldX, overlay.pointerWorldY - castCfg.radius - 0.3);
      }

      // Draw faint 3-tile surcharge circles around living defenders for Director clarity
      ctx.strokeStyle = 'rgba(251, 191, 36, 0.22)';
      ctx.lineWidth = 0.05;
      ctx.setLineDash([0.2, 0.2]);
      for (const def of snap.defenders) {
        if (def.downed) continue;
        ctx.beginPath();
        ctx.arc(def.x, def.y, DIRECTOR_NEAR_DEFENDER_RADIUS, 0, Math.PI * 2);
        ctx.stroke();
      }
      ctx.restore();
    }
  }

  /** Draw extruded 3/4 box (visible front face + elevated top face + ground shadow). */
  private drawExtrudedBox(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    height: number,
    topColor: string,
    frontColor: string,
    outlineColor?: string,
  ): void {
    // Ground drop shadow
    ctx.fillStyle = 'rgba(0, 0, 0, 0.32)';
    ctx.fillRect(x + 0.08, y + 0.12, w, h);

    // Front extruded face
    ctx.fillStyle = frontColor;
    ctx.fillRect(x, y + h - height, w, height);

    // Elevated top face
    ctx.fillStyle = topColor;
    ctx.fillRect(x, y - height, w, h);

    if (outlineColor) {
      ctx.strokeStyle = outlineColor;
      ctx.lineWidth = 0.05;
      ctx.strokeRect(x, y - height, w, h);
    }
  }

  private drawKeep(ctx: CanvasRenderingContext2D, snap: MatchSnapshot): void {
    const x = KEEP_MIN_X;
    const y = KEEP_MIN_Y;
    const size = KEEP_SIZE;
    const hpRatio = clamp(snap.keep.hp / Math.max(1, snap.keep.maxHp), 0, 1);

    const topColor = hpRatio > 0.35 ? '#5c6f89' : '#7f4f5a';
    const frontColor = hpRatio > 0.35 ? '#364355' : '#4f2c35';

    // Outer Keep block
    this.drawExtrudedBox(ctx, x, y, size, size, 0.9, topColor, frontColor, '#94a3b8');

    // Inner Keep citadel turret roof
    this.drawExtrudedBox(ctx, x + 0.75, y + 0.75 - 0.9, size - 1.5, size - 1.5, 0.45, '#7c92af', '#475569');

    // Center crystal/banner core
    ctx.fillStyle = hpRatio > 0.35 ? '#38bdf8' : '#f87171';
    ctx.beginPath();
    ctx.arc(KEEP_CENTER_X, KEEP_CENTER_Y - 1.35, 0.45, 0, Math.PI * 2);
    ctx.fill();

    // Keep HP bar
    this.drawWorldBar(ctx, KEEP_CENTER_X - 1.8, y - 1.65, 3.6, 0.28, hpRatio, '#38bdf8');
  }

  private drawDeployable(ctx: CanvasRenderingContext2D, dep: DeployableState, now: number): void {
    const x = dep.tileX + 0.08;
    const y = dep.tileY + 0.08;
    const w = 0.84;
    const h = 0.84;

    if (dep.kind === 'BARRICADE') {
      this.drawExtrudedBox(ctx, x, y, w, h, 0.45, '#c08a4b', '#7c5328', '#e2b77d');
      // Cross-brace lines
      ctx.strokeStyle = '#5c3c1b';
      ctx.lineWidth = 0.06;
      ctx.beginPath();
      ctx.moveTo(x + 0.1, y - 0.45 + 0.1);
      ctx.lineTo(x + w - 0.1, y - 0.45 + h - 0.1);
      ctx.moveTo(x + w - 0.1, y - 0.45 + 0.1);
      ctx.lineTo(x + 0.1, y - 0.45 + h - 0.1);
      ctx.stroke();

      if (dep.hp < dep.maxHp) {
        this.drawWorldBar(ctx, dep.tileX + 0.1, dep.tileY - 0.7, 0.8, 0.14, dep.hp / dep.maxHp, '#f59e0b');
      }
      return;
    }

    if (dep.kind === 'BARREL') {
      // Barrel fuse telegraph (flash + shrinking ring)
      if (dep.fusing) {
        const ratio = clamp(dep.fuseTimer / DEPLOYABLE_CONFIG.BARREL.fuseDuration, 0, 1);
        const blastR = DEPLOYABLE_CONFIG.BARREL.explosionRadius;
        ctx.save();
        ctx.fillStyle = 'rgba(251, 146, 60, 0.18)';
        ctx.beginPath();
        ctx.arc(dep.x, dep.y, blastR, 0, Math.PI * 2);
        ctx.fill();

        // Outer blast border
        ctx.strokeStyle = 'rgba(239, 68, 68, 0.85)';
        ctx.lineWidth = 0.08;
        ctx.beginPath();
        ctx.arc(dep.x, dep.y, blastR, 0, Math.PI * 2);
        ctx.stroke();

        // Shrinking fuse ring
        ctx.strokeStyle = '#fef08a';
        ctx.lineWidth = 0.12;
        ctx.beginPath();
        ctx.arc(dep.x, dep.y, Math.max(0.2, blastR * ratio), 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }

      const flash = dep.fusing && Math.floor(now / 55) % 2 === 0;
      const topColor = flash ? '#fef08a' : '#ef4444';
      const frontColor = flash ? '#f97316' : '#991b1b';

      // Ground shadow
      ctx.fillStyle = 'rgba(0,0,0,0.32)';
      ctx.beginPath();
      ctx.ellipse(dep.x, dep.y + 0.08, 0.36, 0.28, 0, 0, Math.PI * 2);
      ctx.fill();

      // Cylinder extrusion
      ctx.fillStyle = frontColor;
      ctx.fillRect(dep.x - 0.34, dep.y - 0.42, 0.68, 0.46);
      ctx.beginPath();
      ctx.ellipse(dep.x, dep.y + 0.04, 0.34, 0.24, 0, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = topColor;
      ctx.beginPath();
      ctx.ellipse(dep.x, dep.y - 0.42, 0.34, 0.24, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#fecaca';
      ctx.lineWidth = 0.05;
      ctx.stroke();
      return;
    }

    if (dep.kind === 'TURRET') {
      this.drawExtrudedBox(ctx, x + 0.05, y + 0.05, w - 0.1, h - 0.1, 0.35, '#475569', '#293548', '#94a3b8');

      // Rotating turret head & barrel
      ctx.save();
      ctx.translate(dep.x, dep.y - 0.38);
      ctx.rotate(dep.aimAngle);
      ctx.fillStyle = '#38bdf8';
      ctx.fillRect(0, -0.1, 0.52, 0.2);
      ctx.fillStyle = '#cbd5e1';
      ctx.beginPath();
      ctx.arc(0, 0, 0.24, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      if (dep.hp < dep.maxHp) {
        this.drawWorldBar(ctx, dep.tileX + 0.1, dep.tileY - 0.65, 0.8, 0.14, dep.hp / dep.maxHp, '#38bdf8');
      }
    }
  }

  private drawRagdollGroundEffects(ctx: CanvasRenderingContext2D): void {
    const ragdolls = this.ragdolls.getRagdolls();
    if (ragdolls.length > 0) {
      // 1. Batched ground shadows beneath each ragdoll's pelvis (single save/restore)
      ctx.save();
      ctx.fillStyle = '#000000';
      for (let i = 0; i < ragdolls.length; i++) {
        const rag = ragdolls[i];
        const pelvis = rag.nodes[2];
        const shadowScale = clamp(1 - pelvis.z * 0.25, 0.45, 1.0);
        ctx.globalAlpha = rag.alpha * 0.32;
        ctx.beginPath();
        ctx.ellipse(pelvis.x, pelvis.y + 0.08, 0.46 * shadowScale, 0.22 * shadowScale, 0, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.restore();
    }

    const particles = this.ragdolls.getParticles();
    if (particles.length > 0) {
      // 2. Batched impact pixel droplets (single save/restore)
      ctx.save();
      for (let i = 0; i < particles.length; i++) {
        const p = particles[i];
        ctx.globalAlpha = clamp(1 - p.age / p.maxAge, 0, 1);
        ctx.fillStyle = p.color;
        ctx.fillRect(p.x - p.size * 0.5, p.y - p.z * 0.55 - p.size * 0.5, p.size, p.size);
      }
      ctx.restore();
    }
  }

  private drawRagdoll(ctx: CanvasRenderingContext2D, rag: ZombieRagdoll): void {
    const sprites = rag.frenzied ? this.atlas.zombieFrenzied : this.atlas.zombieNormal;
    const [head, neck, pelvis, leftHand, rightHand, feet] = rag.nodes;

    const lift = 0.55;
    const drawPart = (
      img: HTMLCanvasElement,
      x: number,
      y: number,
      angle: number,
      w: number,
      h: number,
    ): void => {
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(angle);
      ctx.drawImage(img, -w * 0.5, -h * 0.5, w, h);
      ctx.restore();
    };

    ctx.save();
    ctx.globalAlpha = rag.alpha;
    ctx.imageSmoothingEnabled = false;

    // Leg (pelvis -> feet)
    const legAngle = Math.atan2(feet.y - pelvis.y, feet.x - pelvis.x) - Math.PI * 0.5;
    drawPart(
      sprites.leg,
      (pelvis.x + feet.x) * 0.5,
      (pelvis.y + feet.y) * 0.5 - ((pelvis.z + feet.z) * 0.5) * lift,
      legAngle,
      0.32,
      0.32,
    );

    // Left arm (neck -> leftHand)
    const laAngle = Math.atan2(leftHand.y - neck.y, leftHand.x - neck.x);
    drawPart(
      sprites.arm,
      (neck.x + leftHand.x) * 0.5,
      (neck.y + leftHand.y) * 0.5 - ((neck.z + leftHand.z) * 0.5) * lift,
      laAngle,
      0.38,
      0.22,
    );

    // Torso (neck -> pelvis)
    const torsoAngle = Math.atan2(pelvis.y - neck.y, pelvis.x - neck.x) - Math.PI * 0.5;
    drawPart(
      sprites.torso,
      (neck.x + pelvis.x) * 0.5,
      (neck.y + pelvis.y) * 0.5 - ((neck.z + pelvis.z) * 0.5) * lift,
      torsoAngle,
      0.5,
      0.38,
    );

    // Right arm (neck -> rightHand)
    const raAngle = Math.atan2(rightHand.y - neck.y, rightHand.x - neck.x);
    drawPart(
      sprites.arm,
      (neck.x + rightHand.x) * 0.5,
      (neck.y + rightHand.y) * 0.5 - ((neck.z + rightHand.z) * 0.5) * lift,
      raAngle,
      0.38,
      0.22,
    );

    // Head (drawn on top, oriented along neck -> head)
    const headAngle = Math.atan2(head.y - neck.y, head.x - neck.x) + Math.PI * 0.5;
    drawPart(
      sprites.head,
      head.x,
      head.y - head.z * lift,
      headAngle,
      0.72,
      0.6,
    );

    ctx.restore();
  }

  private drawDefender(
    ctx: CanvasRenderingContext2D,
    def: DefenderState,
    isLocal: boolean,
    now: number,
  ): void {
    const r = def.radius;
    const isMumei = def.heroId === 'mumei';
    const speed = Math.hypot(def.vx, def.vy);
    const moving = speed > 0.35;
    const invulnFlash = def.invulnTimer > 0 && Math.floor(now / 45) % 2 === 0;
    const spriteSet = isMumei
      ? isLocal
        ? this.atlas.mumeiDefender
        : this.atlas.mumeiAllyDefender
      : isLocal
        ? this.atlas.localDefender
        : this.atlas.allyDefender;
    const flipX = Math.cos(def.facingAngle) < -0.15;

    // Ground shadow
    ctx.fillStyle = 'rgba(0, 0, 0, 0.36)';
    ctx.beginPath();
    ctx.ellipse(def.x, def.y + 0.08, r * 1.15, r * 0.65, 0, 0, Math.PI * 2);
    ctx.fill();

    // Rind Guard green/pink block aura
    if (!def.downed && def.block > 0) {
      ctx.save();
      ctx.strokeStyle = '#34d399';
      ctx.lineWidth = 0.09;
      ctx.beginPath();
      ctx.ellipse(def.x, def.y + 0.04, r * 1.55, r * 0.92, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.strokeStyle = 'rgba(244, 114, 182, 0.65)';
      ctx.lineWidth = 0.05;
      ctx.beginPath();
      ctx.ellipse(def.x, def.y + 0.04, r * 1.72, r * 1.05, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    // CRUEL SUN wind-up ground target ring
    if (isMumei && !def.downed && def.ultWindupTimer > 0) {
      const progress = clamp(
        1 - def.ultWindupTimer / Math.max(0.01, MUMEI_CONFIG.cruelSun.windupDuration),
        0,
        1,
      );
      const rad = MUMEI_CONFIG.cruelSun.radius;
      ctx.save();
      ctx.fillStyle = 'rgba(251, 191, 36, 0.14)';
      ctx.beginPath();
      ctx.arc(def.ultTargetX, def.ultTargetY, rad, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#fbbf24';
      ctx.lineWidth = 0.12;
      ctx.setLineDash([0.4, 0.25]);
      ctx.beginPath();
      ctx.arc(def.ultTargetX, def.ultTargetY, rad, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = 'rgba(249, 115, 22, 0.26)';
      ctx.beginPath();
      ctx.arc(def.ultTargetX, def.ultTargetY, rad * progress, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    const swordPose = this.swordPhysics.getSwordPose(def.id);
    const stumbling = def.flawStumbleTimer > 0;
    const bobY = def.downed || stumbling ? 0 : swordPose ? swordPose.bobY : Math.sin(now * 0.005) * 0.03;

    // Choose animation frame
    let frame: HTMLCanvasElement;
    if (def.downed) {
      frame = spriteSet.downed;
    } else if (moving && !stumbling) {
      const idx = Math.floor(now / 110) % spriteSet.walk.length;
      frame = spriteSet.walk[idx];
    } else {
      const idx = Math.floor(now / 420) % spriteSet.idle.length;
      frame = spriteSet.idle[idx];
    }

    const aspect = frame.height > 0 ? frame.width / frame.height : 0.725;
    const spriteH = def.downed ? 1.12 : 1.62;
    const spriteW = spriteH * aspect;

    // Draw Guardian Tales chibi knight / Mumei sprite anchored at feet (def.x, def.y + 0.14)
    ctx.save();
    ctx.imageSmoothingEnabled = false;
    ctx.translate(def.x, def.y + 0.14 + bobY);
    if (stumbling) {
      ctx.scale(flipX ? -1.12 : 1.12, 0.78);
    } else if (flipX) {
      ctx.scale(-1, 1);
    }
    if (invulnFlash) {
      ctx.globalAlpha = 0.65;
    }
    ctx.drawImage(frame, -spriteW * 0.5, -spriteH + 0.06, spriteW, spriteH);
    ctx.restore();

    // Cartoon soot puffs & FLAW tag on Weak in the Knees
    if (stumbling && !def.downed) {
      ctx.save();
      ctx.fillStyle = 'rgba(71, 85, 105, 0.75)';
      ctx.beginPath();
      ctx.arc(def.x - 0.36, def.y - 0.45, 0.16, 0, Math.PI * 2);
      ctx.arc(def.x + 0.32, def.y - 0.72, 0.13, 0, Math.PI * 2);
      ctx.arc(def.x + 0.08, def.y - 1.02, 0.11, 0, Math.PI * 2);
      ctx.fill();
      this.drawWorldPillLabel(ctx, def.x, def.y - 2.28, 'FLAW', '#c084fc', '#f3e8ff');
      ctx.restore();
    }

    // Miniature rising sun overhead during CRUEL SUN wind-up
    if (isMumei && !def.downed && def.ultWindupTimer > 0) {
      const progress = clamp(
        1 - def.ultWindupTimer / Math.max(0.01, MUMEI_CONFIG.cruelSun.windupDuration),
        0,
        1,
      );
      const sunR = 0.42 + progress * 0.42;
      const sunY = def.y - 2.05 - progress * 0.45;
      ctx.save();
      ctx.fillStyle = 'rgba(249, 115, 22, 0.45)';
      ctx.beginPath();
      ctx.arc(def.x, sunY, sunR * 1.45, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#fb923c';
      ctx.beginPath();
      ctx.arc(def.x, sunY, sunR * 1.15, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#fef08a';
      ctx.beginPath();
      ctx.arc(def.x, sunY, sunR * 0.72, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    if (!def.downed) {
      const activeAngle = swordPose ? swordPose.angle : def.facingAngle;
      const recoil = swordPose ? swordPose.recoil : 0;

      // Tapered blade smear trail during physics sword swings (batched save/restore)
      if (swordPose && swordPose.trail.length >= 2) {
        const trailColor = isMumei
          ? def.swingStep === 0
            ? '251, 146, 60'
            : '253, 224, 71'
          : def.swordTier === 3
            ? '255, 110, 82'
            : def.swordTier === 2
              ? '250, 214, 90'
              : '236, 244, 255';
        const widthBase = isMumei ? 0.3 : def.swordTier === 3 ? 0.34 : def.swordTier === 2 ? 0.24 : 0.16;
        ctx.save();
        ctx.lineCap = 'round';
        for (let i = 0; i < swordPose.trail.length - 1; i++) {
          const p0 = swordPose.trail[i];
          const p1 = swordPose.trail[i + 1];
          ctx.strokeStyle = `rgba(${trailColor}, ${p0.alpha * 0.72})`;
          ctx.lineWidth = widthBase * p0.alpha;
          ctx.beginPath();
          ctx.moveTo(p0.x, p0.y);
          ctx.lineTo(p1.x, p1.y);
          ctx.stroke();
        }
        ctx.restore();
      }

      // Physics-driven tiered pixel sword (or Mumei's golden-orange solar greatsword)
      const sword = isMumei ? this.atlas.mumeiSolarSword : this.atlas.swords[def.swordTier];
      const worldPerPx = sword.worldLength / Math.max(1, sword.width - sword.pivotX);
      const drawW = sword.width * worldPerPx;
      const drawH = sword.height * worldPerPx;
      const pivotWorldX = sword.pivotX * worldPerPx;
      const pivotWorldY = sword.pivotY * worldPerPx;

      const handOffsetX = Math.cos(activeAngle) * (0.28 - recoil);
      const handOffsetY = Math.sin(activeAngle) * (0.28 - recoil);

      ctx.save();
      ctx.imageSmoothingEnabled = false;
      ctx.translate(def.x + handOffsetX, def.y - 0.38 + bobY + handOffsetY);
      ctx.rotate(activeAngle);
      ctx.drawImage(sword.canvas, -pivotWorldX, -pivotWorldY, drawW, drawH);
      ctx.restore();

      // Persistent high-contrast overhead HP bar (green >50%, amber 30-50%, pulsing red <=30%)
      const hpRatio = clamp(def.hp / Math.max(1, def.maxHp), 0, 1);
      const hpColor =
        hpRatio > 0.5
          ? '#22c55e'
          : hpRatio > 0.3
            ? '#f59e0b'
            : Math.sin(now * 0.015) > 0
              ? '#ef4444'
              : '#fca5a5';
      ctx.fillStyle = 'rgba(2, 6, 23, 0.96)';
      ctx.fillRect(def.x - 0.62, def.y - 1.77, 1.24, 0.22);
      ctx.strokeStyle = isLocal ? '#f8fafc' : '#94a3b8';
      ctx.lineWidth = 0.03;
      ctx.strokeRect(def.x - 0.62, def.y - 1.77, 1.24, 0.22);
      ctx.fillStyle = hpColor;
      ctx.fillRect(def.x - 0.58, def.y - 1.73, 1.16 * hpRatio, 0.14);

      // Inline teal BLK shield overlay & compact text pill
      if (def.block > 0) {
        const blkRatio = clamp(def.block / Math.max(1, MUMEI_CONFIG.dashBlock), 0, 1);
        ctx.fillStyle = '#2dd4bf';
        ctx.fillRect(def.x - 0.58, def.y - 1.84, 1.16 * blkRatio, 0.07);
        this.drawWorldPillLabel(ctx, def.x, def.y - 2.34, `BLK ${Math.ceil(def.block)}`, '#2dd4bf', '#ccfbf1');
      }
    } else {
      // Downed revive progress ring
      ctx.save();
      ctx.strokeStyle = 'rgba(248, 113, 113, 0.6)';
      ctx.lineWidth = 0.08;
      ctx.beginPath();
      ctx.arc(def.x, def.y, 1.5, 0, Math.PI * 2);
      ctx.stroke();

      if (def.reviveProgress > 0) {
        const revRatio = clamp(def.reviveProgress / 2.5, 0, 1);
        ctx.strokeStyle = '#34d399';
        ctx.lineWidth = 0.14;
        ctx.beginPath();
        ctx.arc(def.x, def.y, 1.5, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * revRatio);
        ctx.stroke();
      }

      ctx.fillStyle = '#fca5a5';
      ctx.font = 'bold 0.38px ui-sans-serif, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(`DOWN ${def.respawnTimer.toFixed(1)}s`, def.x, def.y - 0.9);
      ctx.restore();
    }

    // Player name tag
    ctx.fillStyle = def.connected ? '#e2e8f0' : '#94a3b8';
    ctx.font = '600 0.34px ui-sans-serif, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.fillText(def.connected ? def.name : `${def.name} (DC)`, def.x, def.y - (def.downed ? 1.25 : 1.94));
  }

  private drawZombie(ctx: CanvasRenderingContext2D, z: ZombieState, now: number): void {
    const r = z.radius;
    const staggered = z.staggerTimer > 0;
    const hitFlashing = now < (this.zombieHitFlashUntil.get(z.id) ?? 0);
    const spriteSet = z.frenzied ? this.atlas.zombieFrenzied : this.atlas.zombieNormal;
    const frameIdx = Math.floor(now / 220 + z.x * 2) % spriteSet.walk.length;
    const frame = spriteSet.walk[Math.abs(frameIdx)];
    const flipX = Math.cos(z.facingAngle) < -0.15;
    const shakeX = staggered ? Math.sin(now * 0.08) * 0.06 : hitFlashing ? Math.sin(now * 0.18) * 0.04 : 0;

    // Ground shadow
    ctx.fillStyle = 'rgba(0, 0, 0, 0.34)';
    ctx.beginPath();
    ctx.ellipse(z.x, z.y + 0.07, r * 1.1, r * 0.62, 0, 0, Math.PI * 2);
    ctx.fill();

    // Frenzied subtle aura ring at feet
    if (z.frenzied) {
      ctx.save();
      ctx.strokeStyle = 'rgba(244, 114, 182, 0.65)';
      ctx.lineWidth = 0.07;
      ctx.beginPath();
      ctx.ellipse(z.x, z.y + 0.06, r * 1.28, r * 0.75, 0, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }

    const spriteH = 1.48;
    const spriteW = spriteH * (frame.height > 0 ? frame.width / frame.height : 0.737);
    const shambleTilt = staggered ? -0.18 : Math.sin(now * 0.008 + z.y) * 0.06;

    ctx.save();
    ctx.imageSmoothingEnabled = false;
    ctx.translate(z.x + shakeX, z.y + 0.14);
    ctx.rotate(shambleTilt);
    if (flipX) {
      ctx.scale(-1, 1);
    }
    ctx.drawImage(frame, -spriteW * 0.5, -spriteH + 0.06, spriteW, spriteH);
    if (hitFlashing) {
      ctx.globalAlpha = 0.72;
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(-spriteW * 0.36, -spriteH * 0.9, spriteW * 0.72, spriteH * 0.84);
    } else if (staggered) {
      ctx.globalAlpha = 0.45;
      ctx.fillStyle = '#fef08a';
      ctx.fillRect(-spriteW * 0.32, -spriteH * 0.85, spriteW * 0.64, spriteH * 0.78);
    } else if (z.scorchStacks > 0 && Math.floor(now / 120) % 2 === 0) {
      ctx.globalAlpha = 0.25;
      ctx.fillStyle = '#f97316';
      ctx.fillRect(-spriteW * 0.32, -spriteH * 0.82, spriteW * 0.64, spriteH * 0.74);
    }
    ctx.restore();

    if (z.hp < z.maxHp) {
      this.drawWorldBar(ctx, z.x - 0.45, z.y - 1.52, 0.9, 0.12, z.hp / z.maxHp, '#ef4444');
    }

    // Crisp text status pills for MRK and SCR (zero Unicode emojis)
    if (z.markStacks > 0 || z.scorchStacks > 0) {
      const yBadge = z.y - (z.hp < z.maxHp ? 1.82 : 1.66);
      if (z.markStacks > 0 && z.scorchStacks > 0) {
        this.drawWorldPillLabel(
          ctx,
          z.x,
          yBadge,
          `MRK ${z.markStacks} | SCR ${z.scorchStacks}`,
          '#fbbf24',
          '#fef08a',
        );
      } else if (z.markStacks > 0) {
        this.drawWorldPillLabel(ctx, z.x, yBadge, `MRK ${z.markStacks}`, '#38bdf8', '#e0f2fe');
      } else {
        this.drawWorldPillLabel(ctx, z.x, yBadge, `SCR ${z.scorchStacks}`, '#fb923c', '#ffedd5');
      }
    }
  }

  private drawEvents(ctx: CanvasRenderingContext2D, snap: MatchSnapshot): void {
    for (let i = 0; i < snap.events.length; i++) {
      const ev = snap.events[i];
      if (ev.kind === 'SLASH') {
        const halfRad = ((ev.coneDeg * Math.PI) / 180) * 0.5;
        const alpha = clamp(ev.ttl / (ev.isSolarCleave ? 0.24 : 0.18), 0, 1);
        const color = ev.isSolarCleave
          ? `rgba(249, 115, 22, ${0.34 * alpha})`
          : ev.heroId === 'mumei'
            ? `rgba(52, 211, 153, ${0.22 * alpha})`
            : ev.tier === 3
              ? `rgba(251, 146, 60, ${0.24 * alpha})`
              : ev.tier === 2
                ? `rgba(250, 204, 21, ${0.21 * alpha})`
                : `rgba(226, 232, 240, ${0.18 * alpha})`;
        const rimColor = ev.isSolarCleave
          ? `rgba(254, 240, 138, ${0.98 * alpha})`
          : ev.heroId === 'mumei'
            ? `rgba(244, 114, 182, ${0.9 * alpha})`
            : ev.tier === 3
              ? `rgba(255, 237, 213, ${0.95 * alpha})`
              : ev.tier === 2
                ? `rgba(254, 240, 138, ${0.92 * alpha})`
                : `rgba(248, 250, 252, ${0.9 * alpha})`;

        ctx.save();
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.moveTo(ev.x, ev.y - 0.35);
        ctx.arc(ev.x, ev.y - 0.35, ev.reach, ev.angle - halfRad, ev.angle + halfRad);
        ctx.closePath();
        ctx.fill();

        // Crisp outer crescent stroke for readable mobile swing feedback
        ctx.strokeStyle = rimColor;
        ctx.lineWidth = (ev.isSolarCleave ? 0.18 : ev.tier === 3 ? 0.14 : ev.tier === 2 ? 0.1 : 0.08) * alpha;
        ctx.lineCap = 'round';
        ctx.beginPath();
        ctx.arc(ev.x, ev.y - 0.35, ev.reach * 0.96, ev.angle - halfRad, ev.angle + halfRad);
        ctx.stroke();
        ctx.restore();
      } else if (ev.kind === 'EXPLOSION') {
        const progress = clamp(1 - ev.ttl / 0.3, 0, 1);
        const alpha = 1 - progress;
        ctx.save();
        ctx.fillStyle = `rgba(251, 146, 60, ${0.45 * alpha})`;
        ctx.beginPath();
        ctx.arc(ev.x, ev.y, ev.radius * (0.45 + 0.55 * progress), 0, Math.PI * 2);
        ctx.fill();

        ctx.strokeStyle = `rgba(254, 240, 138, ${0.9 * alpha})`;
        ctx.lineWidth = 0.16 * alpha;
        ctx.beginPath();
        ctx.arc(ev.x, ev.y, ev.radius * (0.3 + 0.7 * progress), 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      } else if (ev.kind === 'CRUEL_SUN_RESULT') {
        const progress = clamp(1 - ev.ttl / 1.4, 0, 1);
        const alpha = clamp(1 - progress, 0, 1);
        ctx.save();
        if (ev.success) {
          ctx.fillStyle = `rgba(251, 146, 60, ${0.42 * alpha})`;
          ctx.beginPath();
          ctx.arc(ev.x, ev.y, ev.radius * (0.45 + 0.55 * Math.min(1, progress * 2.2)), 0, Math.PI * 2);
          ctx.fill();

          ctx.strokeStyle = `rgba(254, 240, 138, ${0.95 * alpha})`;
          ctx.lineWidth = 0.24 * alpha;
          ctx.beginPath();
          ctx.arc(ev.x, ev.y, ev.radius * (0.3 + 0.7 * Math.min(1, progress * 2.0)), 0, Math.PI * 2);
          ctx.stroke();
        } else {
          // Comic soot puff cloud for nat1 / oops
          ctx.fillStyle = `rgba(71, 85, 105, ${0.65 * alpha})`;
          for (let k = 0; k < 6; k++) {
            const ang = (k / 6) * Math.PI * 2;
            const dist = 0.6 + progress * 1.4;
            ctx.beginPath();
            ctx.arc(
              ev.x + Math.cos(ang) * dist,
              ev.y + Math.sin(ang) * dist * 0.7,
              0.45 + (k % 2) * 0.16,
              0,
              Math.PI * 2,
            );
            ctx.fill();
          }
        }
        const tagBorder = ev.bracket === 'nat20' ? '#fef08a' : ev.success ? '#fb923c' : '#c084fc';
        const tagText = ev.bracket === 'nat20' ? '#fef08a' : ev.success ? '#ffedd5' : '#f3e8ff';
        this.drawWorldPillLabel(
          ctx,
          ev.x,
          ev.y - 1.5 - progress * 0.8,
          `D20: ${ev.roll} [${ev.bracket.toUpperCase()}]`,
          tagBorder,
          tagText,
        );
        ctx.restore();
      } else if (ev.kind === 'INTERCEPT') {
        const alpha = clamp(ev.ttl / 0.35, 0, 1);
        ctx.save();
        ctx.strokeStyle = `rgba(52, 211, 153, ${0.95 * alpha})`;
        ctx.lineWidth = 0.18 * alpha;
        ctx.beginPath();
        ctx.moveTo(ev.fromX, ev.fromY - 0.35);
        ctx.lineTo(ev.toX, ev.toY - 0.35);
        ctx.stroke();
        ctx.restore();
      } else if (ev.kind === 'STATUS_POP') {
        const progress = clamp(1 - ev.ttl / 0.55, 0, 1);
        const alpha = clamp(1 - progress, 0, 1);
        const border =
          ev.tone === 'GOLD'
            ? '#fbbf24'
            : ev.tone === 'GREEN'
              ? '#34d399'
              : ev.tone === 'PURPLE'
                ? '#c084fc'
                : ev.tone === 'RED'
                  ? '#f87171'
                  : '#94a3b8';
        ctx.save();
        ctx.globalAlpha = alpha;
        this.drawWorldPillLabel(ctx, ev.x, ev.y - progress * 0.55, ev.label, border, '#f8fafc');
        ctx.restore();
      } else if (ev.kind === 'TRACER') {
        const alpha = clamp(ev.ttl / 0.14, 0, 1);
        ctx.save();
        ctx.strokeStyle = `rgba(56, 189, 248, ${alpha})`;
        ctx.lineWidth = 0.1;
        ctx.beginPath();
        ctx.moveTo(ev.fromX, ev.fromY - 0.35);
        ctx.lineTo(ev.toX, ev.toY - 0.3);
        ctx.stroke();
        ctx.restore();
      }
    }
  }

  private drawWorldBar(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    ratio: number,
    color: string,
  ): void {
    const r = clamp(ratio, 0, 1);
    ctx.fillStyle = 'rgba(15, 23, 42, 0.85)';
    ctx.fillRect(x, y, w, h);
    ctx.fillStyle = color;
    ctx.fillRect(x + 0.03, y + 0.03, Math.max(0, (w - 0.06) * r), h - 0.06);
  }

  /** Draw directional Keep indicator safely clamped clear of HUD, joystick, and action dock. */
  private drawOffscreenKeepArrow(
    ctx: CanvasRenderingContext2D,
    snap: MatchSnapshot,
    overlay: RenderOverlayState,
    width: number,
    height: number,
  ): void {
    const keepScreen = this.worldToScreen(KEEP_CENTER_X, KEEP_CENTER_Y);
    const insets = getHudSafeInsets(width, height, overlay.localRole);
    const ind = clampIndicatorToSafeViewport(keepScreen.x, keepScreen.y, width, height, insets);
    if (!ind.visible) return;

    const hpPct = Math.ceil((snap.keep.hp / Math.max(1, snap.keep.maxHp)) * 100);
    const distTiles = Math.round(Math.hypot(KEEP_CENTER_X - this.camX, KEEP_CENTER_Y - this.camY));
    const accent = hpPct <= 30 ? '#ef4444' : '#38bdf8';

    ctx.save();
    ctx.translate(ind.x, ind.y);

    // Arrow chevron pointing toward Keep
    ctx.save();
    ctx.translate(0, -10);
    ctx.rotate(ind.angle);
    ctx.fillStyle = accent;
    ctx.strokeStyle = '#0f172a';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(13, 0);
    ctx.lineTo(-9, -8);
    ctx.lineTo(-4, 0);
    ctx.lineTo(-9, 8);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();

    // Label pill cleanly inside safe bounds
    ctx.fillStyle = 'rgba(15, 23, 42, 0.9)';
    ctx.strokeStyle = accent;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.roundRect(-42, 3, 84, 21, 6);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#f8fafc';
    ctx.font = '700 10.5px ui-sans-serif, system-ui, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(`KEEP ${hpPct}% · ${distTiles}m`, 0, 13.5);
    ctx.restore();
  }
}
