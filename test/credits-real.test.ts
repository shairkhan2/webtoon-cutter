import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { creditPanels } from '../src/core/credits.ts';
import type { PageInfo, Panel, TextBlock, TextLine } from '../src/core/types.ts';

/**
 * Credit blocks of real chapters: the geometry and the OCR lines of the panels at one end of the
 * chapter, as the cutter saw them before the credit step (no images). `pinnedCredits` is what
 * ts-2.8.0 took; `expectCredits` is what is really a scan group's or publisher's page, by eye.
 */
interface Fixture {
  why: string;
  end: 'head' | 'tail';
  pages: PageInfo[];
  creditPages: number[];
  pinnedCredits: string[];
  expectCredits: string[];
  panels: Panel[];
  lines: TextLine[];
  blocks: TextBlock[];
}

const dir = path.join(import.meta.dirname, 'fixtures', 'credits');
const fixtures = readdirSync(dir)
  .filter((f) => f.endsWith('.json'))
  .sort()
  .map((f) => [f.replace(/\.json$/, ''), JSON.parse(readFileSync(path.join(dir, f), 'utf8')) as Fixture] as const);

describe('credit blocks of real chapters', () => {
  for (const [name, fx] of fixtures) {
    it(`${name}: ${fx.why}`, () => {
      const credits = creditPanels(fx.panels, fx.pages, fx.creditPages, fx.lines, fx.blocks).map((p) => p.id);
      expect(credits).toEqual(fx.expectCredits);
    });
  }

  it('gives back every story panel the position rule took', () => {
    let back = 0;
    for (const [, fx] of fixtures) {
      const credits = new Set(creditPanels(fx.panels, fx.pages, fx.creditPages, fx.lines, fx.blocks).map((p) => p.id));
      back += fx.pinnedCredits.filter((id) => !credits.has(id)).length;
    }
    expect(back).toBe(58);
  });
});

describe('a site banner inside a story panel is a watermark', () => {
  const W = 800;
  const pages: PageInfo[] = [
    { index: 1, file: '1.jpg', y0: 0, y1: 1400, width: W },
    { index: 2, file: '2.jpg', y0: 1400, y1: 12000, width: W },
    { index: 3, file: '3.jpg', y0: 12000, y1: 24000, width: W },
  ];
  const panel = (index: number, y0: number, y1: number, heads = 1): Panel => ({
    id: `p${index}`, index, y0, y1, contentY0: y0, contentY1: y1, role: 'art_text', reader: true, top: 'gutter', bottom: 'gutter',
    heads, persons: heads, textBlocks: 1, artFrac: 0.6, pages: [], tall: false, shotIds: [],
  });
  const line = (y: number, read: string, kind: TextLine['kind'], why = `reads "${read}"`, h = 48): TextLine => ({
    x0: 80, y0: y, x1: 720, y1: y + h, score: 0.9, kind, read, readConf: 0.9, why, bg: 255, bgFrac: 0.9, inkFrac: 0.2,
  });
  const balloon = (id: number, lineIndex: number, y: number): TextBlock => ({
    id, lines: [lineIndex], text: { x0: 200, y0: y, x1: 600, y1: y + 40 },
    bubble: { x0: 180, y0: y - 30, x1: 620, y1: y + 70 }, zone: { x0: 180, y0: y - 30, x1: 620, y1: y + 70 },
  });

  it('keeps the story before and around a banner stamped mid-chapter', () => {
    const panels = [panel(1, 100, 400, 0), panel(2, 1500, 4000), panel(3, 4100, 9000), panel(4, 18000, 21000)];
    const lines = [
      line(300, 'PLEASE READ THIS SERIES ON OUR WEBSITE', 'watermark', 'part of a site banner with "EXAMPLESCANS.COM"'),
      line(350, 'EXAMPLESCANS.COM', 'watermark'),
      { ...line(2000, 'YOU OWE THE GANG MONEY.', 'text'), x0: 200, x1: 600, y1: 2040 },
      { ...line(5000, 'WHY ARE YOU HERE SO EARLY?', 'text'), x0: 200, x1: 600, y1: 5040 },
      line(19400, 'EXCLUSIVELY ON OUR WEBSITE:', 'text'),
      line(19452, 'EXAMPLESCANS.COM', 'watermark'),
    ];
    const blocks = [balloon(0, 2, 2000), balloon(1, 3, 5000)];
    const credits = creditPanels(panels, pages, [1, 2, 3], lines, blocks);
    expect(credits.map((p) => p.index)).toEqual([1]);
  });

  it('still takes a banner card that is nothing but the banner', () => {
    const panels = [panel(1, 1500, 4000), panel(2, 4100, 4300, 0), panel(3, 4400, 9000)];
    const lines = [
      { ...line(2000, 'YOU OWE THE GANG MONEY.', 'text'), x0: 200, x1: 600, y1: 2040 },
      line(4180, 'This chapter is brought to you', 'watermark', 'part of a site banner with "BY EXAMPLESCANS.COM"', 36),
      line(4218, 'BY EXAMPLESCANS.COM, PLEASE SUPPORT.', 'watermark', 'reads "BY EXAMPLESCANS.COM, PLEASE SUPPORT."', 36),
      { ...line(5000, 'WHY ARE YOU HERE SO EARLY?', 'text'), x0: 200, x1: 600, y1: 5040 },
    ];
    const blocks = [balloon(0, 0, 2000), balloon(1, 3, 5000)];
    const credits = creditPanels(panels, pages, [2], lines, blocks);
    expect(credits.map((p) => p.index)).toEqual([2]);
  });
});
