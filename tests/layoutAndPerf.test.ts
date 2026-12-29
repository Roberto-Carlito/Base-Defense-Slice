import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  clampIndicatorToSafeViewport,
  getHudSafeInsets,
  isCompactViewport,
  type ScreenRect,
} from '../src/client/layout.js';

function overlaps(a: ScreenRect, b: ScreenRect): boolean {
  return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
}

describe('Responsive Layout, Safe Margins & Renderer Perf Guards', () => {
  it('layout.ts has ZERO React, Canvas, or DOM imports', () => {
    const content = fs.readFileSync(path.resolve(process.cwd(), 'src/client/layout.ts'), 'utf8');
    expect(content).not.toMatch(/from\s+['"]react/);
    expect(content).not.toMatch(/\b(window|document|HTMLCanvasElement|CanvasRenderingContext2D)\b/);
  });

  it('clamps off-screen Keep indicator clear of top/bottom HUD and control docks across 360x780, 390x844, and 1280x720', () => {
    const viewports = [
      { w: 360, h: 780, compact: true },
      { w: 390, h: 844, compact: true },
      { w: 1280, h: 720, compact: false },
    ];
    const offscreenTargets = [
      { tx: -400, ty: 400 },
      { tx: 1800, ty: 400 },
      { tx: 180, ty: -300 },
      { tx: 180, ty: 1400 },
      { tx: 20, ty: 1200 },
      { tx: 1200, ty: 1200 },
      { tx: 5, ty: 900 },
      { tx: 355, ty: 900 },
    ];

    for (const vp of viewports) {
      expect(isCompactViewport(vp.w)).toBe(vp.compact);
      const insets = getHudSafeInsets(vp.w, vp.h, 'DEFENDER');

      for (const { tx, ty } of offscreenTargets) {
        const res = clampIndicatorToSafeViewport(tx, ty, vp.w, vp.h, insets);
        expect(res.visible).toBe(true);
        const pillRect: ScreenRect = {
          x: res.x - 46,
          y: res.y - 26,
          w: 92,
          h: 52,
        };
        expect(pillRect.x).toBeGreaterThanOrEqual(insets.left - 0.5);
        expect(pillRect.x + pillRect.w).toBeLessThanOrEqual(vp.w - insets.right + 0.5);
        expect(pillRect.y).toBeGreaterThanOrEqual(insets.top - 0.5);
        expect(pillRect.y + pillRect.h).toBeLessThanOrEqual(vp.h - insets.bottom + 0.5);

        for (const ex of insets.excludedRects) {
          expect(overlaps(pillRect, ex)).toBe(false);
        }
      }

      // Target centered in play field hides the off-screen arrow
      const centered = clampIndicatorToSafeViewport(vp.w * 0.5, vp.h * 0.5, vp.w, vp.h, insets);
      expect(centered.visible).toBe(false);
    }
  });

  it('renderer.ts has zero shadowBlur and caches floor and vignette canvases outside render()', () => {
    const rendererSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/client/renderer.ts'), 'utf8');
    expect(rendererSrc).not.toMatch(/shadowBlur/);
    expect(rendererSrc).toMatch(/bakeArenaFloorCanvas/);
    expect(rendererSrc).toMatch(/ensureVignetteCanvas/);
    expect(rendererSrc).toMatch(/resetTransientEffects/);
    const gradMatches = rendererSrc.match(/createRadialGradient|createLinearGradient/g) ?? [];
    expect(gradMatches.length).toBe(1); // Only inside ensureVignetteCanvas()
  });
});
