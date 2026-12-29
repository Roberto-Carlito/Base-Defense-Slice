// Procedural Guardian Tales-style 2D chibi pixel sprite atlas.
// All sprites are baked once into offscreen canvases (no external image fetches).

import type { SwordTier } from '../shared/contracts.js';

export interface SwordSprite {
  canvas: HTMLCanvasElement;
  pivotX: number; // px from left edge to grip pivot
  pivotY: number; // px from top edge to grip pivot
  worldLength: number; // rendered world length in tiles (excluding grip behind pivot)
  width: number;
  height: number;
}

export interface DefenderSpriteSet {
  idle: HTMLCanvasElement[]; // 2 frames
  walk: HTMLCanvasElement[]; // 4 frames
  downed: HTMLCanvasElement;
}

export interface ZombieSpriteSet {
  walk: HTMLCanvasElement[]; // 2 frames
  head: HTMLCanvasElement;
  torso: HTMLCanvasElement;
  arm: HTMLCanvasElement;
  leg: HTMLCanvasElement;
}

export interface SpriteAtlas {
  localDefender: DefenderSpriteSet;
  allyDefender: DefenderSpriteSet;
  swords: Record<SwordTier, SwordSprite>;
  zombieNormal: ZombieSpriteSet;
  zombieFrenzied: ZombieSpriteSet;
}

function bakePixelGrid(grid: string[], palette: Record<string, string>): HTMLCanvasElement {
  const height = grid.length;
  const width = grid[0]?.length ?? 1;
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) return canvas;

  for (let y = 0; y < height; y++) {
    const row = grid[y];
    for (let x = 0; x < row.length; x++) {
      const ch = row[x];
      if (ch === '.' || ch === ' ') continue;
      const color = palette[ch];
      if (!color) continue;
      ctx.fillStyle = color;
      ctx.fillRect(x, y, 1, 1);
    }
  }
  return canvas;
}

// ============================================================================
// GUARDIAN TALES CHIBI DEFENDER (16 x 20 pixel grid, ~1:1 head-to-body ratio)
// Palette keys:
//   o = dark outline (#281c2e)
//   h = hair mid, H = hair highlight, d = hair shadow, t = dark tuft/crown
//   s = skin mid, S = skin shade, b = blush
//   e = eye iris, E = eye deep, w = eye white specular
//   m = armor light silver, M = armor shadow, c = coat/accent mid, C = coat dark
//   g = gold trim/buckle, l = leather/boots, L = boot dark
// ============================================================================

const LOCAL_DEFENDER_PALETTE: Record<string, string> = {
  o: '#281c2e',
  t: '#3f2222',
  d: '#7f2418',
  h: '#cf3e21',
  H: '#f57c3a',
  s: '#f7d2be',
  S: '#d9a38c',
  b: '#eb8c84',
  e: '#c8342b',
  E: '#5c141d',
  w: '#fff8f2',
  m: '#dde4f0',
  M: '#8f9db3',
  c: '#c92f2f',
  C: '#7b1c24',
  g: '#f0c050',
  l: '#5a382c',
  L: '#36211e',
};

const ALLY_DEFENDER_PALETTE: Record<string, string> = {
  o: '#1f2336',
  t: '#2c3d59',
  d: '#4f6d94',
  h: '#9ec2e6',
  H: '#e6f4ff',
  s: '#f8d7c5',
  S: '#dba892',
  b: '#eda0a8',
  e: '#1ea896',
  E: '#114d4f',
  w: '#ffffff',
  m: '#eef2f7',
  M: '#99a8bd',
  c: '#25967f',
  C: '#165a52',
  g: '#f2c96b',
  l: '#4e3b38',
  L: '#2c2020',
};

// Shared 16x20 chibi knight head (rows 0..11) + modular bodies for idle/walk
const DEFENDER_HEAD_OPEN = [
  '.....oottoo.....',
  '...oohtttthoo...',
  '..oHhthhhhhdho..',
  '.oHHhhhhhhhhddo.',
  '.ohHhhdhhhddhho.',
  'oohhdhHhhhdhhddo',
  'odhhdssssssdhddo',
  '.odhsEoossEsdho.',
  '..ohsEwwssEwsdo.',
  '..oossesSSseoso.',
  '...oSbssssbsSo..',
  '....oSssssSSo...',
];

const DEFENDER_HEAD_BLINK = [
  '.....oottoo.....',
  '...oohtttthoo...',
  '..oHhthhhhhdho..',
  '.oHHhhhhhhhhddo.',
  '.ohHhhdhhhddhho.',
  'oohhdhHhhhdhhddo',
  'odhhdssssssdhddo',
  '.odhssssssssdho.',
  '..ohsoossssosdo.',
  '..oossSSSSssoso.',
  '...oSbssssbsSo..',
  '....oSssssSSo...',
];

// Slight 1px bounce head for idle frame 2
const DEFENDER_HEAD_BOB = [
  '................',
  '.....oottoo.....',
  '...oohtttthoo...',
  '..oHhthhhhhdho..',
  '.oHHhhhhhhhhddo.',
  '.ohHhhdhhhddhho.',
  'oohhdhHhhhdhhddo',
  'odhhdssssssdhddo',
  '.odhssssssssdho.',
  '..ohsoossssosdo.',
  '..oossSSSSssoso.',
  '...oSbssssbsSo..',
];

const BODY_IDLE: string[] = [
  '...oomgcccgmo...',
  '..omMmcmmmcmMo..',
  '..osMmcCmcCMso..',
  '...oomcCmCmoo...',
  '...ooCccCcCoo...',
  '....olLooLlo....',
  '....oLLooLLo....',
  '.....oooooo.....',
];

const BODY_IDLE_BOB: string[] = [
  '....oSssssSSo...',
  '...oomgcccgmo...',
  '..omMmcmmmcmMo..',
  '..osMmcCmcCMso..',
  '...oomcCmCmoo...',
  '...ooCccCcCoo...',
  '....olLooLlo....',
  '.....oo..oo.....',
];

const BODY_WALK_0: string[] = [
  '...oomgcccgmo...',
  '..omMmcmmmcmMo..',
  '..osMmcCmcCMso..',
  '...oomcCmCmoo...',
  '...ooCccCcCoo...',
  '...ollL..oLLo...',
  '...oLLo...ooo...',
  '....oo..........',
];

const BODY_WALK_1: string[] = [
  '...oomgcccgmo...',
  '..omMmcmmmcmMo..',
  '..osMmcCmcCMso..',
  '...oomcCmCmoo...',
  '...ooCccCcCoo...',
  '....olLooLlo....',
  '....oLLooLLo....',
  '.....oo..oo.....',
];

const BODY_WALK_2: string[] = [
  '...oomgcccgmo...',
  '..omMmcmmmcmMo..',
  '..osMmcCmcCMso..',
  '...oomcCmCmoo...',
  '...ooCccCcCoo...',
  '...oLLo..oLlo...',
  '...ooo...oLLo...',
  '..........oo....',
];

const BODY_WALK_3: string[] = [
  '...oomgcccgmo...',
  '..omMmcmmmcmMo..',
  '..osMmcCmcCMso..',
  '...oomcCmCmoo...',
  '...ooCccCcCoo...',
  '....oLlo.olLo...',
  '....oLLo.oLLo...',
  '.....oo...oo....',
];

const DEFENDER_DOWNED_GRID: string[] = [
  '................',
  '................',
  '................',
  '................',
  '................',
  '................',
  '................',
  '..ooottoo.......',
  '.ohhtttthooo....',
  'oHHhhhhhddmooo..',
  'ohdsssssdmMcCco.',
  'ohssEssEsmmcCclo',
  '.oSsbssbSMmCcLLo',
  '..ooooooooooooo.',
  '................',
  '................',
];

function buildDefenderSet(palette: Record<string, string>): DefenderSpriteSet {
  // Keep unused blink grid referenced if needed later; use bob+blink on idle[1]
  void DEFENDER_HEAD_BLINK;
  return {
    idle: [
      bakePixelGrid([...DEFENDER_HEAD_OPEN, ...BODY_IDLE], palette),
      bakePixelGrid([...DEFENDER_HEAD_BOB, ...BODY_IDLE_BOB], palette),
    ],
    walk: [
      bakePixelGrid([...DEFENDER_HEAD_OPEN, ...BODY_WALK_0], palette),
      bakePixelGrid([...DEFENDER_HEAD_OPEN, ...BODY_WALK_1], palette),
      bakePixelGrid([...DEFENDER_HEAD_OPEN, ...BODY_WALK_2], palette),
      bakePixelGrid([...DEFENDER_HEAD_OPEN, ...BODY_WALK_3], palette),
    ],
    downed: bakePixelGrid(DEFENDER_DOWNED_GRID, palette),
  };
}

// ============================================================================
// TIERED PIXEL SWORDS (oriented pointing right +X; rotated around pivot)
// ============================================================================

const SWORD_T1_GRID = [
  '......o................',
  '..oo..ogooo............',
  '.opgllgwwmwooooooooo...',
  '.opgllgmmmmmmmmmmmmwo..',
  '..oo..ogddddddddmmmo...',
  '......o..oooooooooo....',
  '.......................',
];

const SWORD_T1_PALETTE: Record<string, string> = {
  o: '#221c28',
  p: '#d99e46',
  g: '#b87638',
  l: '#633c2e',
  w: '#f8fafc',
  m: '#cbd5e1',
  d: '#7f8ea6',
};

const SWORD_T2_GRID = [
  '.......oo....................',
  '.....ooggo...................',
  '..oo.oGggGooooooooooooooo....',
  '.orgllgGwwwwwwwwwwwwwwwwmwo..',
  '.orgllgGmmwwggggggggmmmmmmwo.',
  '.orgllgGddddddddddddddddmdo..',
  '..oo.oGggGooooooooooooooo....',
  '.....ooggo...................',
  '.......oo....................',
];

const SWORD_T2_PALETTE: Record<string, string> = {
  o: '#231b2b',
  r: '#e11d48',
  l: '#4f2c27',
  g: '#f5b83d',
  G: '#b8761d',
  w: '#fffef5',
  m: '#dbe6f5',
  d: '#7a8da8',
};

const SWORD_T3_GRID = [
  '.........ooo.......................',
  '.......ooGggo......................',
  '......oGggkggooo..ooo..ooo..oo.....',
  '..oo..oGgwwwmmmmooommooommoomwo....',
  '.orGllggGwwrrggggrrgggrrgggmmmwo...',
  '.orGllggGwwMMrrrrrrrrrrrrrMMMMmwo..',
  '.orGllggGdddddMMMMMMMMMMMMdddddmo..',
  '..oo..oGgdddmmmmooommooommoomdo....',
  '......oGggkggooo..ooo..ooo..oo.....',
  '.......ooGggo......................',
  '.........ooo.......................',
];

const SWORD_T3_PALETTE: Record<string, string> = {
  o: '#1a1222',
  r: '#ff4d4d',
  k: '#7c1a30',
  g: '#ffd166',
  G: '#b87c24',
  l: '#3b242c',
  w: '#fff6eb',
  m: '#d8cfe8',
  M: '#5c4b75',
  d: '#382c4d',
};

function buildSwordSprites(): Record<SwordTier, SwordSprite> {
  const s1 = bakePixelGrid(SWORD_T1_GRID, SWORD_T1_PALETTE);
  const s2 = bakePixelGrid(SWORD_T2_GRID, SWORD_T2_PALETTE);
  const s3 = bakePixelGrid(SWORD_T3_GRID, SWORD_T3_PALETTE);
  return {
    1: { canvas: s1, pivotX: 6, pivotY: 3.5, worldLength: 1.55, width: s1.width, height: s1.height },
    2: { canvas: s2, pivotX: 7, pivotY: 4.5, worldLength: 2.0, width: s2.width, height: s2.height },
    3: { canvas: s3, pivotX: 8, pivotY: 5.5, worldLength: 2.45, width: s3.width, height: s3.height },
  };
}

// ============================================================================
// COMMON ZOMBIE CHIBI SPRITES (14 x 18) + ARTICULATED RAGDOLL LIMB SPRITES
// ============================================================================

const ZOMBIE_NORMAL_PALETTE: Record<string, string> = {
  o: '#221c29',
  k: '#3d5e28',
  s: '#8bbf57',
  S: '#64943a',
  h: '#b4e07e',
  e: '#fde047',
  E: '#3f2c1f',
  b: '#8c2d3e',
  c: '#6e5a49',
  C: '#473930',
  p: '#495266',
  P: '#2e3442',
};

const ZOMBIE_FRENZIED_PALETTE: Record<string, string> = {
  o: '#1f1021',
  k: '#6b1c36',
  s: '#d94862',
  S: '#9e2640',
  h: '#ff8da3',
  e: '#f0abfc',
  E: '#2e0b1a',
  b: '#5c0f22',
  c: '#5b344d',
  C: '#381e30',
  p: '#3f2b4a',
  P: '#23162b',
};

const ZOMBIE_WALK_0 = [
  '....oooooo....',
  '..ookhssskoo..',
  '.okhsssssssko.',
  '.osssSsssSsko.',
  'oossEEsssEEsso',
  'osssEesssEess.',
  'osSSssbbbsSSo.',
  '.oSSsEbEbESS..',
  '..oSSssssSSo..',
  '...oooooooo...',
  '..oocCccCcCo..',
  '.osoccbcccCoo.',
  '.oSoocCccCco..',
  '..ooocpPcpco..',
  '...oPp..oPPo..',
  '...oPP...ooo..',
  '....oo........',
  '..............',
];

const ZOMBIE_WALK_1 = [
  '....oooooo....',
  '..ookhssskoo..',
  '.okhsssssssko.',
  '.osssSsssSsko.',
  'oossEEsssEEsso',
  'osssEesssEess.',
  'osSSssbbbsSSo.',
  '.oSSsEbEbESS..',
  '..oSSssssSSo..',
  '...oooooooo...',
  '..oocCccCcCo..',
  '..oCccbcccCso.',
  '..oocCccCcoSo.',
  '...oocpPcpco..',
  '...oPP..oPp...',
  '...ooo..oPPo..',
  '.........oo...',
  '..............',
];

const ZOMBIE_HEAD_GRID = [
  '...oooooo...',
  '.ookhssskoo.',
  'okhsssssssko',
  'osssSsssSsko',
  'ossEEsssEEso',
  'ossEesssEeso',
  'oSSssbbbsSSo',
  '.oSSsEbEbES.',
  '..oSSsssSSo.',
  '...ooooooo..',
];

const ZOMBIE_TORSO_GRID = [
  '.oooooo.',
  'ocCccCco',
  'occbbcco',
  'ocCccCco',
  'oCpPPpCo',
  '.oooooo.',
];

const ZOMBIE_ARM_GRID = [
  '.oooo..',
  'ocssSo.',
  'ocSSso.',
  '.oooo..',
];

const ZOMBIE_LEG_GRID = [
  '.ooo.',
  'opPpo',
  'oPPpo',
  'oPPo.',
  '.oo..',
];

function buildZombieSet(palette: Record<string, string>): ZombieSpriteSet {
  return {
    walk: [bakePixelGrid(ZOMBIE_WALK_0, palette), bakePixelGrid(ZOMBIE_WALK_1, palette)],
    head: bakePixelGrid(ZOMBIE_HEAD_GRID, palette),
    torso: bakePixelGrid(ZOMBIE_TORSO_GRID, palette),
    arm: bakePixelGrid(ZOMBIE_ARM_GRID, palette),
    leg: bakePixelGrid(ZOMBIE_LEG_GRID, palette),
  };
}

export function createSpriteAtlas(): SpriteAtlas {
  return {
    localDefender: buildDefenderSet(LOCAL_DEFENDER_PALETTE),
    allyDefender: buildDefenderSet(ALLY_DEFENDER_PALETTE),
    swords: buildSwordSprites(),
    zombieNormal: buildZombieSet(ZOMBIE_NORMAL_PALETTE),
    zombieFrenzied: buildZombieSet(ZOMBIE_FRENZIED_PALETTE),
  };
}
