// Pure responsive viewport layout & safe-area indicator math.
// ZERO React, Canvas, or DOM dependencies so Vitest can verify 360x780, 390x844, and 1280x720.

import type { PlayerRole } from '../shared/contracts.js';

export interface ScreenRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface HudSafeInsets {
  top: number;
  bottom: number;
  left: number;
  right: number;
  excludedRects: ScreenRect[];
}

export function isCompactViewport(width: number): boolean {
  return width < 700;
}

/** Compute HUD safe margins & excluded control rectangles for portrait mobile and desktop. */
export function getHudSafeInsets(width: number, height: number, role: PlayerRole): HudSafeInsets {
  const compact = isCompactViewport(width);

  if (compact) {
    // Portrait phone layout (360px-699px):
    // Top 2-row header occupies ~84px; bottom full-width status bar occupies ~48px.
    const top = 88;
    const bottom = 52;
    const excludedRects: ScreenRect[] = [];

    if (role === 'DEFENDER') {
      // Anchored joystick on bottom-left above status bar (112x112 + padding)
      excludedRects.push({
        x: 0,
        y: height - 172,
        w: 138,
        h: 132,
      });
      // Right action dock (CRUEL SUN + SWING/DASH + 3 build cards)
      excludedRects.push({
        x: width - 220,
        y: height - 204,
        w: 220,
        h: 164,
      });
    } else {
      // Director cast dock at bottom-right
      excludedRects.push({
        x: 0,
        y: height - 108,
        w: width,
        h: 108,
      });
    }

    return { top, bottom, left: 16, right: 16, excludedRects };
  }

  // Wide landscape / desktop (>= 700px)
  const top = width >= 920 ? 54 : 84;
  const bottom = 24;
  const excludedRects: ScreenRect[] = [];

  if (role === 'DEFENDER') {
    // Left joystick + status pills
    excludedRects.push({
      x: 0,
      y: height - 226,
      w: 170,
      h: 226,
    });
    // Right action/build dock (including CRUEL SUN pill)
    excludedRects.push({
      x: width - 270,
      y: height - 196,
      w: 270,
      h: 196,
    });
  } else {
    excludedRects.push({
      x: width - 360,
      y: height - 110,
      w: 360,
      h: 110,
    });
  }

  return { top, bottom, left: 24, right: 24, excludedRects };
}

function rectsOverlap(a: ScreenRect, b: ScreenRect): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

/**
 * Clamp an off-screen directional indicator inside safe play bounds while pushing it clear
 * of excluded joystick / action dock rects so KEEP % never renders under thumbs or HUD.
 */
export function clampIndicatorToSafeViewport(
  targetScreenX: number,
  targetScreenY: number,
  width: number,
  height: number,
  insets: HudSafeInsets,
  pillHalfW = 46,
  pillHalfH = 26,
): { visible: boolean; x: number; y: number; angle: number } {
  const minX = insets.left + pillHalfW;
  const maxX = Math.max(minX, width - insets.right - pillHalfW);
  const minY = insets.top + pillHalfH;
  const maxY = Math.max(minY, height - insets.bottom - pillHalfH);

  // If the target already lies inside the visible viewport margin, hide the edge arrow
  const isInside =
    targetScreenX >= insets.left + 12 &&
    targetScreenX <= width - insets.right - 12 &&
    targetScreenY >= insets.top + 12 &&
    targetScreenY <= height - insets.bottom - 12;

  if (isInside) {
    return { visible: false, x: targetScreenX, y: targetScreenY, angle: 0 };
  }

  const cx = width * 0.5;
  const cy = (insets.top + (height - insets.bottom)) * 0.5;
  const dx = targetScreenX - cx;
  const dy = targetScreenY - cy;
  const angle = Math.atan2(dy, dx);

  const halfW = Math.max(1, (maxX - minX) * 0.5);
  const halfH = Math.max(1, (maxY - minY) * 0.5);
  const boxCenterX = (minX + maxX) * 0.5;
  const boxCenterY = (minY + maxY) * 0.5;

  const scaleX = Math.abs(dx) > 1e-4 ? halfW / Math.abs(dx) : Number.POSITIVE_INFINITY;
  const scaleY = Math.abs(dy) > 1e-4 ? halfH / Math.abs(dy) : Number.POSITIVE_INFINITY;
  const t = Math.min(scaleX, scaleY);

  let x = Math.max(minX, Math.min(maxX, boxCenterX + dx * t));
  let y = Math.max(minY, Math.min(maxY, boxCenterY + dy * t));

  // Push pill cleanly above any excluded bottom joystick / action dock rect it touches
  for (let pass = 0; pass < 2; pass++) {
    const pillRect: ScreenRect = {
      x: x - pillHalfW,
      y: y - pillHalfH,
      w: pillHalfW * 2,
      h: pillHalfH * 2,
    };
    for (const ex of insets.excludedRects) {
      if (rectsOverlap(pillRect, ex)) {
        const pushAboveY = ex.y - pillHalfH - 8;
        if (pushAboveY >= minY) {
          y = pushAboveY;
        } else if (x < width * 0.5) {
          x = Math.min(maxX, ex.x + ex.w + pillHalfW + 8);
        } else {
          x = Math.max(minX, ex.x - pillHalfW - 8);
        }
        pillRect.x = x - pillHalfW;
        pillRect.y = y - pillHalfH;
      }
    }
  }

  return { visible: true, x, y, angle };
}
