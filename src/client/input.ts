import {
  type DeployableKind,
  type DirectorCastKind,
  type PlayerRole,
} from '../shared/contracts.js';
import type { GameRenderer } from './renderer.js';

export interface JoystickVisualState {
  active: boolean;
  originX: number;
  originY: number;
  knobX: number;
  knobY: number;
}

export interface InputCallbacks {
  getRole: () => PlayerRole;
  getSelectedBuild: () => DeployableKind | null;
  setSelectedBuild: (kind: DeployableKind | null) => void;
  getSelectedCast: () => DirectorCastKind | null;
  setSelectedCast: (cast: DirectorCastKind | null) => void;
  onMoveAim: (moveX: number, moveY: number, aimAngle: number, manualAim: boolean, manualAttack: boolean) => void;
  onDash: () => void;
  onBuild: (kind: DeployableKind, tileX: number, tileY: number) => void;
  onDirectorCast: (cast: DirectorCastKind, x: number, y: number) => void;
  onZoomChange: (zoom: number) => void;
  onPointerWorldMove: (wx: number, wy: number, active: boolean) => void;
  onJoystickChange: (joy: JoystickVisualState) => void;
}

const JOYSTICK_MAX_RADIUS = 54;

/**
 * Mobile-first virtual joystick + pinch zoom + action buttons controller,
 * with full Desktop WASD / Space / mouse aim / scroll wheel fallback.
 */
export class InputController {
  private canvas: HTMLCanvasElement;
  private renderer: GameRenderer;
  private cb: InputCallbacks;

  private keys = new Set<string>();
  private mouseDown = false;
  private manualAim = false;
  private aimAngle = 0;
  private pointerScreenX = 0;
  private pointerScreenY = 0;

  // Touch joystick & pinch zoom state
  private activePointers = new Map<number, { x: number; y: number; type: string }>();
  private joystickPointerId: number | null = null;
  private joyOriginX = 0;
  private joyOriginY = 0;
  private joyVecX = 0;
  private joyVecY = 0;
  private lastPinchDist: number | null = null;

  private tickHandle: ReturnType<typeof setInterval> | null = null;

  constructor(canvas: HTMLCanvasElement, renderer: GameRenderer, callbacks: InputCallbacks) {
    this.canvas = canvas;
    this.renderer = renderer;
    this.cb = callbacks;
  }

  public attach(): void {
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    this.canvas.addEventListener('wheel', this.onWheel, { passive: false });
    this.canvas.addEventListener('pointerdown', this.onPointerDown);
    window.addEventListener('pointermove', this.onPointerMove);
    window.addEventListener('pointerup', this.onPointerUp);
    window.addEventListener('pointercancel', this.onPointerUp);
    this.canvas.addEventListener('contextmenu', this.onContextMenu);

    // Emit movement/aim commands at 20 Hz to match simulation tick rate
    this.tickHandle = setInterval(this.onInputTick, 50);
  }

  public detach(): void {
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    this.canvas.removeEventListener('wheel', this.onWheel);
    this.canvas.removeEventListener('pointerdown', this.onPointerDown);
    window.removeEventListener('pointermove', this.onPointerMove);
    window.removeEventListener('pointerup', this.onPointerUp);
    window.removeEventListener('pointercancel', this.onPointerUp);
    this.canvas.removeEventListener('contextmenu', this.onContextMenu);

    if (this.tickHandle) {
      clearInterval(this.tickHandle);
      this.tickHandle = null;
    }
  }

  private onContextMenu = (e: MouseEvent): void => {
    e.preventDefault();
    if (this.cb.getSelectedBuild()) {
      this.cb.setSelectedBuild(null);
    }
  };

  private onKeyDown = (e: KeyboardEvent): void => {
    const tag = (e.target as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA') return;

    const code = e.code;
    this.keys.add(code);

    const role = this.cb.getRole();
    if (role === 'DEFENDER') {
      if (code === 'Space') {
        e.preventDefault();
        this.cb.onDash();
      } else if (code === 'Digit1') {
        this.cb.setSelectedBuild(this.cb.getSelectedBuild() === 'BARRICADE' ? null : 'BARRICADE');
      } else if (code === 'Digit2') {
        this.cb.setSelectedBuild(this.cb.getSelectedBuild() === 'BARREL' ? null : 'BARREL');
      } else if (code === 'Digit3') {
        this.cb.setSelectedBuild(this.cb.getSelectedBuild() === 'TURRET' ? null : 'TURRET');
      } else if (code === 'Escape') {
        this.cb.setSelectedBuild(null);
      }
    } else {
      if (code === 'Digit1') this.cb.setSelectedCast('SINGLE');
      else if (code === 'Digit2') this.cb.setSelectedCast('PACK_5');
      else if (code === 'Digit3') this.cb.setSelectedCast('HORDE_12');
      else if (code === 'Digit4') this.cb.setSelectedCast('FRENZY');
    }
  };

  private onKeyUp = (e: KeyboardEvent): void => {
    this.keys.delete(e.code);
  };

  private onWheel = (e: WheelEvent): void => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.09 : 1 / 1.09;
    const z = this.renderer.adjustZoom(factor);
    this.cb.onZoomChange(z);
  };

  private onPointerDown = (e: PointerEvent): void => {
    this.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType });

    // Two-finger pinch zoom on touch devices
    if (this.activePointers.size === 2) {
      const pts = Array.from(this.activePointers.values());
      this.lastPinchDist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      this.clearJoystick();
      return;
    }

    const world = this.renderer.screenToWorld(e.clientX, e.clientY);
    this.cb.onPointerWorldMove(world.x, world.y, true);

    const role = this.cb.getRole();

    if (e.pointerType === 'mouse') {
      if (e.button === 2) {
        this.cb.setSelectedBuild(null);
        return;
      }
      if (e.button !== 0) return;

      if (role === 'DIRECTOR') {
        const cast = this.cb.getSelectedCast();
        if (cast) {
          this.cb.onDirectorCast(cast, world.x, world.y);
        }
        return;
      }

      const buildKind = this.cb.getSelectedBuild();
      if (buildKind) {
        this.cb.onBuild(buildKind, Math.floor(world.x), Math.floor(world.y));
        return;
      }

      this.mouseDown = true;
      this.manualAim = true;
      this.pointerScreenX = e.clientX;
      this.pointerScreenY = e.clientY;
      this.updateDesktopAimAngle();
      return;
    }

    // Touch input handling
    if (role === 'DIRECTOR') {
      const cast = this.cb.getSelectedCast();
      if (cast) {
        this.cb.onDirectorCast(cast, world.x, world.y);
      }
      return;
    }

    // If a deployable is selected on mobile, tapping the arena places it
    const buildKind = this.cb.getSelectedBuild();
    if (buildKind) {
      this.cb.onBuild(buildKind, Math.floor(world.x), Math.floor(world.y));
      this.cb.setSelectedBuild(null);
      return;
    }

    // Left half of screen activates the virtual joystick
    if (e.clientX <= window.innerWidth * 0.55 && this.joystickPointerId === null) {
      this.joystickPointerId = e.pointerId;
      this.joyOriginX = e.clientX;
      this.joyOriginY = e.clientY;
      this.joyVecX = 0;
      this.joyVecY = 0;
      this.manualAim = false;
      this.cb.onJoystickChange({
        active: true,
        originX: this.joyOriginX,
        originY: this.joyOriginY,
        knobX: this.joyOriginX,
        knobY: this.joyOriginY,
      });
    }
  };

  private onPointerMove = (e: PointerEvent): void => {
    if (this.activePointers.has(e.pointerId)) {
      this.activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY, type: e.pointerType });
    }

    // Pinch zoom update
    if (this.activePointers.size === 2 && this.lastPinchDist !== null) {
      const pts = Array.from(this.activePointers.values());
      const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      if (this.lastPinchDist > 10 && dist > 10) {
        const z = this.renderer.adjustZoom(dist / this.lastPinchDist);
        this.cb.onZoomChange(z);
      }
      this.lastPinchDist = dist;
      return;
    }

    if (e.pointerType === 'mouse') {
      this.pointerScreenX = e.clientX;
      this.pointerScreenY = e.clientY;
      const world = this.renderer.screenToWorld(e.clientX, e.clientY);
      this.cb.onPointerWorldMove(world.x, world.y, true);
      if (this.cb.getRole() === 'DEFENDER') {
        this.manualAim = true;
        this.updateDesktopAimAngle();
      }
      return;
    }

    if (e.pointerId === this.joystickPointerId) {
      const dx = e.clientX - this.joyOriginX;
      const dy = e.clientY - this.joyOriginY;
      const len = Math.hypot(dx, dy);
      const clampedLen = Math.min(len, JOYSTICK_MAX_RADIUS);
      const nx = len > 1e-3 ? dx / len : 0;
      const ny = len > 1e-3 ? dy / len : 0;
      const mag = clampedLen / JOYSTICK_MAX_RADIUS;

      this.joyVecX = nx * mag;
      this.joyVecY = ny * mag;

      this.cb.onJoystickChange({
        active: true,
        originX: this.joyOriginX,
        originY: this.joyOriginY,
        knobX: this.joyOriginX + nx * clampedLen,
        knobY: this.joyOriginY + ny * clampedLen,
      });
    }
  };

  private onPointerUp = (e: PointerEvent): void => {
    this.activePointers.delete(e.pointerId);
    if (this.activePointers.size < 2) {
      this.lastPinchDist = null;
    }

    if (e.pointerType === 'mouse' && e.button === 0) {
      this.mouseDown = false;
    }

    if (e.pointerId === this.joystickPointerId) {
      this.clearJoystick();
    }
  };

  private clearJoystick(): void {
    this.joystickPointerId = null;
    this.joyVecX = 0;
    this.joyVecY = 0;
    this.cb.onJoystickChange({
      active: false,
      originX: 0,
      originY: 0,
      knobX: 0,
      knobY: 0,
    });
  }

  private updateDesktopAimAngle(): void {
    const rect = this.canvas.getBoundingClientRect();
    const cx = rect.left + rect.width * 0.5;
    const cy = rect.top + rect.height * 0.5;
    this.aimAngle = Math.atan2(this.pointerScreenY - cy, this.pointerScreenX - cx);
  }

  private onInputTick = (): void => {
    let kbX = 0;
    let kbY = 0;
    if (this.keys.has('KeyW') || this.keys.has('ArrowUp')) kbY -= 1;
    if (this.keys.has('KeyS') || this.keys.has('ArrowDown')) kbY += 1;
    if (this.keys.has('KeyA') || this.keys.has('ArrowLeft')) kbX -= 1;
    if (this.keys.has('KeyD') || this.keys.has('ArrowRight')) kbX += 1;

    const kbLen = Math.hypot(kbX, kbY);
    if (kbLen > 0) {
      kbX /= kbLen;
      kbY /= kbLen;
    }

    const moveX = Math.abs(this.joyVecX) > 0.05 || Math.abs(this.joyVecY) > 0.05 ? this.joyVecX : kbX;
    const moveY = Math.abs(this.joyVecX) > 0.05 || Math.abs(this.joyVecY) > 0.05 ? this.joyVecY : kbY;

    if (this.cb.getRole() === 'DIRECTOR') {
      // WASD / arrows pan the Director camera
      if (Math.abs(moveX) > 0.01 || Math.abs(moveY) > 0.01) {
        this.renderer.panCamera(moveX * 0.65, moveY * 0.65);
      }
      return;
    }

    if (this.manualAim) {
      this.updateDesktopAimAngle();
    }

    this.cb.onMoveAim(moveX, moveY, this.aimAngle, this.manualAim, this.mouseDown);
  };
}
