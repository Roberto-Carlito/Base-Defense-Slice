import {
  type DeployableKind,
  type DirectorCastKind,
  type PlayerRole,
} from '../shared/contracts.js';
import type { GameRenderer } from './renderer.js';

export interface JoystickVisualState {
  active: boolean;
  offsetX: number; // knob pixel offset relative to anchored joystick base center
  offsetY: number;
}

export interface InputCallbacks {
  getRole: () => PlayerRole;
  getSelectedBuild: () => DeployableKind | null;
  setSelectedBuild: (kind: DeployableKind | null) => void;
  getSelectedCast: () => DirectorCastKind | null;
  setSelectedCast: (cast: DirectorCastKind | null) => void;
  onMove: (moveX: number, moveY: number) => void;
  onDesktopAim: (moveX: number, moveY: number, aimAngle: number, manualAttack: boolean) => void;
  onDash: () => void;
  onSwing: (aimAngle?: number, manualAim?: boolean) => void;
  onUlt: () => void;
  onBuild: (kind: DeployableKind, tileX: number, tileY: number, keepPlacementOpen: boolean) => void;
  onDirectorCast: (cast: DirectorCastKind, x: number, y: number) => void;
  onZoomChange: (zoom: number) => void;
  onPointerWorldMove: (wx: number, wy: number, active: boolean) => void;
  onJoystickChange: (joy: JoystickVisualState) => void;
}

export const JOYSTICK_MAX_RADIUS = 50;
const JOYSTICK_DEADZONE_FRAC = 0.12; // 12% inner deadzone
const JOYSTICK_FULL_SPEED_FRAC = 0.75; // full speed reached at 75% stick radius
const CONTROL_DOCK_PADDING_PX = 14;

function clamp(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

/**
 * Mobile-first multi-touch isolated input controller:
 * - Anchored bottom-left virtual joystick tracked exclusively by `joystickPointerId`.
 * - Independent `DEF_MOVE`, `DEF_DASH`, `DEF_SWING` intents (never drop movement on button tap).
 * - Two-finger canvas pinch zoom strictly excludes `joystickPointerId`.
 * - Desktop WASD / Space / mouse aim / scroll wheel fallback.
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

  // Strictly isolated joystick pointer state
  private joystickPointerId: number | null = null;
  private joyBaseCenterX = 0;
  private joyBaseCenterY = 0;
  private joyVecX = 0;
  private joyVecY = 0;

  // Canvas-only non-joystick touch pointers for pinch zoom
  private canvasTouchPointers = new Map<number, { x: number; y: number }>();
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
    window.addEventListener('blur', this.onWindowReset);
    document.addEventListener('visibilitychange', this.onVisibilityChange);
    this.canvas.addEventListener('wheel', this.onWheel, { passive: false });
    this.canvas.addEventListener('pointerdown', this.onCanvasPointerDown);
    window.addEventListener('pointermove', this.onWindowPointerMove);
    window.addEventListener('pointerup', this.onWindowPointerUp);
    window.addEventListener('pointercancel', this.onWindowPointerUp);
    this.canvas.addEventListener('contextmenu', this.onContextMenu);

    // Emit movement intents at 20 Hz to match simulation tick rate
    this.tickHandle = setInterval(this.onInputTick, 50);
  }

  public detach(): void {
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    window.removeEventListener('blur', this.onWindowReset);
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    this.canvas.removeEventListener('wheel', this.onWheel);
    this.canvas.removeEventListener('pointerdown', this.onCanvasPointerDown);
    window.removeEventListener('pointermove', this.onWindowPointerMove);
    window.removeEventListener('pointerup', this.onWindowPointerUp);
    window.removeEventListener('pointercancel', this.onWindowPointerUp);
    this.canvas.removeEventListener('contextmenu', this.onContextMenu);

    if (this.tickHandle) {
      clearInterval(this.tickHandle);
      this.tickHandle = null;
    }
  }

  /** Clear all held pointers/keys on blur, visibility change, restart, or leave. */
  public resetAllInputs(): void {
    this.joystickPointerId = null;
    this.joyVecX = 0;
    this.joyVecY = 0;
    this.canvasTouchPointers.clear();
    this.lastPinchDist = null;
    this.keys.clear();
    this.mouseDown = false;
    this.cb.onJoystickChange({ active: false, offsetX: 0, offsetY: 0 });
    this.emitMoveNow();
  }

  /** Called by the anchored bottom-left joystick pad's `onPointerDown`. */
  public startJoystick(pointerId: number, clientX: number, clientY: number, padRect: DOMRect): void {
    // Ignore secondary touches on the pad if joystick is already owned by another finger
    if (this.joystickPointerId !== null && this.joystickPointerId !== pointerId) {
      return;
    }
    this.joystickPointerId = pointerId;
    this.joyBaseCenterX = padRect.left + padRect.width * 0.5;
    this.joyBaseCenterY = padRect.top + padRect.height * 0.5;
    this.manualAim = false;
    this.updateJoystickFromClientPos(clientX, clientY);
  }

  /** Called on `pointermove` when `pointerId === joystickPointerId`. */
  public moveJoystick(pointerId: number, clientX: number, clientY: number): void {
    if (pointerId !== this.joystickPointerId) return;
    this.updateJoystickFromClientPos(clientX, clientY);
  }

  /** Called on `lostpointercapture` to avoid stuck movement when OS steals touch. */
  public lostJoystickCapture(pointerId: number): void {
    this.endJoystick(pointerId);
  }

  /** Called on `pointerup` / `pointercancel` when `pointerId === joystickPointerId`. */
  public endJoystick(pointerId: number): void {
    if (pointerId !== this.joystickPointerId) return;
    this.joystickPointerId = null;
    this.joyVecX = 0;
    this.joyVecY = 0;
    this.cb.onJoystickChange({ active: false, offsetX: 0, offsetY: 0 });
    // Immediately emit stop so defender velocity snaps to (0, 0) on release tick
    this.emitMoveNow();
  }

  private onWindowReset = (): void => {
    this.resetAllInputs();
  };

  private onVisibilityChange = (): void => {
    this.resetAllInputs();
  };

  private updateJoystickFromClientPos(clientX: number, clientY: number): void {
    const dx = clientX - this.joyBaseCenterX;
    const dy = clientY - this.joyBaseCenterY;
    const len = Math.hypot(dx, dy);
    const clampedLen = Math.min(len, JOYSTICK_MAX_RADIUS);
    const nx = len > 1e-4 ? dx / len : 0;
    const ny = len > 1e-4 ? dy / len : 0;

    // Visual knob offset stays inside the anchored pad ring
    const offsetX = nx * clampedLen;
    const offsetY = ny * clampedLen;

    // 12% inner deadzone, full speed cleanly reached at 75% stick radius
    const normDist = len / JOYSTICK_MAX_RADIUS;
    if (normDist <= JOYSTICK_DEADZONE_FRAC) {
      this.joyVecX = 0;
      this.joyVecY = 0;
    } else {
      const mag = clamp(
        (normDist - JOYSTICK_DEADZONE_FRAC) / (JOYSTICK_FULL_SPEED_FRAC - JOYSTICK_DEADZONE_FRAC),
        0,
        1,
      );
      this.joyVecX = nx * mag;
      this.joyVecY = ny * mag;
    }

    this.cb.onJoystickChange({ active: true, offsetX, offsetY });
    this.emitMoveNow();
  }

  private getCurrentMoveVector(): { moveX: number; moveY: number } {
    if (this.joystickPointerId !== null) {
      return { moveX: this.joyVecX, moveY: this.joyVecY };
    }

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
    return { moveX: kbX, moveY: kbY };
  }

  private emitMoveNow(): void {
    const { moveX, moveY } = this.getCurrentMoveVector();
    if (this.cb.getRole() === 'DIRECTOR') {
      return;
    }
    if (this.manualAim) {
      this.updateDesktopAimAngle();
      this.cb.onDesktopAim(moveX, moveY, this.aimAngle, this.mouseDown);
    } else {
      this.cb.onMove(moveX, moveY);
    }
  }

  private isInsideControlSafeZone(clientX: number, clientY: number): boolean {
    const el = document.elementFromPoint(clientX, clientY);
    if (el && el.closest('[data-hud-zone="true"]')) {
      return true;
    }

    const docks = document.querySelectorAll('[data-control-dock="true"]');
    for (let i = 0; i < docks.length; i++) {
      const r = docks[i].getBoundingClientRect();
      if (
        clientX >= r.left - CONTROL_DOCK_PADDING_PX &&
        clientX <= r.right + CONTROL_DOCK_PADDING_PX &&
        clientY >= r.top - CONTROL_DOCK_PADDING_PX &&
        clientY <= r.bottom + CONTROL_DOCK_PADDING_PX
      ) {
        return true;
      }
    }
    return false;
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
    const wasDown = this.keys.has(code);
    this.keys.add(code);

    const role = this.cb.getRole();
    if (role === 'DEFENDER') {
      if (code === 'Space') {
        e.preventDefault();
        this.cb.onDash();
      } else if (code === 'KeyQ' || code === 'KeyE' || code === 'KeyR') {
        e.preventDefault();
        this.cb.onUlt();
      } else if (code === 'Digit1') {
        this.cb.setSelectedBuild(this.cb.getSelectedBuild() === 'BARRICADE' ? null : 'BARRICADE');
      } else if (code === 'Digit2') {
        this.cb.setSelectedBuild(this.cb.getSelectedBuild() === 'BARREL' ? null : 'BARREL');
      } else if (code === 'Digit3') {
        this.cb.setSelectedBuild(this.cb.getSelectedBuild() === 'TURRET' ? null : 'TURRET');
      } else if (code === 'Escape') {
        this.cb.setSelectedBuild(null);
      } else if (!wasDown && (code === 'KeyW' || code === 'KeyA' || code === 'KeyS' || code === 'KeyD' || code.startsWith('Arrow'))) {
        this.emitMoveNow();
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
    const code = e.code;
    if (
      this.cb.getRole() === 'DEFENDER' &&
      (code === 'KeyW' || code === 'KeyA' || code === 'KeyS' || code === 'KeyD' || code.startsWith('Arrow'))
    ) {
      // Immediately emit updated/zero velocity on key release tick
      this.emitMoveNow();
    }
  };

  private onWheel = (e: WheelEvent): void => {
    e.preventDefault();
    const factor = e.deltaY < 0 ? 1.09 : 1 / 1.09;
    const z = this.renderer.adjustZoom(factor);
    this.cb.onZoomChange(z);
  };

  private onCanvasPointerDown = (e: PointerEvent): void => {
    // Never steal or affect an active joystick touch
    if (e.pointerId === this.joystickPointerId) return;

    // Ignore taps landing inside HUD or expanded control dock safe zones
    if (this.isInsideControlSafeZone(e.clientX, e.clientY)) return;

    const world = this.renderer.screenToWorld(e.clientX, e.clientY);
    const role = this.cb.getRole();

    if (e.pointerType === 'mouse') {
      this.cb.onPointerWorldMove(world.x, world.y, true);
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
        this.cb.onBuild(buildKind, Math.floor(world.x), Math.floor(world.y), e.shiftKey);
        return;
      }

      this.mouseDown = true;
      this.manualAim = true;
      this.pointerScreenX = e.clientX;
      this.pointerScreenY = e.clientY;
      this.updateDesktopAimAngle();
      this.cb.onSwing(this.aimAngle, true);
      return;
    }

    // Touch on canvas (separate from anchored joystick & buttons)
    this.canvasTouchPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });

    // Two-finger pinch zoom strictly uses non-joystick canvas touches
    if (this.canvasTouchPointers.size === 2) {
      const pts = Array.from(this.canvasTouchPointers.values());
      this.lastPinchDist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      return;
    }

    if (role === 'DIRECTOR') {
      const cast = this.cb.getSelectedCast();
      if (cast) {
        this.cb.onDirectorCast(cast, world.x, world.y);
      }
      return;
    }

    // Mobile build mode: tapping map outside safe zones places 1 item and clears touch ghost preview
    const buildKind = this.cb.getSelectedBuild();
    if (buildKind) {
      this.cb.onPointerWorldMove(world.x, world.y, false);
      this.cb.onBuild(buildKind, Math.floor(world.x), Math.floor(world.y), false);
    }
  };

  private onWindowPointerMove = (e: PointerEvent): void => {
    // Joystick pad captures its own pointerId and invokes moveJoystick directly
    if (e.pointerId === this.joystickPointerId) {
      return;
    }

    // Canvas touch pinch zoom
    if (this.canvasTouchPointers.has(e.pointerId)) {
      this.canvasTouchPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this.canvasTouchPointers.size === 2 && this.lastPinchDist !== null) {
        const pts = Array.from(this.canvasTouchPointers.values());
        const dist = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
        if (this.lastPinchDist > 10 && dist > 10) {
          const z = this.renderer.adjustZoom(dist / this.lastPinchDist);
          this.cb.onZoomChange(z);
        }
        this.lastPinchDist = dist;
      }
      return;
    }

    // Desktop mouse aim hover
    if (e.pointerType === 'mouse') {
      this.pointerScreenX = e.clientX;
      this.pointerScreenY = e.clientY;
      const world = this.renderer.screenToWorld(e.clientX, e.clientY);
      this.cb.onPointerWorldMove(world.x, world.y, !this.isInsideControlSafeZone(e.clientX, e.clientY));
      if (this.cb.getRole() === 'DEFENDER') {
        this.manualAim = true;
        this.updateDesktopAimAngle();
      }
    }
  };

  private onWindowPointerUp = (e: PointerEvent): void => {
    if (e.pointerId === this.joystickPointerId) {
      this.endJoystick(e.pointerId);
      return;
    }

    if (this.canvasTouchPointers.has(e.pointerId)) {
      this.canvasTouchPointers.delete(e.pointerId);
      if (this.canvasTouchPointers.size < 2) {
        this.lastPinchDist = null;
      }
    }

    if (e.pointerType === 'mouse' && e.button === 0) {
      this.mouseDown = false;
    }
  };

  private updateDesktopAimAngle(): void {
    const rect = this.canvas.getBoundingClientRect();
    const cx = rect.left + rect.width * 0.5;
    const cy = rect.top + rect.height * 0.5;
    this.aimAngle = Math.atan2(this.pointerScreenY - cy, this.pointerScreenX - cx);
  }

  private onInputTick = (): void => {
    const { moveX, moveY } = this.getCurrentMoveVector();

    if (this.cb.getRole() === 'DIRECTOR') {
      if (Math.abs(moveX) > 0.01 || Math.abs(moveY) > 0.01) {
        this.renderer.panCamera(moveX * 0.65, moveY * 0.65);
      }
      return;
    }

    this.emitMoveNow();
  };
}
