import { describe, expect, it } from 'vitest';
import { toGray } from '../src/core/cbz.ts';
import { runChecks } from '../src/core/checks.ts';
import { config } from '../src/core/config.ts';
import { creditPanels } from '../src/core/credits.ts';
import type { LineReading } from '../src/core/detect/reader.ts';
import { analyzeDetail, type DetailMap } from '../src/core/interest.ts';
import { analyzeCells, analyzeRows } from '../src/core/rows.ts';
import { buildPanels, segment } from '../src/core/segment.ts';
import { planShots, type ShotInput } from '../src/core/shots.ts';
import {
  analyzeWindowVisuals,
  detectSystemWindows,
  findWindowFrame,
  isSystemStatNoiseLine,
  scoreSystemText,
} from '../src/core/system-windows.ts';
import { analyzeText, buildBlocks } from '../src/core/text.ts';
import type { Detection, PageInfo, Panel, Rect, Strip, SystemWindow, TextBlock, TextLine } from '../src/core/types.ts';

const W = 800;

function makeStrip(height: number, bg: [number, number, number] = [255, 255, 255]): Strip {
  const rgb = new Uint8Array(W * height * 3);
  for (let i = 0; i < W * height; i++) {
    rgb[i * 3] = bg[0];
    rgb[i * 3 + 1] = bg[1];
    rgb[i * 3 + 2] = bg[2];
  }
  return {
    width: W,
    height,
    rgb,
    gray: toGray(rgb, W * height),
    pages: [{ index: 1, file: '1.jpg', y0: 0, y1: height, width: W }],
    skipped: [],
  };
}

function syncGray(strip: Strip): void {
  strip.gray.set(toGray(strip.rgb, strip.width * strip.height));
}

function fillRect(strip: Strip, r: Rect, color: [number, number, number]): void {
  const { width, height, rgb } = strip;
  for (let y = Math.max(0, r.y0); y < Math.min(height, r.y1); y++) {
    for (let x = Math.max(0, r.x0); x < Math.min(width, r.x1); x++) {
      const i = (y * width + x) * 3;
      rgb[i] = color[0];
      rgb[i + 1] = color[1];
      rgb[i + 2] = color[2];
    }
  }
}

function fillNoisyRect(strip: Strip, r: Rect, base: [number, number, number], amp = 60): void {
  const { width, height, rgb } = strip;
  let seed = 13;
  const rand = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for (let y = Math.max(0, r.y0); y < Math.min(height, r.y1); y++) {
    for (let x = Math.max(0, r.x0); x < Math.min(width, r.x1); x++) {
      const d = (rand() - 0.5) * 2 * amp;
      const i = (y * width + x) * 3;
      rgb[i] = Math.max(0, Math.min(255, Math.round(base[0] + d)));
      rgb[i + 1] = Math.max(0, Math.min(255, Math.round(base[1] + d)));
      rgb[i + 2] = Math.max(0, Math.min(255, Math.round(base[2] + d)));
    }
  }
}

function drawBorder(strip: Strip, r: Rect, color: [number, number, number], thickness = 3): void {
  fillRect(strip, { x0: r.x0, y0: r.y0, x1: r.x1, y1: r.y0 + thickness }, color);
  fillRect(strip, { x0: r.x0, y0: r.y1 - thickness, x1: r.x1, y1: r.y1 }, color);
  fillRect(strip, { x0: r.x0, y0: r.y0, x1: r.x0 + thickness, y1: r.y1 }, color);
  fillRect(strip, { x0: r.x1 - thickness, y0: r.y0, x1: r.x1, y1: r.y1 }, color);
}

function drawOvalBalloon(strip: Strip, r: Rect, fill: [number, number, number] = [255, 255, 255], outline: [number, number, number] = [20, 20, 20]): void {
  const cx = (r.x0 + r.x1) / 2;
  const cy = (r.y0 + r.y1) / 2;
  const rx = (r.x1 - r.x0) / 2;
  const ry = (r.y1 - r.y0) / 2;
  for (let y = r.y0; y < r.y1; y++) {
    for (let x = r.x0; x < r.x1; x++) {
      const d = ((x - cx) / rx) ** 2 + ((y - cy) / ry) ** 2;
      if (d <= 1.0) {
        const c = d >= 0.9 ? outline : fill;
        const i = (y * strip.width + x) * 3;
        strip.rgb[i] = c[0];
        strip.rgb[i + 1] = c[1];
        strip.rgb[i + 2] = c[2];
      }
    }
  }
}

/** Paint synthetic glyph strokes inside a line rect so ink/bg stats look realistic. */
function drawTextInk(strip: Strip, r: Rect, color: [number, number, number]): void {
  const mx = Math.max(4, Math.round(0.15 * (r.x1 - r.x0)));
  const my = Math.max(4, Math.round(0.25 * (r.y1 - r.y0)));
  for (let y = r.y0 + my; y < r.y1 - my; y++) {
    for (let x = r.x0 + mx; x < r.x1 - mx; x++) {
      if ((x - r.x0) % 6 < 2) {
        const i = (y * strip.width + x) * 3;
        strip.rgb[i] = color[0];
        strip.rgb[i + 1] = color[1];
        strip.rgb[i + 2] = color[2];
      }
    }
  }
}

function makeLine(read: string, rect: Rect, extra: Partial<TextLine> = {}): TextLine {
  return {
    ...rect,
    score: 0.92,
    kind: 'text',
    read,
    readConf: 0.95,
    readKo: '',
    why: `reads "${read}"`,
    bg: 30,
    bgFrac: 0.9,
    inkFrac: 0.25,
    ...extra,
  };
}

function makeDetail(width: number, height: number, busy: Rect[] = []): DetailMap {
  const size = 16;
  const cols = Math.ceil(width / size);
  const rows = Math.ceil(height / size);
  const iso = new Float32Array(cols * rows);
  const ink = new Float32Array(cols * rows);
  const mean = new Float32Array(cols * rows).fill(128);
  for (const r of busy) {
    for (let cy = Math.floor(r.y0 / size); cy < Math.ceil(r.y1 / size); cy++) {
      for (let cx = Math.floor(r.x0 / size); cx < Math.ceil(r.x1 / size); cx++) {
        const c = cy * cols + cx;
        iso[c] = 0.05;
        ink[c] = 0.05;
        mean[c] = ((cx >> 1) + (cy >> 1)) % 2 ? 40 : 220;
      }
    }
  }
  return { size, cols, rows, iso, ink, mean };
}

describe('scoreSystemText', () => {
  const ln = (read: string, y: number, x0 = 150, x1 = 650, extra: Partial<TextLine> = {}) =>
    makeLine(read, { x0, y0: y, x1, y1: y + 32 }, extra);

  it('scores classic RPG status, quest, and notification windows strongly', () => {
    const status = scoreSystemText([
      ln('[ STATUS ]', 100),
      ln('Name: Sung Jinwoo', 150, 120, 380),
      ln('Level: 18', 150, 440, 640),
      ln('HP: 2220 / 2220', 200, 120, 380),
      ln('MP: 350 / 350', 200, 440, 640),
      ln('STR: 48', 250, 120, 320),
      ln('AGI: 27', 250, 440, 640),
    ]);
    expect(status.excluded).toBe(false);
    expect(status.score).toBeGreaterThanOrEqual(1.2);
    expect(status.hasTabularColumns).toBe(true);

    const quest = scoreSystemText([
      ln('[DAILY QUEST: PREPARING TO BECOME STRONG]', 100),
      ln('Push-ups [0/100]', 150),
      ln('Time Limit: 00:30:00', 200),
      ln('[ACCEPT]', 260, 160, 320),
      ln('[DECLINE]', 260, 440, 620),
    ]);
    expect(quest.excluded).toBe(false);
    expect(quest.score).toBeGreaterThanOrEqual(1.1);
    expect(quest.cues).toContain('choice buttons');

    const notif = scoreSystemText([ln('[NOTIFICATION]', 100), ln('[You have leveled up!]', 150)]);
    expect(notif.excluded).toBe(false);
    expect(notif.score).toBeGreaterThanOrEqual(1.0);

    // Real-world manhwa variants observed in system series:
    expect(scoreSystemText([ln('QUEST REWARD', 100), ln('SUMMON - BLOODTHIRSTY BAT', 150)]).score).toBeGreaterThanOrEqual(0.5);
    expect(scoreSystemText([ln('INITIALIZING', 100), ln('CLASS TRANSFER SYSTEM LOADING.', 150), ln('ENTERING SELECTION INTERFACE...', 190)]).score).toBeGreaterThanOrEqual(0.9);
    expect(scoreSystemText([ln('ONE DARK BLOODLINE USE CONSUMED.', 100), ln('REMAINING USES: 0.', 150)]).score).toBeGreaterThanOrEqual(0.55);
    expect(scoreSystemText([ln('NOTIFICATION', 100), ln('BLOODTHIRSTY BAT NORMAL HAS', 150), ln('ADVANCED TO DAIGULA EPIC.', 190)]).score).toBeGreaterThanOrEqual(0.5);
    expect(scoreSystemText([ln('PLEASE CHOOSE YOUR PROFESIONAL CAREER:', 100), ln('[CHOICE 1: CLASS CHANGE: HIDDEN CLASS - S-RANK HOLY SWORDSMAN]', 200)]).score).toBeGreaterThanOrEqual(1.0);
    // Multi-line sci-fi HUD notifications with OCR'd opening bracket ("C"/"E") and stat deltas:
    expect(scoreSystemText([ln('CDETECTED INTENSE NEGATIVE', 100), ln('EMOTIONS: FEAR + AGONY + RAGE!]', 140)]).score).toBeGreaterThanOrEqual(0.7);
    expect(scoreSystemText([ln('NG SYSTEM', 100), ln('SUCCESSFULLY ACTIVATED!!', 140)]).score).toBeGreaterThanOrEqual(0.4);
    expect(scoreSystemText([ln('CFEAR +1, PANIC +1, AGONy +..', 100), ln('DESPAIR +1, HUMILATION +1!', 140)]).score).toBeGreaterThanOrEqual(0.4);
    expect(scoreSystemText([ln('ENEGATIVE EMOTION VALUE BREACHED 10', 100), ln('FOR THE FIRST TIME SPATIAL STORAGE', 140), ln('EXPANSION UNLOCHED!]', 180)]).score).toBeGreaterThanOrEqual(0.7);
    expect(scoreSystemText([ln('CHARVEST DILIGENTLY!', 100), ln('GD BIG AND GROW STRONG!]', 140)]).score).toBeGreaterThanOrEqual(0.35);

    // Universal multi-style variants: icon-glued headers, negative levels, wrapped stat drops,
    // inline YES/NO, lobby ratios, glued HP/MP stats, approval/RP, skill detected, otome prompts:
    expect(scoreSystemText([ln('DNOTICE', 100), ln("[FAILING TO COMPLY WITH THE SYSTEM'S", 140), ln('ORDERS COULD RESULT IN A PENALTY.]', 180)]).score).toBeGreaterThanOrEqual(1.2);
    expect(scoreSystemText([ln('YOUR LVL', 100), ln('HAS DROPPED BY 2.', 140), ln('YOU ARE NOW LVL -1.', 180)]).score).toBeGreaterThanOrEqual(0.65);
    expect(scoreSystemText([ln('WILL YOU CHOOSE THIS WEAPON?', 100), ln('YES/NO', 150)]).cues).toContain('choice buttons');
    expect(scoreSystemText([ln('EASY LOBBY (33/61)', 100), ln('NORMAL LOBBY (7/24)', 140), ln('HARD LOBBY (11/16)', 180), ln('HELL LOBBY (1/4)', 220)]).score).toBeGreaterThanOrEqual(1.0);
    expect(scoreSystemText([ln('ALL STATS', 100), ln('WILL BE LOWERED', 140), ln('TO ONE.', 180)]).score).toBeGreaterThanOrEqual(0.4);
    expect(scoreSystemText([ln('BLACK SLIME LV 16', 100), ln('HP1200MP:500', 140)]).score).toBeGreaterThanOrEqual(0.5);
    expect(scoreSystemText([ln('SKILL DETECTED', 100), ln('SOIL MECHANICS', 140)]).score).toBeGreaterThanOrEqual(0.55);
    expect(scoreSystemText([ln('Would you', 100), ln('like to see the', 140), ln('characterintroduction?', 180), ln('YES', 240)]).score).toBeGreaterThanOrEqual(0.6);
  });

  it('rejects ordinary speech, narration, and scanlation credit boxes', () => {
    expect(scoreSystemText([ln('What level is that monster?', 100)]).score).toBe(0);
    expect(scoreSystemText([ln('I need more mana a bit before we enter.', 100)]).score).toBe(0);
    expect(scoreSystemText([ln('Three years later, in the northern kingdom...', 100)]).score).toBe(0);
    expect(scoreSystemText([ln('THE TOWER OF TRIALS', 100)]).score).toBe(0);

    // Regression: conversational dialogue / prose continuations mentioning RPG terms must not get header+phrase double-counted.
    expect(scoreSystemText([ln('The', 100), ln("'CLASS Change'", 140), ln('happened 5', 180), ln('minutes ago?', 220)]).score).toBe(0);
    expect(scoreSystemText([ln('AN OBVIOUS', 100), ln('System error.', 140)]).score).toBe(0);
    expect(scoreSystemText([ln("'STATUS", 100), ln("WINDOW'", 140)]).score).toBe(0);
    expect(scoreSystemText([ln("Gu Chen's", 100), ln('CLASS CHANGE', 140), ln('CEREMONY FAILED.', 180)]).score).toBe(0);
    expect(scoreSystemText([ln('I CANNOT', 100), ln('LET THE MALE', 140), ln("PROTAGONISTS'", 180), ln('AFFECTION SCORE', 220), ln('DROP TO NEGATIVE,', 260)]).score).toBe(0);
    const proseDaily = scoreSystemText([ln('I get a', 100), ln('random loot box', 140), ln('every time I complete a', 180), ln('Daily quest.', 220)]);
    expect(proseDaily.cueKinds).toBeLessThan(2);
    expect(proseDaily.score).toBeLessThan(0.5);
    const proseLevelUp = scoreSystemText([ln("I'LL NEED TO", 100), ln('FOCUS ON DOING', 140), ln('AS MANY QUESTS', 180), ln('IN ORDER', 220), ln('TO LEVEL UP!', 260)]);
    expect(proseLevelUp.cueKinds).toBeLessThan(2);
    expect(proseLevelUp.score).toBeLessThan(0.5);
    const proseAffection = scoreSystemText([
      ln('I CANNOT', 100),
      ln('LET THE MALE', 140),
      ln("PROTAGONISTS'", 180),
      ln('AFFECTION SCORE', 220),
      ln('DROP TO NEGATIVE,', 260),
    ]);
    expect(proseAffection.score).toBe(0);

    const credit = scoreSystemText([
      ln('ASURASCANS.COM', 100, 150, 650, { kind: 'watermark' }),
      ln('TL: Haz', 150, 150, 650, { kind: 'watermark' }),
    ]);
    expect(credit.excluded).toBe(true);
    expect(credit.score).toBe(0);

    const promo = scoreSystemText([ln('THANKS FOR READING', 100), ln('JOIN OUR DISCORD', 150)]);
    expect(promo.excluded).toBe(true);
  });

  it('identifies high-confidence numeric stat lines that judgeLettering marks as noise', () => {
    expect(isSystemStatNoiseLine(ln('HP: 1200/1200', 100, 120, 320, { kind: 'noise', readConf: 0.9 }))).toBe(true);
    expect(isSystemStatNoiseLine(ln('Lv. 18', 100, 120, 260, { kind: 'noise', readConf: 0.85 }))).toBe(true);
    expect(isSystemStatNoiseLine(ln('STR: 148', 100, 120, 260, { kind: 'noise', readConf: 0.9 }))).toBe(true);
    expect(isSystemStatNoiseLine(ln('00:30:00', 100, 120, 260, { kind: 'noise', readConf: 0.9 }))).toBe(true);
    // Random OCR noise / lone page numbers stay noise.
    expect(isSystemStatNoiseLine(ln('1', 100, 120, 160, { kind: 'noise', readConf: 0.9 }))).toBe(false);
    expect(isSystemStatNoiseLine(ln('24', 100, 120, 180, { kind: 'noise', readConf: 0.9 }))).toBe(false);
    expect(isSystemStatNoiseLine(ln('HP: 1200/1200', 100, 120, 320, { kind: 'noise', readConf: 0.4 }))).toBe(false);
  });
});

describe('findWindowFrame and visual cues', () => {
  it('detects a 4-sided glowing blue frame even over noisy translucent art', () => {
    const strip = makeStrip(700, [20, 20, 25]);
    // Noisy dungeon art everywhere, then a translucent blue UI box with bright cyan border.
    fillNoisyRect(strip, { x0: 0, y0: 0, x1: W, y1: 700 }, [35, 35, 45], 25);
    const box = { x0: 90, y0: 140, x1: 710, y1: 520 };
    fillNoisyRect(strip, box, [22, 65, 130], 20);
    drawBorder(strip, box, [110, 225, 255], 4);
    const l1 = { x0: 260, y0: 200, x1: 540, y1: 236 };
    const l2 = { x0: 170, y0: 290, x1: 630, y1: 326 };
    drawTextInk(strip, l1, [240, 250, 255]);
    drawTextInk(strip, l2, [240, 250, 255]);
    syncGray(strip);

    const frame = findWindowFrame(strip, { x0: 170, y0: 200, x1: 630, y1: 326 });
    expect(frame).not.toBeNull();
    expect(Math.abs(frame!.rect.x0 - box.x0)).toBeLessThanOrEqual(8);
    expect(Math.abs(frame!.rect.x1 - box.x1)).toBeLessThanOrEqual(8);
    expect(Math.abs(frame!.rect.y0 - box.y0)).toBeLessThanOrEqual(8);
    expect(Math.abs(frame!.rect.y1 - box.y1)).toBeLessThanOrEqual(8);

    const vis = analyzeWindowVisuals(
      strip,
      { x0: 170, y0: 200, x1: 630, y1: 326 },
      [makeLine('[NOTIFICATION]', l1, { bg: 60 }), makeLine('You have leveled up!', l2, { bg: 60 })],
      null,
    );
    expect(vis.isChromaticUi).toBe(true);
    expect(vis.frame).not.toBeNull();
    expect(vis.score).toBeGreaterThanOrEqual(0.6);
  });

  it('distinguishes an ordinary white oval speech balloon from a rectangular UI box', () => {
    const strip = makeStrip(600, [80, 90, 100]);
    const oval = { x0: 160, y0: 120, x1: 640, y1: 420 };
    drawOvalBalloon(strip, oval);
    const l1 = { x0: 240, y0: 230, x1: 560, y1: 266 };
    drawTextInk(strip, l1, [15, 15, 15]);
    syncGray(strip);

    const vis = analyzeWindowVisuals(strip, l1, [makeLine('You have leveled up?!', l1, { bg: 255 })], oval);
    expect(vis.whiteOval).toBe(true);
    expect(vis.isChromaticUi).toBe(false);
    expect(vis.bubbleRect).toBe(false);
    expect(vis.frame).toBeNull();
  });

  it('still identifies a white oval speech balloon as oval when it sits on a white panel background', () => {
    // Regression: corners outside a black oval stroke on a white background are also white (255).
    // Connected flood-fill inside the oval outline must never mistake it for a filled rectangle.
    const strip = makeStrip(600, [255, 255, 255]);
    const oval = { x0: 160, y0: 120, x1: 640, y1: 420 };
    drawOvalBalloon(strip, oval);
    const l1 = { x0: 260, y0: 230, x1: 540, y1: 266 };
    drawTextInk(strip, l1, [15, 15, 15]);
    syncGray(strip);

    const vis = analyzeWindowVisuals(strip, l1, [makeLine('AN OBVIOUS SYSTEM ERROR.', l1, { bg: 255 })], oval);
    expect(vis.bubbleRect).toBe(false);
    expect(vis.whiteOval).toBe(true);
    expect(vis.frame).toBeNull();
  });

  it('does not let an enclosed white oval speech balloon steal the surrounding dark panel border', () => {
    const strip = makeStrip(700, [255, 255, 255]);
    const panelFrame = { x0: 60, y0: 40, x1: 740, y1: 660 };
    fillRect(strip, panelFrame, [12, 14, 18]);
    const oval = { x0: 160, y0: 200, x1: 640, y1: 480 };
    drawOvalBalloon(strip, oval);
    const l1 = { x0: 250, y0: 320, x1: 550, y1: 356 };
    drawTextInk(strip, l1, [15, 15, 15]);
    syncGray(strip);

    const vis = analyzeWindowVisuals(strip, l1, [makeLine('WHAT IS THIS THING?', l1, { bg: 255 })], oval);
    expect(vis.whiteOval).toBe(true);
    expect(vis.frame).toBeNull();
  });

  it('detects chromatic glowing text ink inside a black rectangular Star Stream window', () => {
    const strip = makeStrip(600, [40, 40, 45]);
    const box = { x0: 100, y0: 140, x1: 700, y1: 400 };
    fillRect(strip, box, [4, 4, 4]);
    drawBorder(strip, box, [235, 235, 235], 4);
    const l1 = { x0: 180, y0: 210, x1: 620, y1: 246 };
    const l2 = { x0: 220, y0: 280, x1: 580, y1: 316 };
    drawTextInk(strip, l1, [230, 35, 35]);
    drawTextInk(strip, l2, [230, 35, 35]);
    syncGray(strip);

    const vis = analyzeWindowVisuals(
      strip,
      { x0: 180, y0: 210, x1: 620, y1: 316 },
      [makeLine('CHANNEL #BI-7623', l1, { bg: 4 }), makeLine('HAS OPENED.', l2, { bg: 4 })],
      box,
    );
    expect(vis.frame).not.toBeNull();
    expect(vis.cues).toContain('chromatic UI text');
    expect(vis.score).toBeGreaterThanOrEqual(0.6);
  });

  it('skips an internal decorative title divider to snap to the true outer window border', () => {
    const strip = makeStrip(600, [255, 255, 255]);
    const outer = { x0: 100, y0: 60, x1: 700, y1: 500 };
    fillRect(strip, outer, [42, 42, 46]);
    drawBorder(strip, outer, [210, 160, 80], 4);
    // Internal decorative gold divider 40 px below outer top, just above the NOTIFICATION title.
    fillRect(strip, { x0: 160, y0: 145, x1: 640, y1: 149 }, [210, 160, 80]);
    const l1 = { x0: 280, y0: 165, x1: 520, y1: 205 };
    const l2 = { x0: 190, y0: 280, x1: 610, y1: 320 };
    drawTextInk(strip, l1, [245, 245, 245]);
    drawTextInk(strip, l2, [245, 245, 245]);
    syncGray(strip);

    const frame = findWindowFrame(strip, { x0: 190, y0: 165, x1: 610, y1: 320 }, undefined, [42, 42, 46]);
    expect(frame).not.toBeNull();
    // Must snap to outer top (60), NOT the internal divider (145).
    expect(Math.abs(frame!.rect.y0 - outer.y0)).toBeLessThanOrEqual(8);
    expect(Math.abs(frame!.rect.y1 - outer.y1)).toBeLessThanOrEqual(8);
  });
});

describe('detectSystemWindows & analyzeText', () => {
  const reading = (en: string, conf = 0.95): LineReading => ({ en: { text: en, conf }, ko: { text: '', conf: 0 } });

  it('groups a 2-column blue status window + numeric stat noise + buttons into one SystemWindow while keeping speech balloons as dialogue', () => {
    const strip = makeStrip(1600, [255, 255, 255]);
    // Panel 1 (y 100..660): blue glowing RPG status window with 2-column stats + buttons
    const winBox = { x0: 80, y0: 100, x1: 720, y1: 640 };
    fillRect(strip, winBox, [18, 52, 118]);
    drawBorder(strip, winBox, [90, 220, 255], 4);

    // Panel 2 (y 820..1400): art background with a white oval speech balloon
    fillNoisyRect(strip, { x0: 0, y0: 820, x1: W, y1: 1400 }, [90, 100, 115], 40);
    const balloonBox = { x0: 140, y0: 940, x1: 660, y1: 1220 };
    drawOvalBalloon(strip, balloonBox);

    const dets: [Rect, string, number][] = [
      [{ x0: 280, y0: 140, x1: 520, y1: 176 }, '[ STATUS ]', 0.96],
      [{ x0: 130, y0: 230, x1: 360, y1: 264 }, 'Name: Jinwoo', 0.95],
      [{ x0: 440, y0: 230, x1: 650, y1: 264 }, 'Lv. 18', 0.94], // becomes 'noise' in judgeLettering!
      [{ x0: 130, y0: 300, x1: 370, y1: 334 }, 'HP: 1200/1200', 0.95], // becomes 'noise' in judgeLettering!
      [{ x0: 440, y0: 300, x1: 660, y1: 334 }, 'MP: 350/350', 0.94], // becomes 'noise' in judgeLettering!
      [{ x0: 130, y0: 370, x1: 310, y1: 404 }, 'STR: 148', 0.93], // becomes 'noise' in judgeLettering!
      [{ x0: 440, y0: 370, x1: 620, y1: 404 }, 'AGI: 127', 0.93], // becomes 'noise' in judgeLettering!
      [{ x0: 180, y0: 540, x1: 340, y1: 576 }, 'YES', 0.75], // short open text that must NOT be demoted!
      [{ x0: 460, y0: 540, x1: 620, y1: 576 }, 'NO', 0.74],
      // Speech balloon lines in panel 2
      [{ x0: 230, y0: 1030, x1: 570, y1: 1066 }, 'WAIT, DID MY LEVEL', 0.95],
      [{ x0: 250, y0: 1080, x1: 550, y1: 1116 }, 'REALLY JUST GO UP?!', 0.95],
    ];
    for (const [r] of dets.slice(0, 9)) drawTextInk(strip, r, [240, 250, 255]);
    for (const [r] of dets.slice(9)) drawTextInk(strip, r, [15, 15, 15]);
    syncGray(strip);

    const rows = analyzeRows(strip.gray, W, strip.height);
    const raw: Detection[] = dets.map(([r]) => ({ kind: 'text', ...r, score: 0.95 }));
    const readings = dets.map(([, txt, conf]) => reading(txt, conf));

    const analyzed = analyzeText(strip, raw, readings, rows.flat);
    expect(analyzed.systemWindows).toHaveLength(1);
    const sw = analyzed.systemWindows[0];
    expect(sw.lines).toHaveLength(9);
    expect(sw.frame).not.toBeNull();
    for (const idx of sw.lines) expect(analyzed.lines[idx].kind).toBe('system');

    // The ordinary speech balloon stayed in dialogue blocks, completely separate from systemWindows.
    expect(analyzed.blocks).toHaveLength(1);
    expect(analyzed.blocks[0].lines).toEqual([9, 10]);
    expect(analyzed.lines[9].kind).toBe('text');
    expect(analyzed.lines[10].kind).toBe('text');
  });

  it('does not misclassify a dark rectangular narration box as a system window', () => {
    const strip = makeStrip(700, [255, 255, 255]);
    const box = { x0: 100, y0: 150, x1: 700, y1: 420 };
    fillRect(strip, box, [22, 24, 30]);
    drawBorder(strip, box, [210, 210, 220], 3);
    const l1 = { x0: 150, y0: 220, x1: 650, y1: 256 };
    const l2 = { x0: 150, y0: 280, x1: 640, y1: 316 };
    drawTextInk(strip, l1, [240, 240, 240]);
    drawTextInk(strip, l2, [240, 240, 240]);
    syncGray(strip);

    const raw: Detection[] = [
      { kind: 'text', ...l1, score: 0.95 },
      { kind: 'text', ...l2, score: 0.95 },
    ];
    const analyzed = analyzeText(strip, raw, [
      reading('Three days later, in the quiet'),
      reading('northern village by the river...'),
    ]);
    expect(analyzed.systemWindows).toHaveLength(0);
    expect(analyzed.blocks).toHaveLength(1);
    expect(analyzed.lines.every((l) => l.kind === 'text')).toBe(true);
  });

  it('does not misclassify a plain white author note mentioning RPG tiers as a system window', () => {
    const strip = makeStrip(600, [255, 255, 255]);
    const l1 = { x0: 140, y0: 160, x1: 660, y1: 196 };
    const l2 = { x0: 140, y0: 204, x1: 660, y1: 240 };
    const l3 = { x0: 140, y0: 248, x1: 660, y1: 284 };
    for (const l of [l1, l2, l3]) drawTextInk(strip, l, [15, 15, 15]);
    syncGray(strip);

    const analyzed = analyzeText(
      strip,
      [l1, l2, l3].map((r) => ({ kind: 'text', ...r, score: 0.95 })),
      [
        reading('NOTE: SUMMONED BEAST APTITUDE IS DIVIDED INTO'),
        reading('COMMON, EXCELLENT, FINE, EPIC, AND LEGENDARY.'),
        reading('THE HIGHER THE APTITUDE, THE STRONGER THE BEAST.'),
      ],
    );
    expect(analyzed.systemWindows).toHaveLength(0);
    expect(analyzed.blocks).toHaveLength(1);
  });

  it('respects config.systemWindows.enabled = false', () => {
    const strip = makeStrip(700, [255, 255, 255]);
    const box = { x0: 100, y0: 150, x1: 700, y1: 420 };
    fillRect(strip, box, [20, 60, 140]);
    drawBorder(strip, box, [100, 230, 255], 4);
    const l1 = { x0: 220, y0: 210, x1: 580, y1: 246 };
    const l2 = { x0: 180, y0: 280, x1: 620, y1: 316 };
    drawTextInk(strip, l1, [245, 250, 255]);
    drawTextInk(strip, l2, [245, 250, 255]);
    syncGray(strip);

    const lines = [makeLine('[NOTIFICATION]', l1, { bg: 60 }), makeLine('[You have leveled up!]', l2, { bg: 60 })];
    const blocks = buildBlocks(strip.gray, W, strip.height, lines);
    const old = config.systemWindows.enabled;
    try {
      (config.systemWindows as { enabled: boolean }).enabled = false;
      const res = detectSystemWindows(strip, lines, blocks);
      expect(res.systemWindows).toHaveLength(0);
      expect(res.blocks).toHaveLength(blocks.length);
    } finally {
      (config.systemWindows as { enabled: boolean }).enabled = old;
    }
  });
});

describe('end-to-end segmentation and video eligibility for system windows', () => {
  const det = (kind: Detection['kind'], x0: number, y0: number, x1: number, y1: number): Detection => ({ kind, x0, y0, x1, y1, score: 0.92 });
  const reading = (en: string, conf = 0.95): LineReading => ({ en: { text: en, conf }, ko: { text: '', conf: 0 } });

  it('routes a standalone system window panel to role system_window and produces a clean video shot', () => {
    const strip = makeStrip(1600, [255, 255, 255]);
    // Standalone blue system window on white gutter (no people, no background art)
    const box = { x0: 90, y0: 240, x1: 710, y1: 720 };
    fillRect(strip, box, [16, 48, 112]);
    drawBorder(strip, box, [100, 225, 255], 4);
    // Separate ordinary dialogue-only panel below (must stay role 'text' and get NO video shot)
    const dlgBox = { x0: 150, y0: 1020, x1: 650, y1: 1260 };
    drawOvalBalloon(strip, dlgBox);

    const dets: [Rect, string][] = [
      [{ x0: 240, y0: 290, x1: 560, y1: 326 }, '[ SYSTEM ALERT ]'],
      [{ x0: 150, y0: 380, x1: 650, y1: 416 }, 'You have acquired a new skill!'],
      [{ x0: 180, y0: 450, x1: 620, y1: 486 }, 'Skill: Shadow Extraction (Lv. 1)'],
      [{ x0: 180, y0: 540, x1: 340, y1: 576 }, '[ACCEPT]'],
      [{ x0: 460, y0: 540, x1: 620, y1: 576 }, '[DECLINE]'],
      // Dialogue-only panel lines
      [{ x0: 220, y0: 1110, x1: 580, y1: 1146 }, 'What just happened right now?'],
    ];
    for (const [r] of dets.slice(0, 5)) drawTextInk(strip, r, [240, 250, 255]);
    drawTextInk(strip, dets[5][0], [15, 15, 15]);
    syncGray(strip);

    const rows = analyzeRows(strip.gray, W, strip.height);
    const cells = analyzeCells(strip.gray, W, strip.height);
    const detail = analyzeDetail(strip.gray, W, strip.height);
    const text = analyzeText(
      strip,
      dets.map(([r]) => ({ kind: 'text', ...r, score: 0.95 })),
      dets.map(([, s]) => reading(s)),
      rows.flat,
    );

    const seg = segment({
      width: W,
      height: strip.height,
      gray: strip.gray,
      rgb: strip.rgb,
      rows,
      cells,
      heads: [],
      persons: [],
      blocks: text.blocks,
      systemWindows: text.systemWindows,
      pages: strip.pages,
    });
    const panels = buildPanels(seg, strip.pages, W, strip.height);
    expect(panels).toHaveLength(2);
    expect(panels[0].role).toBe('system_window');
    expect(panels[0].systemWindows).toBe(1);
    expect(panels[1].role).toBe('text');

    const shots = planShots(panels, {
      width: W,
      height: strip.height,
      detail,
      faces: [],
      heads: [],
      persons: [],
      blocks: text.blocks,
      systemWindows: text.systemWindows,
      lines: text.lines,
      frameLines: seg.frameLines,
      pages: strip.pages,
    });

    expect(shots).toHaveLength(1);
    expect(shots[0].panelId).toBe(panels[0].id);
    expect(shots[0].tier).toBe('B');
    expect(shots[0].focus).toBe('system_window');
    expect(shots[0].dialogueShare).toBe(0);
    expect(shots[0].dialogueLines).toBe(0);
    // Entire system window is kept intact inside the shot.
    expect(shots[0].y0).toBeLessThanOrEqual(box.y0);
    expect(shots[0].y1).toBeGreaterThanOrEqual(box.y1);
    expect(panels[0].shotIds).toEqual([shots[0].id]);
    expect(panels[1].shotIds).toEqual([]);

    // Checks must not flag the system-window shot as holding dialogue lines.
    const checks = runChecks(strip.gray, W, strip.height, panels, shots, [], [], text.lines);
    expect(checks.shotsWithDialogueLines).toBe(0);
    expect(checks.readerCutsThroughText).toBe(0);
  });

  it('makes compact notification popups eligible and does not drop them as leftovers across a border', () => {
    const H = 1750;
    const swZone = { x0: 100, y0: 1520, x1: 700, y1: 1650 }; // 130 px tall (~0.29 screens at W=800)
    const sysLine = makeLine('[You have leveled up!]', { x0: 180, y0: 1565, x1: 620, y1: 1605 }, { kind: 'system' });
    const sw: SystemWindow = { id: 0, lines: [0], text: sysLine, frame: swZone, zone: swZone, score: 0.9, why: 'bracketed message' };
    const panels: Panel[] = [
      {
        id: 'p001', index: 1, y0: 0, y1: 1500, contentY0: 0, contentY1: 1500,
        role: 'art', reader: true, top: 'start', bottom: 'border',
        heads: 1, persons: 1, textBlocks: 0, systemWindows: 0, artFrac: 0.8, pages: [1], tall: false, shotIds: [],
      },
      {
        id: 'p002', index: 2, y0: 1500, y1: 1700, contentY0: 1500, contentY1: 1670,
        role: 'system_window', reader: true, top: 'border', bottom: 'end',
        heads: 0, persons: 0, textBlocks: 0, systemWindows: 1, artFrac: 0, pages: [1], tall: false, shotIds: [],
      },
    ];
    const inp: ShotInput = {
      width: W,
      height: H,
      detail: makeDetail(W, H, [{ x0: 0, y0: 0, x1: W, y1: 1500 }]),
      heads: [det('head', 260, 200, 540, 560)],
      faces: [det('face', 300, 300, 500, 520)],
      persons: [det('person', 180, 200, 620, 1450)],
      blocks: [],
      systemWindows: [sw],
      lines: [sysLine],
      frameLines: [],
      pages: [{ index: 1, file: '1.jpg', y0: 0, y1: H, width: W }],
    };
    const shots = planShots(panels, inp);
    const swShots = shots.filter((s) => s.panelId === 'p002');
    expect(swShots).toHaveLength(1);
    expect(swShots[0].focus).toBe('system_window');
    expect(panels[1].videoSkip).toBeUndefined();
  });

  it('keeps a character art panel video-eligible when a large multi-line system window is overlaid on it', () => {
    const H = 1400;
    // 6-line system window overlaid beside/below the character (would fail maxDialogueLines=4 and maxDialogueShare=0.2 if treated as dialogue)
    const sysLines: TextLine[] = Array.from({ length: 6 }, (_, i) =>
      makeLine(`STR: ${20 + i}`, { x0: 80, y0: 760 + i * 50, x1: 720, y1: 796 + i * 50 }, { kind: 'system' }),
    );
    const swZone = { x0: 60, y0: 730, x1: 740, y1: 1120 };
    const sw: SystemWindow = { id: 0, lines: [0, 1, 2, 3, 4, 5], text: swZone, frame: swZone, zone: swZone, score: 0.92, why: '6 stat lines' };
    const p: Panel = {
      id: 'p001', index: 1, y0: 0, y1: H, contentY0: 0, contentY1: H,
      role: 'art', reader: true, top: 'gutter', bottom: 'gutter',
      heads: 1, persons: 1, textBlocks: 0, systemWindows: 1, artFrac: 0.6, pages: [1], tall: false, shotIds: [],
    };
    const shots = planShots([p], {
      width: W,
      height: H,
      detail: makeDetail(W, H, [{ x0: 0, y0: 0, x1: W, y1: H }]),
      heads: [det('head', 260, 120, 540, 480)],
      faces: [det('face', 300, 220, 500, 440)],
      persons: [det('person', 160, 120, 640, 1320)],
      blocks: [],
      systemWindows: [sw],
      lines: sysLines,
      frameLines: [],
      pages: [{ index: 1, file: '1.jpg', y0: 0, y1: H, width: W }],
    });
    expect(shots.length).toBeGreaterThan(0);
    expect(shots[0].tier).toBe('A');
    expect(shots[0].focus).toBe('face');
    expect(shots[0].dialogueShare).toBe(0);
    expect(shots[0].dialogueLines).toBe(0);
  });

  it('falls back to a system_window shot when an art panel has no people and its surrounding aura fails b-roll focus', () => {
    const H = 1000;
    const swZone = { x0: 100, y0: 250, x1: 700, y1: 680 };
    const sysLine = makeLine('[QUEST COMPLETE]', { x0: 200, y0: 420, x1: 600, y1: 460 }, { kind: 'system' });
    const sw: SystemWindow = { id: 0, lines: [0], text: sysLine, frame: swZone, zone: swZone, score: 0.9, why: 'header' };
    const p: Panel = {
      id: 'p001', index: 1, y0: 0, y1: H, contentY0: 0, contentY1: H,
      role: 'art', reader: true, top: 'gutter', bottom: 'gutter',
      heads: 0, persons: 0, textBlocks: 0, systemWindows: 1, artFrac: 0.2, pages: [1], tall: false, shotIds: [],
    };
    // Flat/low-iso detail map (like glow/fog around the hologram): normal b-roll rejects as no_focus, fallback produces system_window shot!
    const shots = planShots([p], {
      width: W,
      height: H,
      detail: makeDetail(W, H, []),
      faces: [],
      heads: [],
      persons: [],
      blocks: [],
      systemWindows: [sw],
      lines: [sysLine],
      frameLines: [],
      pages: [{ index: 1, file: '1.jpg', y0: 0, y1: H, width: W }],
    });
    expect(shots).toHaveLength(1);
    expect(shots[0].focus).toBe('system_window');
    expect(shots[0].tier).toBe('B');
  });

  it('preserves a story system_window panel on a page shared with end credits', () => {
    const pages: PageInfo[] = Array.from({ length: 10 }, (_, i) => ({
      index: i + 1, file: `${i + 1}.jpg`, y0: i * 1000, y1: (i + 1) * 1000, width: W,
    }));
    const mkPanel = (index: number, y0: number, y1: number, role: Panel['role']): Panel => ({
      id: `p${index}`, index, y0, y1, contentY0: y0, contentY1: y1, role, reader: true,
      top: 'gutter', bottom: 'gutter', heads: 0, persons: 0, textBlocks: 0, artFrac: 0, pages: [], tall: false, shotIds: [],
    });
    const panels = [
      mkPanel(10, 9000, 9500, 'system_window'),
      mkPanel(11, 9600, 10000, 'text'),
    ];
    const lines: TextLine[] = [
      makeLine('[NEW QUEST ARRIVED]', { x0: 150, y0: 9200, x1: 650, y1: 9240 }, { kind: 'system' }),
      makeLine('READ ONLY AT THUNDERSCANS', { x0: 150, y0: 9700, x1: 650, y1: 9740 }, { kind: 'text' }),
      makeLine('DISCORD.GG/ABC', { x0: 150, y0: 9800, x1: 650, y1: 9840 }, { kind: 'watermark' }),
    ];
    const credits = creditPanels(panels, pages, [10], lines, []);
    expect(credits.map((p) => p.index)).toEqual([11]);
  });

  it('crops out a separate speech balloon sitting above a standalone system window', () => {
    const H = 1200;
    const balloonZone = { x0: 100, y0: 40, x1: 700, y1: 360 };
    const dlgLine = makeLine('WHAT IS THAT THING?!', { x0: 160, y0: 170, x1: 640, y1: 210 }, { kind: 'text', bg: 250 });
    const block: TextBlock = { id: 0, lines: [0], text: dlgLine, bubble: balloonZone, zone: balloonZone };
    const swZone = { x0: 100, y0: 500, x1: 700, y1: 1050 };
    const sysLine = makeLine('[STATUS WINDOW]', { x0: 220, y0: 560, x1: 580, y1: 600 }, { kind: 'system', bg: 40 });
    const sw: SystemWindow = { id: 0, lines: [1], text: sysLine, frame: swZone, zone: swZone, score: 0.92, why: 'header' };
    const detail = makeDetail(W, H, []);
    // Paint balloon cells white so balloonArea measures them accurately.
    for (let cy = Math.floor(balloonZone.y0 / 16); cy < Math.ceil(balloonZone.y1 / 16); cy++) {
      for (let cx = Math.floor(balloonZone.x0 / 16); cx < Math.ceil(balloonZone.x1 / 16); cx++) {
        detail.mean[cy * detail.cols + cx] = 250;
      }
    }
    const p: Panel = {
      id: 'p001', index: 1, y0: 0, y1: H, contentY0: 0, contentY1: H,
      role: 'system_window', reader: true, top: 'gutter', bottom: 'gutter',
      heads: 0, persons: 0, textBlocks: 1, systemWindows: 1, artFrac: 0, pages: [1], tall: false, shotIds: [],
    };
    const shots = planShots([p], {
      width: W,
      height: H,
      detail,
      faces: [],
      heads: [],
      persons: [],
      blocks: [block],
      systemWindows: [sw],
      lines: [dlgLine, sysLine],
      frameLines: [],
      pages: [{ index: 1, file: '1.jpg', y0: 0, y1: H, width: W }],
    });
    expect(shots).toHaveLength(1);
    expect(shots[0].focus).toBe('system_window');
    expect(shots[0].dialogueLines).toBe(0);
    expect(shots[0].y0).toBeGreaterThanOrEqual(balloonZone.y1);
    expect(shots[0].y1).toBeGreaterThanOrEqual(swZone.y1);
  });

  it('emits an additional system_window shot for uncovered system windows sitting above a character in a tall art panel', () => {
    const H = 2800;
    const swZone = { x0: 80, y0: 120, x1: 700, y1: 480 };
    const sysLine = makeLine('[FEAR +1, PANIC +1, AGONY +1!]', { x0: 140, y0: 260, x1: 640, y1: 310 }, { kind: 'system' });
    const sw: SystemWindow = { id: 0, lines: [0], text: sysLine, frame: swZone, zone: swZone, score: 0.88, why: 'bracketed message' };
    const p: Panel = {
      id: 'p001', index: 1, y0: 0, y1: H, contentY0: 0, contentY1: H,
      role: 'art', reader: true, top: 'gutter', bottom: 'gutter',
      heads: 1, persons: 1, textBlocks: 0, systemWindows: 1, artFrac: 0.7, pages: [1], tall: false, shotIds: [],
    };
    const shots = planShots([p], {
      width: W,
      height: H,
      detail: makeDetail(W, H, [{ x0: 0, y0: 1100, x1: W, y1: 2700 }]),
      heads: [det('head', 260, 1250, 540, 1600)],
      faces: [det('face', 300, 1340, 500, 1560)],
      persons: [det('person', 160, 1250, 640, 2650)],
      blocks: [],
      systemWindows: [sw],
      lines: [sysLine],
      frameLines: [],
      pages: [{ index: 1, file: '1.jpg', y0: 0, y1: H, width: W }],
    });
    expect(shots.some((s) => s.focus === 'system_window' && s.y0 <= swZone.y0 && s.y1 >= swZone.y1)).toBe(true);
    expect(shots.some((s) => s.focus === 'face' && s.tier === 'A')).toBe(true);
  });

  it('frames a compact standalone system window even when its loose zone padding extends past the panel band', () => {
    const H = 600;
    // Compact [YOU HAVE DIED.] banner panel (160 px tall) whose unframed sw.zone padding overflows into gutters.
    const swText = { x0: 180, y0: 230, x1: 620, y1: 270 };
    const swZone = { x0: 140, y0: 140, x1: 660, y1: 360 };
    const sysLine = makeLine('[YOU HAVE DIED.]', swText, { kind: 'system', bg: 12 });
    const sw: SystemWindow = { id: 0, lines: [0], text: swText, frame: null, zone: swZone, score: 0.6, why: 'bracketed message' };
    const p: Panel = {
      id: 'p001', index: 1, y0: 180, y1: 340, contentY0: 190, contentY1: 330,
      role: 'system_window', reader: true, top: 'gutter', bottom: 'gutter',
      heads: 0, persons: 0, textBlocks: 0, systemWindows: 1, artFrac: 0, pages: [1], tall: false, shotIds: [],
    };
    const shots = planShots([p], {
      width: W,
      height: H,
      detail: makeDetail(W, H, []),
      faces: [],
      heads: [],
      persons: [],
      blocks: [],
      systemWindows: [sw],
      lines: [sysLine],
      frameLines: [],
      pages: [{ index: 1, file: '1.jpg', y0: 0, y1: H, width: W }],
    });
    expect(shots).toHaveLength(1);
    expect(shots[0].focus).toBe('system_window');
    expect(shots[0].y0).toBeLessThanOrEqual(swText.y0);
    expect(shots[0].y1).toBeGreaterThanOrEqual(swText.y1);
  });
});
