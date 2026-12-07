import type { PageInfo, Panel, TextBlock, TextLine } from './types.ts';

/** Scanlation credits, promo and publisher pages sit at the start and the end of a chapter. */
const HEAD_PAGES = 3;
const TAIL_PAGES = 5;
/** A site banner filling this share of a panel's rows makes the panel a banner card. */
const BANNER_SHARE = 0.3;
/** Narration has at least this many words; fewer, with no one speaking them, is a logo or a title. */
const STORY_WORDS = 4;
/** A line that names a site: a domain, a Discord or web link. */
const SITE_RE = /\b[a-z0-9-]+\s?\.\s?(com|net|org|gg|io|me|co|xyz|to|site|online|club|info|cc|tv|app)\b|discord|https?:|www\./i;
/** Lines of one banner sit at most this many line heights apart. */
const BANNER_GAP = 1.5;

/**
 * Promo wording, counted only on those pages. Story dialogue rarely says these, and almost never
 * twice on one end page: "thanks for reading", "join our Discord", "read it on our website",
 * recruiting, donations, "exclusively on", "faster updates", "dear readers", a list of roles,
 * a group name with "scans", the publisher's staff page ("PD", "Studio").
 */
const PROMO_RE = new RegExp(
  [
    'thanks? ?(you )?for reading',
    'please (read|support)',
    'continue reading',
    'read (this|the) (chapter|novel|rest|series)',
    'read (it |this )?(only|from|on)\\b',
    '^\\W*read\\s+a?t\\b',
    'make sure (that )?you',
    '(on|at|from) (this|our|the official) (web)?site',
    'official (web)?site',
    'previews? of the original',
    'please buy',
    'buy the (comic|original|raws?)',
    'launch(ing|es|ed)? on',
    'please look forward',
    'release faster',
    'join (our|us on)',
    'let us know',
    'support (us|our|the (artist|author|creator))',
    // "WE ARE RECRUITING", not a file named New_Recruit_Orientation in the story.
    '\\brecruit(ing|ment)\\b',
    'donat(e|ion)',
    'early access',
    'advance chapters?',
    'exclusive(ly)?\\b',
    '(faster|fast|quick) (updates?|releases?)',
    '(double|two|weekly|daily|regular) updates? (every|per week)',
    'updates? per week',
    'new (work|series) (released|launch(ed|ing)?)',
    'please like\\b.{0,24}\\b(comment|favorite|favourite|subscribe|follow)',
    'like\\s*,\\s*comment\\s*,?\\s*(and\\s*)?(favorite|favourite|subscribe|share)',
    'more (content|chapters)',
    'better quality',
    'dear readers',
    'happy reading',
    'unlock',
    'announcement',
    'joined forces',
    'check (out )?our',
    'other works',
    'brought to you',
    'do not repost',
    'purchas(e|ing) (the )?raws',
    'discover more',
    'chapters? up to',
    // Group header like "SCANS", "THUNDER SCANS", not dialogue like "BIOMETRIC SCANS BACKED BY".
    '^[\\W_]*(?:[a-z0-9-]+\\s+){0,2}scans(?:\\s+team)?[\\W_]*$',
    '^\\W*(pd|studios?|staff|credits?|links?)\\W*$',
    '^\\W*(translat(or|ors|ion)|proofread(er|ing)?|typeset(ter|ting)?|clean(er|ing)?|redraw(er|ing)?|quality check(er)?|editors?|raw provider|cleaner\\/redrawer)\\W*$',
    '\\bUCI\\s*:',
  ].join('|'),
  'i',
);

/** Korean publisher pages: copyright notice and staff roles (원작 original, 각색 adaptation, ...). */
const KO_CREDIT_RE = /저작권|무단|불법|복제|원작|각색|연출|채색|선화|식자|총괄|제작/;

/** Site lines (reads as a domain, link or credit role) and promo or publisher lines. */
export function isPromoLine(l: TextLine): boolean {
  if (l.kind === 'watermark' && l.why.startsWith('reads')) return true;
  if (l.read && PROMO_RE.test(l.read)) return true;
  const ko = l.readKo ?? /Korean "(.*)"/.exec(l.why)?.[1] ?? '';
  return KO_CREDIT_RE.test(ko);
}

const CORNER_CAPTION_RE = /^[\W]*(?:you\s+)?can\s+read\s+(?:the\s+|this\s+)?chapter/i;

/**
 * True when `l` is a small caption line stacked directly on a small site-URL watermark badge
 * (e.g. "You can read the chapter on:" over "EN-THUNDERSCANS.COM"). Such a corner watermark badge
 * is stamped on story pages and blurred in video shots — it must not mark a whole page or story
 * panel as credits.
 */
function isSmallWatermarkCompanion(l: TextLine, all: TextLine[], width: number): boolean {
  const h = l.y1 - l.y0;
  if (h >= 0.06 * width) return false;
  if (l.kind === 'watermark' && (l.why.startsWith('part of a site banner') || l.why.startsWith('small lettering in a site banner'))) {
    return true;
  }
  if (!CORNER_CAPTION_RE.test(l.read)) return false;
  return all.some((m) => {
    if (m === l || m.kind !== 'watermark' || m.y1 - m.y0 >= 0.06 * width) return false;
    const gap = Math.max(m.y0 - l.y1, l.y0 - m.y1);
    const cols = Math.min(m.x1, l.x1) - Math.max(m.x0, l.x0);
    return gap >= -6 && gap <= 1.5 * Math.max(h, m.y1 - m.y0) && cols >= 0.4 * Math.min(m.x1 - m.x0, l.x1 - l.x0);
  });
}

/** Promo lines that actually indicate a credit/promo page or panel (excluding small glued corner-badge captions). */
function distinctPromoLines(lines: TextLine[], width: number): TextLine[] {
  return lines.filter((l) => isPromoLine(l) && !isSmallWatermarkCompanion(l, lines, width));
}

/**
 * Credit and promo pages among the first 3 and last 5 (bounded in strip height so long stitched
 * pages do not sweep the middle of the chapter): a page with two or more distinct promo lines, or
 * one large site line (a banner). Promo comes last in a chapter (first at the start), so every
 * page after the last such page at the end, and before the first one at the start, goes too.
 */
export function findCreditPages(pages: PageInfo[], lines: TextLine[], width: number): number[] {
  if (!pages.length) return [];
  const stripH = pages[pages.length - 1].y1;
  const maxHeadY = Math.max(pages[0].y1, 18 * width);
  const minTailY = Math.min(pages[pages.length - 1].y0, stripH - 24 * width);
  const isCredit = (p: PageInfo) => {
    const onPage = lines.filter((l) => l.y0 >= p.y0 && l.y1 <= p.y1 + 4);
    const promo = distinctPromoLines(onPage, width);
    const large = promo.some((l) => l.kind === 'watermark' && l.y1 - l.y0 >= 0.08 * width);
    return promo.length >= 2 || large;
  };
  const out = new Set<number>();
  const head = pages.slice(0, Math.min(HEAD_PAGES, pages.length)).filter((p, i) => i === 0 || p.y0 < maxHeadY);
  const lastHead = head.map(isCredit).lastIndexOf(true);
  for (let i = 0; i <= lastHead; i++) out.add(head[i].index);
  const tailStart = Math.max(head.length, pages.length - TAIL_PAGES);
  const tail = pages.slice(tailStart).filter((p, i, arr) => i === arr.length - 1 || p.y1 > minTailY);
  const firstTail = tail.map(isCredit).indexOf(true);
  if (firstTail >= 0) for (const p of tail.slice(firstTail)) out.add(p.index);
  return [...out].sort((a, b) => a - b);
}

/** Lines lettered together with a site line (a stacked banner), chained, each group with its rows. */
function siteBanners(lines: TextLine[]): { member: Set<TextLine>; groups: TextLine[][] } {
  const seed = (l: TextLine) =>
    (l.kind === 'watermark' && (l.why.startsWith('part of a site banner') || l.why.startsWith('small lettering in a site banner'))) ||
    ((l.kind === 'watermark' || l.kind === 'text') && SITE_RE.test(l.read));
  const stacked = (a: TextLine, b: TextLine) => {
    const h = Math.max(a.y1 - a.y0, b.y1 - b.y0);
    const gap = Math.max(a.y0 - b.y1, b.y0 - a.y1);
    const cols = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
    return gap >= -h && gap <= BANNER_GAP * h && cols >= 0.4 * Math.min(a.x1 - a.x0, b.x1 - b.x0);
  };
  const groups: TextLine[][] = [];
  const member = new Set<TextLine>();
  for (const s of lines) {
    if (!seed(s) || member.has(s)) continue;
    const g = [s];
    member.add(s);
    for (let i = 0; i < g.length; i++) {
      for (const m of lines) {
        if (member.has(m) || (m.kind !== 'text' && m.kind !== 'watermark')) continue;
        if (stacked(g[i], m)) {
          g.push(m);
          member.add(m);
        }
      }
    }
    groups.push(g);
  }
  return { member, groups };
}

/**
 * Panels to leave out as credits. A panel is credits by what it is, not by where a promo line sits:
 * - a promo panel says something to the reader: promo wording of its own (outside a site banner:
 *   "support us", "two updates per week", a publisher's staff list), or a site banner
 *   ("read at <site>", "exclusively on our website: <site>") filling a good part of it;
 * - a card is a promo panel with nothing else in it: no person, no story lettering, no system window.
 * A site banner stamped into a story panel is a watermark: the panel stays story (the banner is
 * blurred in the video shots). The credit block at each end of the chapter is the run of panels
 * from the chapter's edge to the innermost promo panel on a credit page, over panels without story
 * lettering (art of the scan group's own end comic); the first story lettering or system window ends
 * it. A card anywhere on a credit page is credits too. The result is never every panel.
 */
export function creditPanels(
  panels: Panel[],
  pages: PageInfo[],
  creditPages: number[],
  lines: TextLine[],
  blocks: TextBlock[] = [],
): Panel[] {
  const width = pages[0]?.width ?? 800;
  const headPages = new Set(creditPages.filter((i) => pages.findIndex((p) => p.index === i) < HEAD_PAGES));
  // In a chapter of two or three pages the last page is also among the first three: it is an end too.
  const lastPage = pages[pages.length - 1]?.index;
  const tailPages = new Set(creditPages.filter((i) => !headPages.has(i) || (i === lastPage && pages.length > 1)));
  const onPages = (p: Panel, set: Set<number>) =>
    pages
      .filter((pg) => set.has(pg.index))
      .reduce((s, pg) => s + Math.max(0, Math.min(pg.y1, p.contentY1) - Math.max(pg.y0, p.contentY0)), 0) >=
    0.5 * (p.contentY1 - p.contentY0);
  const centreIn = (r: { y0: number; y1: number }, p: Panel) => (r.y0 + r.y1) / 2 >= p.contentY0 && (r.y0 + r.y1) / 2 < p.contentY1;
  const inside = (p: Panel) => lines.filter((l) => centreIn(l, p));
  const { member: inBanner, groups } = siteBanners(lines);
  const promoSet = new Set(distinctPromoLines(lines, width));
  // A balloon or caption holding promo wording is promo as a whole ("New work released -- two updates per week?").
  const promoBlock = new Set<number>();
  for (const b of blocks) if (b.lines.some((i) => promoSet.has(lines[i]) && !inBanner.has(lines[i]))) for (const i of b.lines) promoBlock.add(i);
  const lineIndex = new Map(lines.map((l, i) => [l, i] as const));
  // A site logo stamped small on story art (read as "ELFTOON" repeating on several pages, and ".com")
  // is not wording, unless the panel says something to the reader besides ("more chapters on our website").
  const stamp = (l: TextLine) =>
    l.kind === 'watermark' &&
    l.y1 - l.y0 < 0.06 * width &&
    !PROMO_RE.test(l.read) &&
    (l.why.startsWith('repeats on several pages') || /^\W*(com|net|org|gg|io|me|co|xyz|to|site)\W*$/i.test(l.read));
  const wording = (p: Panel) => {
    const own = inside(p).filter((l) => promoSet.has(l) && !inBanner.has(l));
    const logoOnly = own.length > 0 && own.every(stamp) && !inside(p).some((l) => inBanner.has(l) || PROMO_RE.test(l.read));
    return logoOnly ? [] : own;
  };
  const bannerShare = (p: Panel) => {
    const h = Math.max(1, p.contentY1 - p.contentY0);
    let rows = 0;
    for (const g of groups) {
      const own = g.filter((l) => centreIn(l, p));
      if (!own.some((l) => promoSet.has(l))) continue;
      rows += Math.max(...own.map((l) => l.y1)) - Math.min(...own.map((l) => l.y0));
    }
    return rows / h;
  };
  // Words of story lettering: dialogue, narration or a system window, not promo and not a site banner.
  const storyWords = (p: Panel) =>
    inside(p)
      .filter((l) => l.kind === 'text' && !promoSet.has(l) && !inBanner.has(l) && !promoBlock.has(lineIndex.get(l)!))
      .reduce((n, l) => n + (l.read.match(/[a-z]{2,}/gi)?.length ?? 0), 0);
  const system = (p: Panel) =>
    p.role === 'system_window' || (p.systemWindows ?? 0) > 0 || inside(p).some((l) => l.kind === 'system');
  const balloon = (p: Panel) => blocks.some((b) => b.bubble !== null && centreIn(b.text, p));
  const people = (p: Panel) => p.heads > 0 || p.persons > 0;
  // A site banner over a drawing with no one in it and no story lettering ("READ AT <site> TO SUPPORT US!" over a sky).
  // A logo alone ("ELFTOON" over ".com" on a street drawing) is not such a banner: it must say something.
  const talks = (p: Panel) => groups.some((g) => g.some((l) => centreIn(l, p)) && g.some((l) => PROMO_RE.test(l.read)));
  const bannerOnly = (p: Panel) => talks(p) && bannerShare(p) > 0 && !people(p) && !system(p) && storyWords(p) === 0;
  const promo = (p: Panel) => wording(p).length > 0 || bannerShare(p) >= BANNER_SHARE || bannerOnly(p);
  // Story: a system window, or story lettering spoken by someone (a person or a balloon) or long
  // enough to be narration. A logo, a title or "To be continued" with no one in it is not.
  const story = (p: Panel) => {
    if (promo(p)) return false;
    if (system(p)) return true;
    const words = storyWords(p);
    return words > 0 && (people(p) || balloon(p) || words >= STORY_WORDS);
  };
  const card = (p: Panel) =>
    promo(p) && !people(p) && !system(p) && storyWords(p) < STORY_WORDS && (wording(p).length >= 2 || bannerShare(p) >= BANNER_SHARE);
  const touches = (p: Panel, set: Set<number>) => pages.some((pg) => set.has(pg.index) && p.contentY1 > pg.y0 && p.contentY0 < pg.y1);
  const near = (p: Panel, set: Set<number>) => onPages(p, set) || (touches(p, set) && promo(p));

  // How many panels from the start of `seq` (the chapter's edge inwards) form the credit block.
  const run = (seq: Panel[], set: Set<number>): number => {
    let last = -1;
    for (const [i, p] of seq.entries()) {
      if (!near(p, set)) break;
      if (story(p)) break;
      if (promo(p)) last = i;
    }
    return last + 1;
  };
  const out = new Set<Panel>();
  if (headPages.size) for (const p of panels.slice(0, run(panels, headPages))) out.add(p);
  if (tailPages.size) {
    const rev = [...panels].reverse();
    for (const p of rev.slice(0, run(rev, tailPages))) out.add(p);
  }
  const all = new Set([...headPages, ...tailPages]);
  for (const p of panels) if (card(p) && touches(p, all)) out.add(p);
  // Never the whole chapter: if nothing in it reads as story, the detections failed, not the art.
  if (out.size >= panels.length) return [];
  return panels.filter((p) => out.has(p));
}
