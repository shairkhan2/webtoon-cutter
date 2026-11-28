/**
 * Dedicated detection and separation path for manhwa/webtoon RPG system windows (status screens,
 * quest boxes, skill/item popups, level-up/notification alerts).
 *
 * Why a separate path:
 * Ordinary speech balloons and narration boxes are protected from reader cuts and kept out of
 * video shots (dialogue-only panels become role 'text' and are skipped; art panels with heavy
 * text are rejected by dialogueShare / dialogueLines / maskLettering). Manhwa system windows are
 * readable English UI panels that SHOULD be eligible for video without loosening the rules for
 * ordinary speech balloons or narration boxes.
 *
 * Detection combines:
 * 1. Semantic & structural cues (RPG headers, bracketed messages, stat key-value lines,
 *    system notification phrasing, progress gauges/timers, UI choice buttons, 2-column tables).
 *    Credit/watermark lines are explicitly excluded.
 * 2. Visual cues from strip RGB/gray: rectangularity of traced regions, 4-sided straight border
 *    edge/stroke detection (which works even on translucent holographic windows over art),
 *    chromatic UI tint (blue/cyan/red/gold/purple/green) and dark UI backgrounds.
 * 3. Multi-block grouping: 2-column stat tables, divider-split headers and bottom action buttons
 *    belonging to the same window are merged into one unified SystemWindow.
 */
import { config } from './config.ts';
import { isPromoLine } from './credits.ts';
import { area, intersect, median, overlapY, pad, union } from './geometry.ts';
import { isCreditText } from './lettering.ts';
import type { Rect, Strip, SystemWindow, TextBlock, TextLine } from './types.ts';

export interface TextCueResult {
  score: number;
  cueKinds: number;
  cues: string[];
  excluded: boolean;
  hasTabularColumns: boolean;
}

export interface WindowVisuals {
  bgRgb: [number, number, number];
  bgGray: number;
  chroma: number;
  isChromaticUi: boolean;
  isDarkUi: boolean;
  bubbleRect: boolean;
  whiteOval: boolean;
  frame: Rect | null;
  rectBorderScore: number;
  score: number;
  cues: string[];
}

export interface SystemWindowSeparation {
  lines: TextLine[];
  blocks: TextBlock[];
  systemWindows: SystemWindow[];
}

// ---------------------------------------------------------------- text & semantic cues

const STRONG_HEADER_RE = new RegExp(
  [
    '\\bstatus\\s+window\\b',
    '\\bstats?\\s+window\\b',
    '\\bsystem\\s+(window|notification|alert|message|notice|warning|info|information|log|error|update|alarm|loading|interface)\\b',
    '\\b(daily|emergency|sub|main|hidden|secret|sudden|chain|urgent|special|bonus|trial|promotion|tutorial|event|awakening|job\\s+change|class\\s+change|class\\s+transfer)\\s+quest\\b',
    '\\b(quest|mission|clear|stage|bonus|daily|event)\\s+rewards?\\b',
    '\\b(stage|quest|mission|dungeon|floor|trial)\\s+(clear|cleared|complete|completed|failed|rejected|accepted)!?',
    '\\b(main|sub|hidden|bounty)\\s+scenario\\b',
    '\\b(quest|skill|item|player|character|monster|boss|dungeon|gate|guild|party|class|job|title|trait|equipment|status|ability)\\s+(info|information|window|details?|list|log|menu|status|panel|screen)\\b',
    '\\bcharacter\\s+profile\\b',
    '\\b(level|rank)\\s+up\\s*!',
    '^\\s*[\\[<【«(]?\\s*(level|rank)\\s+up!?\\s*[\\]>】»)]?\\s*$',
    '^\\s*[\\[<【«(]?\\s*(class|job|career)\\s+(change|trans(f)?er)\\s*[\\]>】»)!:]?\\s*$',
    '\\b(class|job|career)\\s+(change|trans(f)?er)\\s*(?:[:\\-]|system|quest|mission|window|screen|interface|available|unlocked|complete)',
    '\\bselection\\s+interface\\b',
    '\\bplease\\s+choose\\s+your\\s+(?:\\w+\\s+){0,2}(career|class|job|path|skill|reward|weapon|talent|option|character)\\b',
    '\\bremaining\\s+(?:ability\\s+|stat\\s+|skill\\s+)?(uses?|points?|time|count|attempts?|charges?)\\s*[:\\-]\\s*\\d+',
    '\\bpenalty\\s+(zone|quest)\\b',
    '\\bskill\\s+tree\\b',
    '\\binventory\\s+window\\b',
    '\\bachievement\\s+(unlocked|completed|acquired)\\b',
    '\\bmessage\\s+from\\s+(?:the\\s+)?(system|manager|administrator|admin|operator|gm|god|constellation)\\b',
    '\\bone[- ]time\\s+use\\s+card\\b',
    '\\b(skill|ability|talent|trait|item|quest|class|monster|enemy|target)\\s+detected\\b',
    '^\\s*(?:skill|item|quest)\\s+name\\s*$',
    '^\\s*current\\s+(?:rp|mp|hp|sp|exp|xp|gold|coins?)\\s*$',
    '^\\s*(?:common|uncommon|rare|epic|unique|legendary|mythic|mythical|heroic|relic|special|hidden)\\s+(?:item|skill|card|equipment|weapon|armor|title|trait|quest|artifact)\\s*$',
    '^\\s*(?:your\\s+)?(approval\\s+rating|favorability|affection\\s+(?:score|level|rate))\\s*$',
  ].join('|'),
  'i',
);

const UI_TITLE_WORDS =
  '(system|status|notification|notifications|alert|warning|notice|reminder|caution|message|alarm|quest|quests|quest\\s+reward|scenario|skill|skills|item|items|inventory|shop|store|reward|rewards|penalty|achievement|achievements|title|titles|stats|attributes|attribute|level\\s+up|rank\\s+up|ding|initializing|loading|tutorial|help|info|information|mission|challenge|event|dungeon|gate|constellation|sponsor|fable|stigma|awakening|evolution|synchronization|trait|traits|ability|abilities|equipment|profile|class|job|player|hint|tip|error|storehouse|ranking|rankings|log|history|cleared)';

const ICON_PREFIX_TITLES =
  /^[DOI0|][A-Z]{4,}$/;
const ICON_TITLE_WORDS_RE =
  /^(notice|warning|alert|system|status|message|reminder|caution|notification|quest|info|error|reward)$/i;
const QUOTED_LINE_RE = /^[\s'‘’"“”`]+.*[\s'‘’"“”`]+[!?.]?$/;
const UI_PROMPT_Q_RE = /\b(would\s+you|will\s+you|do\s+you\s+(?:wish|want)\s+to|accept\?|proceed\?|continue\?|confirm\?)/i;

const BRACKET_WRAPPED_RE = /^\s*(?:\[(.{2,})\]|<(.{2,})>|<<(.{2,})>>|【(.{2,})】|«(.{2,})»)\s*[!?.]?$/;
const TITLE_ONLY_RE = new RegExp(`^${UI_TITLE_WORDS}$`, 'i');

const LEVEL_RE = /\b(lv|lvl|level|leuel)\.?\s*[:.]?\s*([+-]?\s*\d+|max|\?)\b/i;

const STAT_KEY_RE = new RegExp(
  [
    // Classic stat abbreviations (allow glued digits like "HP1200MP:500" or "STR5")
    '(?:^|[^a-z])(hp|mp|sp|ap|ep|exp|xp|cp|bp|atk|def|str|agi|dex|vit|int|wis|per|sen|luk|sta|matk|mdef|crit)(?:\\s*[:=+\\-/]\\s*(?:[+-]?\\s*\\d[\\d,.]*(?:\\s*\\/\\s*\\d[\\d,.]*)?%?|max\\b|(?:ex|sss|ss|[sabcdef])[+-]?\\b)|\\s+(?:[+-]?\\s*\\d[\\d,.]*(?:\\s*\\/\\s*\\d[\\d,.]*)?%?|max\\b)|\\d[\\d,.]*(?:\\s*\\/\\s*\\d[\\d,.]*)?%?)',
    // Full-word stat labels (require separator or space+number)
    '\\b(mana|health|stamina|fatigue|strength|agility|vitality|intelligence|perception|sense|endurance|charisma|dexterity|wisdom|willpower|luck|durability|proficiency|affinity|compatibility|synchronization|constitution|spirit|physique|magic\\s+power|attack\\s+power|combat\\s+power|item\\s+lev?el|experience)\\b(?:\\s*[:=+\\-/]\\s*(?:[+-]?\\s*\\d[\\d,.]*(?:\\s*\\/\\s*\\d[\\d,.]*)?%?|max\\b|(?:ex|sss|ss|[sabcdef])[+-]?\\b)|\\s+(?:[+-]?\\s*\\d[\\d,.]*(?:\\s*\\/\\s*\\d[\\d,.]*)?%?|max\\b))',
    // Colon-keyed RPG sidebar attributes ("mentality: 57", "ability: 18", "body: 82" / "body82")
    '\\b(mentality|ability|body)\\s*[:=]\\s*\\d|\\bbody\\d{2,3}\\b',
    // Difficulty lobby / room counters ("EASY LOBBY (33/61)", "HARD MODE (11/16)")
    '\\b(easy|normal|hard|hell|nightmare|extreme|beginner|intermediate|advanced)\\s+(lobby|mode|difficulty|dungeon|stage|floor)\\s*\\(\\s*\\d+\\s*\\/\\s*\\d+\\s*\\)',
  ].join('|'),
  'i',
);

const RPG_FIELD_RE =
  /^\s*[\[<◆◇■□★☆▶▷▸•\-*]?\s*(?:(name|title|job|class|race|rank|grade|tier|rarity|aptitude|talent|talents|type|category|difficulty|condition|clear\s+condition|objective|goal|reward|rewards|quest\s+reward|penalty|failure|time\s+limit|duration|cooldown|mana\s+cost|cost|price|effect|effects|description|requirement|requirements|restrictions?|target|progress|status|sponsor|constellation|affiliation|species|gold|coins?|points?|stat\s+points?|ability\s+points?|skill\s+points?|remaining\s+(?:ability\s+|stat\s+|skill\s+)?(?:points?|uses?|time|count|attempts?|charges?)|unallocated\s+points?|attack|defense|damage|skill(?:\s+[ivx\d]+)?|active\s+skill|passive\s+skill|unique\s+skill|item|item\s+lev?el|summon|summoned\s+beast|choice\s*\d+|option\s*\d+|how\s+to\s+use)\s*[:\-]\s*\S+|(restrictions?|effects?)\s+none\b)/i;

const SYSTEM_PHRASE_RE = new RegExp(
  [
    '\\byou\\s+have\\s+(?:now\\s+)?(leveled\\s+up|ranked\\s+up|acquired|obtained|learned|unlocked|received|completed|cleared|failed|awakened|discovered|fulfilled|met\\s+the\\s+(conditions?|requirements?)|earned|gained|chosen|selected|died|become\\s+a\\s+(?:player|hunter|awakener|challenger|hero|master)|been\\s+(granted|awarded|blessed|cursed|chosen|registered|accepted))\\b',
    '\\bhas\\s+been\\s+(activated|deactivated|acquired|obtained|learned|unlocked|upgraded|enhanced|evolved|created|registered|completed|cleared|failed|triggered|applied|granted|awarded|sponsored|increased|decreased|reduced|lowered|restored|consumed|equipped|unequipped|defeated|accepted|rejected|installed|locked|sealed|disabled)\\b',
    '\\bhave\\s+been\\s+(acquired|obtained|unlocked|awarded|granted|sponsored|increased|decreased|reduced|lowered|restored|added|deducted|distributed|given|locked|sealed|disabled)\\b',
    '\\bhas\\s+(evolved|advanced|upgraded|awakened|mutated|ascended|transformed|transcended)\\s+(in)?to\\b',
    '\\b(host|player|master)\\s+(?:\\w+\\s+)?(has\\s+)?(completed|cleared|failed|acquired|obtained|awakened|chosen|selected|received|unlocked)\\b',
    '\\bcongratulations[,!]?\\s+(to\\s+the\\s+)?(host|player|user|awakener|hunter|challenger)\\b',
    '\\b(level(ed)?\\s+up|rank(ed)?\\s+up|tier\\s+up|skill\\s+(level\\s+)?up|quest\\s+(accepted|complete(d)?|clear(ed)?|failed|rejected|arrived|updated|issued|reward)|mission\\s+(complete(d)?|clear(ed)?|failed|reward)|scenario\\s+(cleared|failed|updated|arrived)|new\\s+(quest|skill|title|item|mission|scenario|ability|message|notification|achievement))\\b',
    '\\b(active|passive|unique|exclusive|hidden|special|legendary|mythic|epic|rare|common)\\s+(skill|ability|trait|item|quest|title|class|job|career|talent|equipment|reward)\\b',
    '\\b(s|ss|sss|sr|ssr|ur|ex)[\\s-]rank\\b|\\b(sr|ssr|ur|ex)\\s+(talent|skill|class|item|card|rank|grade|beast|summon)\\b',
    '\\b(stat|ability|skill|attribute)\\s+(points?|bonus|feedback)\\b|\\ball\\s+(stats|attributes)\\s*\\+\\s*\\d+',
    '\\bcoins?\\s+(have\\s+been\\s+)?(sponsored|acquired|earned|deducted|consumed|rewarded)\\b',
    '\\bconstellation\\s+[\'"‘’“”\\[<]|\\bconstellations?\\s+are\\s+now\\b',
    '\\b(do\\s+you\\s+(wish|want)\\s+to|will\\s+you|would\\s+you\\s+(?:still\\s+)?like\\s+to)\\s+(accept|decline|learn|acquire|use|equip|open|enter|activate|proceed|confirm|choose|select|start|abandon|form\\s+a\\s+party|pull\\s+for|see\\s+the\\s+character|continue|log\\s*out)',
    '\\bentering\\s+(selection|system|dungeon|quest|combat|status)\\s+interface\\b',
    '\\bsuccessfully\\s+(activated|deactivated|unloc[kh]ed|acquired|obtained|learned|bound|upgraded|enhanced|evolved|completed|cleared|equipped|created|summoned|registered|initialized|loaded|synced|connected)\\b',
    '\\b(expansion|feature|function|mode|module|storage|slot|ability|skill|system|authority|privilege)\\s+(unloc[kh]ed|activated|enabled|upgraded|initialized)\\b',
    '\\bvalue\\s+(breached|reached|exceeded|surpassed)\\s+\\d+',
    '\\b(penalty\\s+zone|daily\\s+quest|emergency\\s+quest|secret\\s+quest|hidden\\s+quest|tutorial\\s+quest|event\\s+quest|chain\\s+quest|main\\s+scenario|sub\\s+scenario)\\b',
    // Stat / level / skill / approval state-change notifications (even without explicit numeric values)
    '\\b(your\\s+)?(lv|lvl|level|leuel|hp|mp|sp|exp|xp|all\\s+stats|stats|all\\s+(?:active|passive)\\s+skills|skills|powers?|approval\\s+rating|favorability|item\\s+lev?el|overall\\s+item\\s+lev?el)\\b.{0,32}\\b(has|have|will\\s+be|are)?\\s*(increased|decreased|lowered|reduced|dropped|restored|locked|sealed|unusable|disabled)\\b',
    // Dungeon / channel / system events, selection/sync completion, skill copying, card/party/gacha UI
    '\\b(dungeon|gate|channel(?:\\s+#?[a-z0-9-]+)?|raid|instance)\\s+has\\s+(opened|closed|appeared|begun|started|ended)\\b',
    '\\b(tutorial|quest|trial|round|stage|raid|dungeon|event|scenario|portal|gate)\\b.{0,24}\\b(starts?\\s+in\\s+\\d+|will\\s+start\\s+shortly|is\\s+being\\s+generated)\\b',
    '\\breturning\\s+(?:to\\s+)?\\d+\\s+(?:hours?|minutes?|seconds?|days?)\\s+(?:prior|back|ago)\\b',
    '\\b(selection|synchronization|installation|download|transfer)\\s+(complete|completed|finished|failed)\\b',
    '\\b(copying|acquiring|extracting|absorbing)\\s+(?:[\\w\'’"]+\\s+){0,3}(skill|ability|talent|trait|class)\\b',
    '\\b(you\'?re\\s+invited\\s+to\\s+a\\s+quest|quest\\s+will\\s+start\\s+now|penalty\\s+will\\s+be\\s+given|special\\s+effects?\\s+are\\s+(?:being\\s+)?applied|failing\\s+to\\s+comply\\s+with\\s+the\\s+system|impossible\\s+to\\s+log\\s*out|unable\\s+to\\s+log\\s*out|not\\s+be\\s+able\\s+to\\s+log\\s*out|uses?\\s+the\\s+skill\\s+[\'"‘’“”\\[<]|earned\\s+\\d+\\s+(?:rp|exp|xp|sp|ap|gp|gold|coins?|points?)|received\\s+hero\\b|have\\s+formed\\s+a\\s+party|click\\s+the\\s+[\'"‘’“”].+?[\'"‘’“”]\\s+(?:tab|button)|check\\s+your\\s+mailbox|character\\s+data\\s+and\\s+journal|this\\s+card\\s+will\\s+disappear\\s+once\\s+used|time\\s+until\\s+the\\s+(?:tutorial|quest|trial|round|raid|dungeon|event)|affection\\s+score\\s+is\\s+(?:negative|positive)|death\\s+ending\\b)\\b',
    // Retro RPG combat log lines
    '\\b\\d+\\s+damage\\s+to\\b|\\b(?:got|took|dealt|did)\\s+\\d+\\s+damage\\b|\\bexperience\\s*\\+\\s*\\d+',
  ].join('|'),
  'i',
);

const DETECTED_START_RE = /^\s*[\[<【«(CEI|]?\s*detected\s+[a-z]/i;
const CLOSING_BRACKET_END_RE = /(?:\]|】|>>|»)\s*$/;
const OPENING_BRACKET_START_RE = /^\s*(?:\[|<|<<|【|«)/;
const RATIO_COUNTER_RE = /(?:^|[\s\[(:])\d[\d,]*\s*\/\s*\d[\d,]*(?:[\s\])%a-z]|$)/i;
const TIMER_RE = /\b\d{1,2}:\d{2}:\d{2}\b|\b\d+\s+hours?\s+\d+\s+min(?:ute)?s?\b/i;
const INLINE_BUTTON_PAIR_RE =
  /^\s*[\[<【«(]?\s*(?:yes\s*[/|]\s*no|no\s*[/|]\s*yes|accept\s*[/|]\s*(?:decline|reject|refuse)|confirm\s*[/|]\s*cancel|ok\s*[/|]\s*cancel|buy\s*[/|]\s*sell)\s*[\]>】»)]?\s*$|^\s*[\[<【«(]\s*(?:yes|accept|confirm|ok)\s*[\]>】»)]\s+[\[<【«(]\s*(?:no|decline|reject|cancel)\s*[\]>】»)]\s*$/i;
const STAT_DELTA_RE = /(?:^|[\s(])[+-]\s*\d+(?:\.\d+)?%?(?=[\s),!.\];]|$)/g;
const BUTTON_WORDS = new Set(['accept', 'decline', 'reject', 'refuse', 'yes', 'no', 'confirm', 'cancel', 'ok', 'buy', 'sell', 'equip', 'unequip', 'open', 'close']);
const BUTTON_PAIRS: [string, string[]][] = [
  ['accept', ['decline', 'reject', 'refuse']],
  ['yes', ['no']],
  ['confirm', ['cancel']],
  ['ok', ['cancel']],
  ['buy', ['sell', 'cancel']],
  ['equip', ['unequip', 'cancel']],
  ['open', ['close']],
];

function stripDecor(s: string): string {
  return s
    .replace(/^[\s\[<【«(◆◇■□★☆▶▷▸•\-_=:~!*]+/, '')
    .replace(/[\s\]>】»)◆◇■□★☆▶▷▸•\-_=:~!*]+$/, '')
    .trim();
}

/** Recognize single leading OCR-glued icon glyph before an ALL-CAPS UI title (e.g. "DNOTICE", "ONOTICE"). */
function matchesTitleWord(cleaned: string): boolean {
  if (TITLE_ONLY_RE.test(cleaned)) return true;
  if (ICON_PREFIX_TITLES.test(cleaned) && ICON_TITLE_WORDS_RE.test(cleaned.slice(1))) return true;
  return false;
}

function wordCount(s: string): number {
  const t = s.trim();
  return t ? t.split(/\s+/).length : 0;
}

/**
 * High-confidence numeric/stat OCR lines that judgeLettering marked 'noise' because digits/slashes
 * outnumber letters (e.g. "HP: 1200/1200", "Lv. 18", "STR: 148", "00:30:00", "[10/100]", "AGI +15%").
 * Never turns random single digits or page numbers into text; only used by system-window detection.
 */
export function isSystemStatNoiseLine(l: TextLine): boolean {
  if (l.kind !== 'noise' || l.readConf < 0.65) return false;
  const t = l.read.trim();
  if (!t || t.length < 3) return false;
  if (isCreditText(t)) return false;
  return LEVEL_RE.test(t) || STAT_KEY_RE.test(t) || TIMER_RE.test(t) || (RATIO_COUNTER_RE.test(t) && t.length >= 4) || (STAT_DELTA_RE.test(t) && /[A-Za-z]/.test(t));
}

function isShortButton(text: string): string | null {
  const clean = stripDecor(text).toLowerCase();
  return BUTTON_WORDS.has(clean) ? clean : null;
}

function isShortUiFragment(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  if (isShortButton(t)) return true;
  if (LEVEL_RE.test(t) || STAT_KEY_RE.test(t) || RPG_FIELD_RE.test(t) || RATIO_COUNTER_RE.test(t) || TIMER_RE.test(t)) return true;
  if (BRACKET_WRAPPED_RE.test(t)) return true;
  // Short stat values or ranks on their own column (e.g. "48", "1200/1200", "S+", "+15%", "None", "5,000 G")
  if (wordCount(t) <= 3 && /^[\s\[(<+-]*([0-9][0-9,./:%\s+\-]*[a-zA-Z]?|[SABCDEF][+-]?|max|none|active|passive)[\s\]>)]*$/i.test(t)) {
    return true;
  }
  return false;
}

/** True when lines sit in at least 2 horizontally separated columns across >= 2 shared rows. */
function hasTabularLayout(lines: TextLine[]): boolean {
  if (lines.length < 4) return false;
  let pairedRows = 0;
  const used = new Set<number>();
  for (let i = 0; i < lines.length; i++) {
    if (used.has(i)) continue;
    const a = lines[i];
    const ah = a.y1 - a.y0;
    for (let j = i + 1; j < lines.length; j++) {
      if (used.has(j)) continue;
      const b = lines[j];
      const bh = b.y1 - b.y0;
      const ov = overlapY(a, b);
      const hGap = Math.max(a.x0, b.x0) - Math.min(a.x1, b.x1);
      if (ov >= 0.4 * Math.min(ah, bh) && hGap >= 0.5 * Math.min(ah, bh)) {
        used.add(i);
        used.add(j);
        pairedRows++;
        break;
      }
    }
  }
  return pairedRows >= 2;
}

/** Score the OCR lines of a candidate window for manhwa/webtoon RPG system-window cues. */
export function scoreSystemText(lines: TextLine[]): TextCueResult {
  if (!lines.length) return { score: 0, cueKinds: 0, cues: [], excluded: false, hasTabularColumns: false };
  // Never classify scanlation credits, watermarks or promo announcements as system windows.
  let promoHits = 0;
  for (const l of lines) {
    if (l.kind === 'watermark' || isCreditText(l.read)) {
      return { score: 0, cueKinds: 0, cues: [], excluded: true, hasTabularColumns: false };
    }
    if (isPromoLine(l) && !/\bunlock(ed)?\b/i.test(l.read)) promoHits++;
  }
  if (promoHits >= 2) return { score: 0, cueKinds: 0, cues: [], excluded: true, hasTabularColumns: false };

  let headerScore = 0;
  let bracketScore = 0;
  let statScore = 0;
  let phraseScore = 0;
  let uiWidgetScore = 0;
  let statHits = 0;
  let phraseHits = 0;
  let ratioOrTimerHits = 0;
  let deltaHits = 0;
  const cues: string[] = [];
  const buttons = new Set<string>();
  let headerLabel = '';
  let hasBracketMsg = false;

  // Check multi-line bracketed system messages spanning the whole block (e.g. "[DETECTED ... \n ... RAGE!]")
  // or the body lines below a standalone header (e.g. "DNOTICE \n [FAILING TO COMPLY ... PENALTY.]").
  // Condensed sci-fi fonts often OCR the opening "[" as "C", "E", or "I" while keeping the closing "]".
  const joined = lines.map((l) => l.read.trim()).filter(Boolean).join(' ');
  const bodyJoined = lines.length >= 2 ? lines.slice(1).map((l) => l.read.trim()).filter(Boolean).join(' ') : '';
  const joinedLetters = (joined.match(/[A-Za-z]/g) ?? []).length;
  const isQuotedInvocation =
    lines.length <= 2 &&
    wordCount(joined) <= 3 &&
    QUOTED_LINE_RE.test(joined);
  const isDialogueQuestion = /\?\s*$/.test(joined) && !UI_PROMPT_Q_RE.test(joined);

  if (joinedLetters >= 5) {
    if (
      (OPENING_BRACKET_START_RE.test(joined) && CLOSING_BRACKET_END_RE.test(joined)) ||
      (bodyJoined.length >= 5 && OPENING_BRACKET_START_RE.test(bodyJoined) && CLOSING_BRACKET_END_RE.test(bodyJoined))
    ) {
      hasBracketMsg = true;
      bracketScore = Math.max(bracketScore, 0.4);
    } else if (CLOSING_BRACKET_END_RE.test(joined) && !/\[/.test(joined.slice(1))) {
      hasBracketMsg = true;
      bracketScore = Math.max(bracketScore, 0.35);
    }
    if (DETECTED_START_RE.test(joined)) {
      phraseHits++;
      phraseScore = Math.min(0.7, phraseScore + 0.35);
    }
  }

  let inlineButtonPair = false;
  let headerLineIdx = -1;
  for (const [li, l] of lines.entries()) {
    const raw = l.read.trim();
    if (!raw) continue;
    const words = wordCount(raw);
    const cleaned = stripDecor(raw);
    const lineQuoted = QUOTED_LINE_RE.test(raw);

    // 1. Explicit UI headers & bracketed notifications
    const bm = BRACKET_WRAPPED_RE.exec(raw);
    const insideBracket = bm ? (bm[1] ?? bm[2] ?? bm[3] ?? bm[4] ?? bm[5] ?? '').trim() : null;
    if (words <= 8 && STRONG_HEADER_RE.test(raw) && !isQuotedInvocation) {
      // Do not treat conversational dialogue quoting a term (e.g. "The 'Class Change' happened 5 minutes ago?"),
      // a mid-sentence remark ("An obvious system error."), or a trailing continuation line of prose
      // ("I get a random loot box every time I complete a | Daily quest." / "... in order | TO LEVEL UP!") as a UI header.
      const startsMidClause =
        /^(?:to|of|a|an|the|my|his|her|their|our|in|for|with|and|or|but|from|that|this|if|when)\s+/i.test(raw) &&
        !/^the\s+(?:main|sub|hidden|daily|emergency|secret|event|tutorial)\s+(?:quest|scenario)/i.test(raw);
      const headerPositionOk = insideBracket !== null || li <= 1 || /[:\[]/.test(raw) || /^your\s+approval\s+rating$/i.test(cleaned);
      const prevLine = li > 0 ? lines[li - 1].read.trim() : '';
      const prevContinuesSentence =
        li > 0 &&
        (/(?:['’]s|s['’]|,|\b(?:a|an|the|my|your|his|her|their|our|of|for|to|in|with|and|or))\s*$/i.test(prevLine) ||
          /^(an?|the|my|your|his|her|this|that|i\s+|we\s+|they\s+|he\s+|she\s+)/i.test(lines[0].read.trim()));
      const conversational =
        !insideBracket &&
        (lineQuoted ||
          isDialogueQuestion ||
          startsMidClause ||
          !headerPositionOk ||
          prevContinuesSentence);
      if (!conversational) {
        const s = insideBracket ? 0.65 : 0.55;
        if (s > headerScore) {
          headerScore = s;
          headerLabel = raw;
          headerLineIdx = li;
        }
      }
    } else if (insideBracket && wordCount(insideBracket) <= 4 && matchesTitleWord(stripDecor(insideBracket))) {
      if (0.6 > headerScore) {
        headerScore = 0.6;
        headerLabel = raw;
        headerLineIdx = li;
      }
    } else if (words <= 3 && !isQuotedInvocation && !lineQuoted && matchesTitleWord(cleaned)) {
      // A standalone UI title ("NOTIFICATION", "STATUS", "QUEST REWARD", "REMINDER", "DNOTICE") sitting as the
      // top header over body lines is much stronger than a lone shouted word in a 1-line speech balloon.
      const s = li === 0 && lines.length >= 2 ? 0.5 : 0.35;
      if (s > headerScore) {
        headerScore = s;
        headerLabel = raw;
        headerLineIdx = li;
      }
    }

    if (insideBracket && (insideBracket.match(/[A-Za-z]/g) ?? []).length >= 3) {
      hasBracketMsg = true;
      // Avoid double-counting a short bracketed title that already received the 0.60/0.65 header score.
      const isAlreadyBracketHeader = wordCount(insideBracket) <= 4 && (matchesTitleWord(stripDecor(insideBracket)) || STRONG_HEADER_RE.test(raw));
      if (!isAlreadyBracketHeader) bracketScore = Math.max(bracketScore, 0.35);
    }

    // 2. RPG stat & structured field lines
    let lineStat = false;
    if (LEVEL_RE.test(raw)) lineStat = true;
    if (STAT_KEY_RE.test(raw)) lineStat = true;
    if (RPG_FIELD_RE.test(raw)) lineStat = true;
    if (lineStat) {
      statHits++;
      statScore = Math.min(0.75, statScore + 0.25);
    }

    // 3. System notification phrasing (do not double-count a short standalone header line like "LEVEL UP!"
    // or "DAILY QUEST" as a second distinct cue kind unless it has additional sentence phrasing).
    if (SYSTEM_PHRASE_RE.test(raw) && !(li === headerLineIdx && headerScore >= 0.55 && words <= 4)) {
      phraseHits++;
      phraseScore = Math.min(0.7, phraseScore + 0.4);
    }

    // 4. Counters, timers, stat deltas, UI action buttons
    if (RATIO_COUNTER_RE.test(raw) || TIMER_RE.test(raw)) ratioOrTimerHits++;
    if (/[A-Za-z]/.test(raw)) {
      const deltas = raw.match(STAT_DELTA_RE);
      if (deltas) deltaHits += deltas.length;
    }
    if (INLINE_BUTTON_PAIR_RE.test(raw)) inlineButtonPair = true;
    const btn = isShortButton(raw);
    if (btn) buttons.add(btn);
  }

  // Catch UI headers and system notification sentences wrapped across consecutive lines
  // (e.g. "PLEASE CHOOSE YOUR\nCLASS HOLDER PATH.", "MESSAGE FROM\nTHE MANAGER", "HP HAS\nDECREASED.").
  if (!isQuotedInvocation && lines.length >= 2) {
    const top2 = lines.slice(0, 2).map((l) => l.read.trim()).filter(Boolean).join(' ');
    if (headerScore === 0 && wordCount(top2) <= 8 && !isDialogueQuestion && STRONG_HEADER_RE.test(top2)) {
      const conversational = /^(an?|the|my|his|her|this|that)\s+/i.test(lines[0].read.trim()) && !/^the\s+(main|sub|hidden|daily|emergency|event|tutorial)\s+(quest|scenario)/i.test(top2);
      if (!conversational) {
        headerScore = 0.55;
        headerLabel = top2;
      }
    }
    if (phraseHits < 2) {
      const clauses = joined.split(/[.!?]+/).map((s) => s.trim()).filter((s) => s.length >= 6);
      let clauseHits = 0;
      for (const cl of clauses) {
        if (headerScore >= 0.55 && cl.toLowerCase() === headerLabel.toLowerCase().replace(/[.!?]+$/, '').trim()) continue;
        if (SYSTEM_PHRASE_RE.test(cl)) clauseHits++;
      }
      if (clauseHits > phraseHits) {
        phraseHits = clauseHits;
        phraseScore = Math.min(0.7, Math.max(phraseScore, 0.4 * clauseHits));
      } else if (phraseHits === 0 && !(headerScore >= 0.55 && wordCount(joined) <= 4) && SYSTEM_PHRASE_RE.test(joined)) {
        phraseHits++;
        phraseScore = Math.min(0.7, phraseScore + 0.4);
      }
    }
    if (ratioOrTimerHits === 0 && TIMER_RE.test(joined)) ratioOrTimerHits++;
  }

  const hasButtonPair = inlineButtonPair || BUTTON_PAIRS.some(([a, bs]) => buttons.has(a) && bs.some((b) => buttons.has(b)));
  const hasPromptSingleButton =
    !hasButtonPair &&
    UI_PROMPT_Q_RE.test(joined) &&
    (buttons.has('yes') || buttons.has('accept') || buttons.has('ok') || buttons.has('confirm'));
  if (hasButtonPair) uiWidgetScore = Math.min(0.4, uiWidgetScore + 0.3);
  else if (hasPromptSingleButton) uiWidgetScore = Math.min(0.4, uiWidgetScore + 0.25);
  if (deltaHits >= 2) uiWidgetScore = Math.min(0.45, uiWidgetScore + 0.4);
  else if (deltaHits === 1 && lines.length <= 3) uiWidgetScore = Math.min(0.4, uiWidgetScore + 0.15);
  if (ratioOrTimerHits >= 3) uiWidgetScore = Math.min(0.45, uiWidgetScore + 0.35);
  else if (ratioOrTimerHits > 0) uiWidgetScore = Math.min(0.45, uiWidgetScore + Math.min(0.25, 0.15 * ratioOrTimerHits));

  // If a line matched both a stat key and a ratio (e.g. "HP: 1200/1200"), keep total balanced.
  if (statHits === 1 && ratioOrTimerHits === 1 && deltaHits === 0 && !hasButtonPair) uiWidgetScore = Math.min(uiWidgetScore, 0.1);

  if (headerScore > 0) cues.push(`header "${headerLabel}"`);
  if (bracketScore > 0) cues.push('bracketed message');
  if (statHits > 0) cues.push(`${statHits} stat/field line${statHits > 1 ? 's' : ''}`);
  if (phraseHits > 0) cues.push('system phrasing');
  if (hasButtonPair) cues.push('choice buttons');
  else if (deltaHits >= 2) cues.push(`${deltaHits} stat deltas`);
  else if (ratioOrTimerHits > 0 && uiWidgetScore > 0) cues.push('progress/timer');

  const hasTabularColumns = hasTabularLayout(lines);
  if (hasTabularColumns) cues.push('tabular layout');

  const cueKinds =
    (headerScore > 0 ? 1 : 0) +
    (bracketScore > 0 || (hasBracketMsg && headerScore >= 0.6) ? 1 : 0) +
    (statScore > 0 ? 1 : 0) +
    (phraseScore > 0 ? 1 : 0) +
    (uiWidgetScore > 0 ? 1 : 0) +
    (hasTabularColumns ? 1 : 0);

  const score = headerScore + bracketScore + statScore + phraseScore + uiWidgetScore;
  return { score: round3(score), cueKinds, cues, excluded: false, hasTabularColumns };
}

// ---------------------------------------------------------------- visual analysis & frame detection

function rgbDiff(rgb: Uint8Array, i1: number, i2: number): number {
  const dr = Math.abs(rgb[i1] - rgb[i2]);
  const dg = Math.abs(rgb[i1 + 1] - rgb[i2 + 1]);
  const db = Math.abs(rgb[i1 + 2] - rgb[i2 + 2]);
  return dr > dg ? (dr > db ? dr : db) : dg > db ? dg : db;
}

function rgbDist(a: [number, number, number], b: [number, number, number]): number {
  return Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]) + Math.abs(a[2] - b[2]);
}

/** Sample median RGB of the outer frames of the lines inside a candidate window, plus ink polarity/chroma. */
function sampleBackgroundRgb(
  strip: Strip,
  lines: TextLine[],
): { bgRgb: [number, number, number]; bgGray: number; lightInk: boolean; chromaticInk: boolean } {
  const { rgb, gray, width, height } = strip;
  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  let inkLight = 0;
  let inkDark = 0;
  const inkRgbs: [number, number, number][] = [];
  for (const l of lines) {
    const x0 = Math.max(0, Math.floor(l.x0));
    const x1 = Math.min(width, Math.ceil(l.x1));
    const y0 = Math.max(0, Math.floor(l.y0));
    const y1 = Math.min(height, Math.ceil(l.y1));
    const w = x1 - x0;
    const h = y1 - y0;
    if (w < 4 || h < 4) continue;
    const mx = Math.max(2, Math.round(0.12 * w));
    const my = Math.max(2, Math.round(0.2 * h));
    const sx = Math.max(1, Math.floor(w / 16));
    const sy = Math.max(1, Math.floor(h / 8));
    for (let y = y0; y < y1; y += sy) {
      const topOrBot = y < y0 + my || y >= y1 - my;
      for (let x = x0; x < x1; x += sx) {
        const idx = (y * width + x) * 3;
        if (topOrBot || x < x0 + mx || x >= x1 - mx) {
          rs.push(rgb[idx]);
          gs.push(rgb[idx + 1]);
          bs.push(rgb[idx + 2]);
        } else {
          const g = gray[y * width + x];
          const diff = Math.abs(g - l.bg);
          if (diff >= 35) {
            if (g - l.bg >= 35) inkLight++;
            else inkDark++;
            inkRgbs.push([rgb[idx], rgb[idx + 1], rgb[idx + 2]]);
          }
        }
      }
    }
  }
  if (!rs.length) {
    const g = lines.length ? Math.round(median(lines.map((l) => l.bg))) : 240;
    return { bgRgb: [g, g, g], bgGray: g, lightInk: false, chromaticInk: false };
  }
  const r = Math.round(median(rs));
  const g = Math.round(median(gs));
  const b = Math.round(median(bs));
  const bgGray = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
  const bgChroma = Math.max(r, g, b) - Math.min(r, g, b);
  const minInkChroma = Math.max(45, bgChroma + 30);
  let inkChroma = 0;
  for (const [pr, pg, pb] of inkRgbs) {
    const pmx = Math.max(pr, pg, pb);
    const pmn = Math.min(pr, pg, pb);
    if (pmx >= 110 && pmx - pmn >= minInkChroma) inkChroma++;
  }
  return {
    bgRgb: [r, g, b],
    bgGray,
    lightInk: inkLight > inkDark && inkLight >= 4,
    chromaticInk: inkRgbs.length >= 8 && inkChroma >= 6 && inkChroma / inkRgbs.length >= 0.25,
  };
}

/** True when a flat strip-width gutter separates rows yA (above) and yB (below). */
function hasGutterBetween(flat: Uint8Array | undefined, yA: number, yB: number): boolean {
  if (!flat || yB <= yA) return false;
  const minGutter = config.rows.minGutterPx;
  let run = 0;
  const lo = Math.max(0, Math.floor(yA));
  const hi = Math.min(flat.length, Math.ceil(yB));
  for (let y = lo; y < hi; y++) {
    if (flat[y]) {
      if (++run >= minGutter) return true;
    } else run = 0;
  }
  return false;
}

/** Measure how well row y looks like a horizontal border across [x0, x1). */
function horizontalBorderCoverage(rgb: Uint8Array, width: number, height: number, y: number, x0: number, x1: number): number {
  const c = config.systemWindows;
  if (y < 5 || y >= height - 5 || x1 - x0 < 12) return 0;
  const step = Math.max(2, Math.floor((x1 - x0) / 80));
  let hits = 0;
  let n = 0;
  for (let x = x0; x < x1; x += step) {
    n++;
    const i0 = (y * width + x) * 3;
    const up2 = ((y - 2) * width + x) * 3;
    const dn2 = ((y + 2) * width + x) * 3;
    const up4 = ((y - 4) * width + x) * 3;
    const dn4 = ((y + 4) * width + x) * 3;
    const edge = Math.max(rgbDiff(rgb, up2, dn2), rgbDiff(rgb, up4, dn4));
    const stroke = Math.min(rgbDiff(rgb, i0, up4), rgbDiff(rgb, i0, dn4));
    if (edge >= c.edgeContrast || stroke >= c.strokeContrast) hits++;
  }
  return n ? hits / n : 0;
}

/** Measure how well column x looks like a vertical border across [y0, y1). */
function verticalBorderCoverage(rgb: Uint8Array, width: number, height: number, x: number, y0: number, y1: number): number {
  const c = config.systemWindows;
  if (x < 5 || x >= width - 5 || y1 - y0 < 12) return 0;
  const step = Math.max(2, Math.floor((y1 - y0) / 80));
  let hits = 0;
  let n = 0;
  for (let y = y0; y < y1; y += step) {
    n++;
    const i0 = (y * width + x) * 3;
    const lt2 = (y * width + (x - 2)) * 3;
    const rt2 = (y * width + (x + 2)) * 3;
    const lt4 = (y * width + (x - 4)) * 3;
    const rt4 = (y * width + (x + 4)) * 3;
    const edge = Math.max(rgbDiff(rgb, lt2, rt2), rgbDiff(rgb, lt4, rt4));
    const stroke = Math.min(rgbDiff(rgb, i0, lt4), rgbDiff(rgb, i0, rt4));
    if (edge >= c.edgeContrast || stroke >= c.strokeContrast) hits++;
  }
  return n ? hits / n : 0;
}

/**
 * Search outward from `textRect` for a crisp 4-sided rectangular UI border (works on solid,
 * dark, chromatic and semi-transparent glowing system windows). When `bgRgb` is provided, skips
 * internal decorative dividers (where both sides match `bgRgb`) to snap to the true outer border.
 * Never crosses a strip gutter.
 */
export function findWindowFrame(
  strip: Strip,
  textRect: Rect,
  flat?: Uint8Array,
  bgRgb?: [number, number, number],
): { rect: Rect; score: number } | null {
  const c = config.systemWindows;
  const { rgb, width, height } = strip;
  const tx0 = Math.max(5, Math.floor(textRect.x0));
  const tx1 = Math.min(width - 6, Math.ceil(textRect.x1));
  const ty0 = Math.max(5, Math.floor(textRect.y0));
  const ty1 = Math.min(height - 6, Math.ceil(textRect.y1));
  if (tx1 - tx0 < 16 || ty1 - ty0 < 12) return null;

  const reachX = Math.round(c.frameReachX * width);
  const reachY = Math.round(c.frameReachY * width);
  const yMin = Math.max(5, ty0 - reachY);
  const yMax = Math.min(height - 6, ty1 + reachY);
  const xMin = Math.max(5, tx0 - reachX);
  const xMax = Math.min(width - 6, tx1 + reachX);

  /** Fraction of sampled exterior pixels at offset `dir * 8` that diverge from the window's bgRgb. */
  const outerDivergesH = (y: number, dir: -1 | 1, a: number, b: number): number => {
    if (!bgRgb) return 1;
    const ey = Math.max(0, Math.min(height - 1, y + dir * 10));
    const step = Math.max(2, Math.floor((b - a) / 60));
    let n = 0;
    let diff = 0;
    for (let x = a; x < b; x += step) {
      n++;
      const idx = (ey * width + x) * 3;
      const d = Math.abs(rgb[idx] - bgRgb[0]) + Math.abs(rgb[idx + 1] - bgRgb[1]) + Math.abs(rgb[idx + 2] - bgRgb[2]);
      if (d >= 55) diff++;
    }
    return n ? diff / n : 0;
  };

  const outerDivergesV = (x: number, dir: -1 | 1, a: number, b: number): number => {
    if (!bgRgb) return 1;
    const ex = Math.max(0, Math.min(width - 1, x + dir * 10));
    const step = Math.max(2, Math.floor((b - a) / 60));
    let n = 0;
    let diff = 0;
    for (let y = a; y < b; y += step) {
      n++;
      const idx = (y * width + ex) * 3;
      const d = Math.abs(rgb[idx] - bgRgb[0]) + Math.abs(rgb[idx + 1] - bgRgb[1]) + Math.abs(rgb[idx + 2] - bgRgb[2]);
      if (d >= 55) diff++;
    }
    return n ? diff / n : 0;
  };

  const findPeaksH = (start: number, end: number, dir: -1 | 1): number[] => {
    const peaks: { pos: number; cov: number; outer: boolean }[] = [];
    let flatRun = 0;
    const minGutter = config.rows.minGutterPx;
    for (let y = start; dir < 0 ? y >= end : y <= end; y += dir) {
      if (flat) {
        if (flat[y]) {
          if (++flatRun >= minGutter) break;
        } else flatRun = 0;
      }
      const cov = horizontalBorderCoverage(rgb, width, height, y, tx0, tx1);
      if (cov < c.borderCoverage) continue;
      const outer = outerDivergesH(y, dir, tx0, tx1) >= 0.5;
      const prev = peaks[peaks.length - 1];
      if (prev && Math.abs(y - prev.pos) <= 24) {
        if (cov >= prev.cov - 0.08 || (outer && !prev.outer)) {
          prev.pos = y;
          prev.cov = Math.max(prev.cov, cov);
          prev.outer = prev.outer || outer;
        }
      } else {
        peaks.push({ pos: y, cov, outer });
      }
    }
    return peaks
      .sort((a, b) => Number(b.outer) - Number(a.outer) || Math.abs(b.pos - start) - Math.abs(a.pos - start))
      .slice(0, 4)
      .map((p) => p.pos);
  };

  const findPeaksV = (start: number, end: number, dir: -1 | 1, yTop: number, yBot: number): number[] => {
    const peaks: { pos: number; cov: number; outer: boolean }[] = [];
    for (let x = start; dir < 0 ? x >= end : x <= end; x += dir) {
      const cov = verticalBorderCoverage(rgb, width, height, x, yTop + 4, yBot - 4);
      if (cov < c.borderCoverage) continue;
      const outer = outerDivergesV(x, dir, yTop + 4, yBot - 4) >= 0.5;
      const prev = peaks[peaks.length - 1];
      if (prev && Math.abs(x - prev.pos) <= 24) {
        if (cov >= prev.cov - 0.08 || (outer && !prev.outer)) {
          prev.pos = x;
          prev.cov = Math.max(prev.cov, cov);
          prev.outer = prev.outer || outer;
        }
      } else {
        peaks.push({ pos: x, cov, outer });
      }
    }
    return peaks
      .sort((a, b) => Number(b.outer) - Number(a.outer) || Math.abs(b.pos - start) - Math.abs(a.pos - start))
      .slice(0, 4)
      .map((p) => p.pos);
  };

  const topCands = findPeaksH(ty0 - 2, yMin, -1);
  const botCands = findPeaksH(ty1 + 2, yMax, 1);
  if (!topCands.length || !botCands.length) return null;

  for (const yTop of topCands) {
    for (const yBot of botCands) {
      if (yBot - yTop < 20) continue;
      const leftCands = findPeaksV(tx0 - 2, xMin, -1, yTop, yBot);
      const rightCands = findPeaksV(tx1 + 2, xMax, 1, yTop, yBot);
      for (const xLeft of leftCands) {
        for (const xRight of rightCands) {
          if (xRight - xLeft < 24) continue;
          // Check straight-edge coverage both near full corners (sharp rectangular boxes) and inset
          // up to 14% of the shorter side (chamfered/beveled/ornate-corner/rounded UI boxes);
          // elliptical speech ovals fail both.
          const minDim = Math.min(xRight - xLeft, yBot - yTop);
          const covFor = (ins: number) =>
            Math.min(
              horizontalBorderCoverage(rgb, width, height, yTop, xLeft + ins, xRight - ins),
              horizontalBorderCoverage(rgb, width, height, yBot, xLeft + ins, xRight - ins),
              verticalBorderCoverage(rgb, width, height, xLeft, yTop + ins, yBot - ins),
              verticalBorderCoverage(rgb, width, height, xRight, yTop + ins, yBot - ins),
            );
          const insetSmall = Math.min(6, Math.floor(minDim / 6));
          const insetBevel = Math.min(28, Math.max(insetSmall, Math.floor(0.14 * minDim)));
          const minCov = insetBevel > insetSmall ? Math.max(covFor(insetSmall), covFor(insetBevel)) : covFor(insetSmall);
          if (minCov >= c.borderCoverage) {
            return {
              rect: pad({ x0: xLeft, y0: yTop, x1: xRight + 1, y1: yBot + 1 }, 2, width, height),
              score: round3(minCov),
            };
          }
        }
      }
    }
  }
  return null;
}

/**
 * Check whether a traced balloon region is rectangular (connected interior fills corners) vs
 * oval/round. Uses a bounded flood-fill inside `bubble` starting from `lines` so a white oval
 * speech balloon sitting on a white panel background (where pixels OUTSIDE the oval stroke are
 * also white!) is never mistaken for a filled rectangle.
 */
function isRectangularBubble(
  gray: Uint8Array,
  width: number,
  height: number,
  bubble: Rect,
  lines: TextLine[],
  bg: number,
): boolean {
  const bw = bubble.x1 - bubble.x0;
  const bh = bubble.y1 - bubble.y0;
  if (bw < 32 || bh < 24) return false;
  // Strip off balloonMargin added by traceRegion so we sample just inside the box.
  const margin = Math.min(Math.round(config.text.balloonMargin * width) + 2, Math.floor(Math.min(bw, bh) * 0.15));
  const ix0 = Math.max(0, Math.floor(bubble.x0 + margin));
  const iy0 = Math.max(0, Math.floor(bubble.y0 + margin));
  const ix1 = Math.min(width, Math.ceil(bubble.x1 - margin));
  const iy1 = Math.min(height, Math.ceil(bubble.y1 - margin));
  const iw = ix1 - ix0;
  const ih = iy1 - iy0;
  if (iw < 20 || ih < 16) return false;

  const s = iw * ih > 160_000 ? 2 : 1;
  const rw = Math.ceil(iw / s);
  const rh = Math.ceil(ih / s);
  const tol = config.text.balloonTolerance;
  // At s=2 require both diagonal pixels in the 2×2 cell to match bg so flood-fill never jumps a 1px outline.
  const inBg = (cx: number, cy: number): boolean => {
    const px = Math.min(width - 1, ix0 + cx * s);
    const py = Math.min(height - 1, iy0 + cy * s);
    if (Math.abs(gray[py * width + px] - bg) > tol) return false;
    if (s === 2) {
      const px2 = Math.min(width - 1, px + 1);
      const py2 = Math.min(height - 1, py + 1);
      if (Math.abs(gray[py2 * width + px2] - bg) > tol) return false;
    }
    return true;
  };

  const seen = new Uint8Array(rw * rh);
  const inText = new Uint8Array(rw * rh);
  const stack: number[] = [];
  for (const l of lines) {
    const lx0 = Math.max(0, Math.floor((l.x0 - ix0) / s));
    const lx1 = Math.min(rw, Math.ceil((l.x1 - ix0) / s));
    const ly0 = Math.max(0, Math.floor((l.y0 - iy0) / s));
    const ly1 = Math.min(rh, Math.ceil((l.y1 - iy0) / s));
    for (let cy = ly0; cy < ly1; cy++) {
      const off = cy * rw;
      for (let cx = lx0; cx < lx1; cx++) {
        const idx = off + cx;
        inText[idx] = 1;
        if (!seen[idx] && inBg(cx, cy)) {
          seen[idx] = 1;
          stack.push(idx);
        }
      }
    }
  }
  if (!stack.length) return false;

  while (stack.length) {
    const i = stack.pop()!;
    const cx = i % rw;
    const cy = (i - cx) / rw;
    if (cx > 0 && !seen[i - 1] && inBg(cx - 1, cy)) {
      seen[i - 1] = 1;
      stack.push(i - 1);
    }
    if (cx < rw - 1 && !seen[i + 1] && inBg(cx + 1, cy)) {
      seen[i + 1] = 1;
      stack.push(i + 1);
    }
    if (cy > 0 && !seen[i - rw] && inBg(cx, cy - 1)) {
      seen[i - rw] = 1;
      stack.push(i - rw);
    }
    if (cy < rh - 1 && !seen[i + rw] && inBg(cx, cy + 1)) {
      seen[i + rw] = 1;
      stack.push(i + rw);
    }
  }

  const total = rw * rh;
  let filled = 0;
  for (let i = 0; i < total; i++) {
    if (seen[i] || inText[i]) filled++;
  }
  if (filled / total < config.systemWindows.rectFillMin) return false;

  // Corner check: in a rectangle (even slightly rounded/chamfered), connected interior reaches
  // the inset corners; in an oval/round speech bubble it does not.
  const ox = Math.max(0, Math.round(0.02 * rw));
  const oy = Math.max(0, Math.round(0.02 * rh));
  const cw = Math.max(2, Math.round(0.11 * rw));
  const ch = Math.max(2, Math.round(0.11 * rh));
  const corners: [number, number, number, number][] = [
    [ox, oy, Math.min(rw, ox + cw), Math.min(rh, oy + ch)],
    [Math.max(0, rw - ox - cw), oy, rw - ox, Math.min(rh, oy + ch)],
    [ox, Math.max(0, rh - oy - ch), Math.min(rw, ox + cw), rh - oy],
    [Math.max(0, rw - ox - cw), Math.max(0, rh - oy - ch), rw - ox, rh - oy],
  ];
  let filledCorners = 0;
  for (const [x0, y0, x1, y1] of corners) {
    let cn = 0;
    let cf = 0;
    for (let cy = y0; cy < y1; cy++) {
      const off = cy * rw;
      for (let cx = x0; cx < x1; cx++) {
        cn++;
        if (seen[off + cx] || inText[off + cx]) cf++;
      }
    }
    if (cn > 0 && cf / cn >= 0.55) filledCorners++;
  }
  return filledCorners >= 3;
}

/** True when a detected 4-sided frame has a bright glowing chromatic border (e.g. neon cyan/red/gold/purple HUD around a dark box). */
function hasGlowingChromaticBorder(rgb: Uint8Array, width: number, height: number, frame: Rect): boolean {
  const x0 = Math.max(3, Math.floor(frame.x0));
  const x1 = Math.min(width - 4, Math.ceil(frame.x1) - 1);
  const y0 = Math.max(3, Math.floor(frame.y0));
  const y1 = Math.min(height - 4, Math.ceil(frame.y1) - 1);
  if (x1 - x0 < 20 || y1 - y0 < 20) return false;
  // Bucket glowing border pixels by dominant hue channel (0=R, 1=G, 2=B) so random multi-colored
  // background art around a black narration box does not fake a uniform glowing UI border.
  const domBuckets = [0, 0, 0];
  const glowingAt = (x: number, y: number, dx: number, dy: number): boolean => {
    // Sample on and just inside the border stroke (k in -2..4 along inward normal) so outer
    // background art around an un-glowing box does not fake a glowing UI border.
    for (let k = -2; k <= 4; k += 2) {
      const px = Math.max(0, Math.min(width - 1, x + k * dx));
      const py = Math.max(0, Math.min(height - 1, y + k * dy));
      const i = (py * width + px) * 3;
      const r = rgb[i];
      const g = rgb[i + 1];
      const b = rgb[i + 2];
      const mx = Math.max(r, g, b);
      const mn = Math.min(r, g, b);
      if (mx >= 95 && mx - mn >= 38) {
        domBuckets[r >= g && r >= b ? 0 : g >= b ? 1 : 2]++;
        return true;
      }
    }
    return false;
  };
  let n = 0;
  let hits = 0;
  let topN = 0;
  let topHits = 0;
  const sx = Math.max(4, Math.floor((x1 - x0) / 40));
  for (let x = x0 + 6; x < x1 - 6; x += sx) {
    n += 2;
    topN++;
    if (glowingAt(x, y0, 0, 1)) {
      hits++;
      topHits++;
    }
    if (glowingAt(x, y1, 0, -1)) hits++;
  }
  const sy = Math.max(4, Math.floor((y1 - y0) / 40));
  for (let y = y0 + 6; y < y1 - 6; y += sy) {
    n += 2;
    if (glowingAt(x0, y, 1, 0)) hits++;
    if (glowingAt(x1, y, -1, 0)) hits++;
  }
  if (!n || hits === 0) return false;
  const domShare = Math.max(...domBuckets) / hits;
  if (domShare < 0.5) return false;
  // Either a consistent 4-sided glowing border, or a bright colored top header bar (e.g. neon accent strip).
  return hits / n >= 0.35 || (topN >= 6 && topHits / topN >= 0.7);
}

const FLOATING_SFX_TOP_RE = /^\s*(ding|dtng|tring|ping|beep|bzz+t?)\s*[!~.]*$/i;

/** Analyze visual UI cues of a candidate window (colour, dark theme, rectangularity, 4-sided frame). */
export function analyzeWindowVisuals(
  strip: Strip,
  textRect: Rect,
  lines: TextLine[],
  bubble: Rect | null,
  flat?: Uint8Array,
): WindowVisuals {
  const c = config.systemWindows;
  const { bgRgb, bgGray, lightInk, chromaticInk } = sampleBackgroundRgb(strip, lines);
  const [r, g, b] = bgRgb;
  const chroma = Math.max(r, g, b) - Math.min(r, g, b);
  // Warm ivory/cream speech balloons (e.g. 252,244,225) are not chromatic system UI.
  const warmCream = r >= 220 && g >= 200 && b >= 170 && r >= b;
  const isChromaticUi = chroma >= c.uiChromaMin && !warmCream;
  const isDarkUi = bgGray <= c.darkBgMax && (lightInk || bgGray <= 55);
  const bubbleRect = bubble !== null && isRectangularBubble(strip.gray, strip.width, strip.height, bubble, lines, bgGray);
  // An enclosed non-rectangular white/cream bubble is a speech balloon: do not search past its
  // oval outline onto the surrounding comic panel's rectangular border.
  const isEnclosedWhiteOval = bubble !== null && !bubbleRect && bgGray >= 220 && !isChromaticUi;
  let detected = isEnclosedWhiteOval ? null : findWindowFrame(strip, textRect, flat, bgRgb);
  // If a stylized "DING" / "TRING" SFX floats just above the top border of a system window,
  // retry frame search on the body lines below so the window border snaps cleanly.
  if (!detected && !isEnclosedWhiteOval && lines.length >= 2 && FLOATING_SFX_TOP_RE.test(lines[0].read.trim())) {
    const bodyRect = lines.slice(1).map((l) => l as Rect).reduce(union);
    detected = findWindowFrame(strip, bodyRect, flat, bgRgb);
  }
  const frame = detected?.rect ?? null;
  const rectBorderScore = detected?.score ?? 0;
  // Glowing chromatic neon borders appear around dark/mid-tone UI boxes, not white narration boxes over colorful art.
  const glowingBorder = frame !== null && !isChromaticUi && bgGray <= 145 && hasGlowingChromaticBorder(strip.rgb, strip.width, strip.height, frame);

  let score = 0;
  const cues: string[] = [];
  if (frame && bubbleRect) {
    score += 0.4;
    cues.push('framed rectangular box');
  } else if (frame) {
    score += 0.35;
    cues.push('rectangular UI frame');
  } else if (bubbleRect) {
    score += 0.3;
    cues.push('rectangular box');
  }
  if (isChromaticUi) {
    score += 0.3;
    cues.push(b > r + 12 ? 'blue/cyan UI tint' : r > b + 16 && r > g + 16 ? 'red UI tint' : 'chromatic UI tint');
  } else if (glowingBorder) {
    score += 0.3;
    cues.push('glowing chromatic border');
  } else if (isDarkUi) {
    score += 0.15;
    cues.push('dark UI background');
  }
  if (chromaticInk && (frame !== null || bubbleRect)) {
    score += 0.2;
    cues.push('chromatic UI text');
  }

  const whiteOval = isEnclosedWhiteOval;
  return {
    bgRgb,
    bgGray,
    chroma,
    isChromaticUi: isChromaticUi || glowingBorder,
    isDarkUi,
    bubbleRect,
    whiteOval,
    frame,
    rectBorderScore,
    score: round3(Math.min(1, score)),
    cues,
  };
}

// ---------------------------------------------------------------- candidate grouping & separation

interface WorkItem {
  blockIndex: number | null; // null for synthetic stat-noise items
  lines: number[];
  text: Rect;
  bubble: Rect | null;
  textCue: TextCueResult;
  visuals: WindowVisuals;
  lockedSpeech: boolean;
  isStatNoise: boolean;
}

/** Group standalone confident RPG stat-noise lines into candidate items (same proximity as buildBlocks). */
function groupStatNoiseLines(lines: TextLine[], usedLines: Set<number>): number[][] {
  const t = config.text;
  const cand = lines.map((_, i) => i).filter((i) => !usedLines.has(i) && isSystemStatNoiseLine(lines[i]));
  if (!cand.length) return [];
  const parent = new Map<number, number>(cand.map((i) => [i, i]));
  const find = (i: number): number => {
    while (parent.get(i) !== i) i = parent.get(i)!;
    return i;
  };
  for (let a = 0; a < cand.length; a++) {
    for (let b = a + 1; b < cand.length; b++) {
      const p = lines[cand[a]];
      const q = lines[cand[b]];
      const lh = Math.min(p.y1 - p.y0, q.y1 - q.y0);
      const vGap = Math.max(p.y0, q.y0) - Math.min(p.y1, q.y1);
      const hGap = Math.max(p.x0, q.x0) - Math.min(p.x1, q.x1);
      if (vGap <= t.joinGapLines * lh && hGap <= lh) {
        parent.set(find(cand[a]), find(cand[b]));
      }
    }
  }
  const groups = new Map<number, number[]>();
  for (const i of cand) {
    const r = find(i);
    groups.set(r, [...(groups.get(r) ?? []), i]);
  }
  return [...groups.values()];
}

function passesSystemWindow(textCue: TextCueResult, visuals: WindowVisuals): boolean {
  const c = config.systemWindows;
  if (textCue.excluded) return false;
  if (textCue.score < c.minTextScore) return false;
  const visualTotal = Math.min(1, visuals.score + (textCue.hasTabularColumns ? 0.15 : 0));
  if (visuals.whiteOval) {
    return textCue.score >= c.whiteOvalTextScore && textCue.cueKinds >= 2;
  }
  // Passing on text alone (with no visual UI box/frame/tint) requires at least 2 distinct system
  // cue categories so a plain white author note repeating one RPG term never becomes a system window.
  if (textCue.score >= c.strongTextScore && (visualTotal > 0 || textCue.cueKinds >= 2)) return true;
  if (textCue.score >= c.textWithVisual && visualTotal >= c.minVisualWithText) return true;
  if (textCue.score >= 0.4 && visualTotal >= 0.45) return true;
  if (textCue.score >= c.minTextScore && visualTotal >= c.strongVisualScore) return true;
  return false;
}

/**
 * Separate manhwa/webtoon system windows from dialogue blocks.
 * Pure: returns new lines/blocks arrays and the detected SystemWindows.
 */
export function detectSystemWindows(
  strip: Strip,
  lines: TextLine[],
  blocks: TextBlock[],
  flat?: Uint8Array,
): SystemWindowSeparation {
  const c = config.systemWindows;
  if (!c.enabled) return { lines, blocks, systemWindows: [] };

  const { width, height } = strip;
  const usedByBlocks = new Set<number>();
  const items: WorkItem[] = [];

  for (const [bi, b] of blocks.entries()) {
    for (const li of b.lines) usedByBlocks.add(li);
    const bLines = b.lines.map((i) => lines[i]).filter(Boolean);
    const textCue = scoreSystemText(bLines);
    if (textCue.excluded) continue;
    const visuals = analyzeWindowVisuals(strip, b.text, bLines, b.bubble, flat);
    const lockedSpeech = visuals.whiteOval && (textCue.score === 0 || (textCue.score < 0.5 && textCue.cueKinds <= 1));
    items.push({
      blockIndex: bi,
      lines: [...b.lines],
      text: b.text,
      bubble: b.bubble,
      textCue,
      visuals,
      lockedSpeech,
      isStatNoise: false,
    });
  }

  // Also allow confident stat/gauge OCR lines ('HP: 1200/1200', 'Lv. 18', 'STR: 148') to join or form system windows.
  for (const grp of groupStatNoiseLines(lines, usedByBlocks)) {
    const gLines = grp.map((i) => lines[i]);
    const text = gLines.map((l) => l as Rect).reduce(union);
    const textCue = scoreSystemText(gLines);
    if (textCue.excluded) continue;
    const visuals = analyzeWindowVisuals(strip, text, gLines, null, flat);
    items.push({
      blockIndex: null,
      lines: grp.sort((a, b) => a - b),
      text,
      bubble: null,
      textCue,
      visuals,
      lockedSpeech: false,
      isStatNoise: true,
    });
  }

  if (!items.length) return { lines, blocks, systemWindows: [] };

  // Group sibling blocks/fragments that belong to the same visual system window
  // (e.g. 2-column stat tables, divider-split headers, bottom ACCEPT/DECLINE buttons).
  const parent = items.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) i = parent[i];
    return i;
  };
  const join = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[ra] = rb;
  };

  const itemHasFragmentCue = (it: WorkItem) =>
    it.textCue.score > 0 || it.isStatNoise || it.lines.every((i) => isShortUiFragment(lines[i].read));

  for (let i = 0; i < items.length; i++) {
    const a = items[i];
    if (a.lockedSpeech) continue;
    for (let j = i + 1; j < items.length; j++) {
      const b = items[j];
      if (b.lockedSpeech) continue;

      const vGap = Math.max(a.text.y0, b.text.y0) - Math.min(a.text.y1, b.text.y1);
      if (vGap > 0) {
        const yLo = Math.min(a.text.y1, b.text.y1);
        const yHi = Math.max(a.text.y0, b.text.y0);
        if (hasGutterBetween(flat, yLo, yHi)) continue;
      }

      // Case 1: one item's detected rectangular UI frame (or rectangular traced box) encloses the other.
      const aBox = a.visuals.frame ?? (a.visuals.bubbleRect ? a.bubble : null);
      const bBox = b.visuals.frame ?? (b.visuals.bubbleRect ? b.bubble : null);
      const aFrameHoldsB =
        aBox !== null &&
        (() => {
          const ov = intersect(aBox, b.text);
          return ov !== null && area(ov) >= 0.5 * area(b.text);
        })();
      const bFrameHoldsA =
        bBox !== null &&
        (() => {
          const ov = intersect(bBox, a.text);
          return ov !== null && area(ov) >= 0.5 * area(a.text);
        })();
      if (aFrameHoldsB || bFrameHoldsA) {
        join(i, j);
        continue;
      }

      // Case 2: spatial + colour coherence between system-window fragments (2-column stats, header+body, buttons).
      // Do not merge two separate stacked popup windows that each already have their own non-overlapping frame.
      if (a.visuals.frame && b.visuals.frame && !intersect(a.visuals.frame, b.visuals.frame)) continue;
      const hGap = Math.max(a.text.x0, b.text.x0) - Math.min(a.text.x1, b.text.x1);
      const sideBySide = overlapY(a.text, b.text) > 0 && hGap <= c.groupGapX * width;
      const stacked = vGap >= 0 && vGap <= c.groupGapY * width && hGap <= 0.25 * width;
      if (!sideBySide && !stacked) continue;

      const sameUiHue =
        a.visuals.isChromaticUi &&
        b.visuals.isChromaticUi &&
        ((a.visuals.bgRgb[2] > a.visuals.bgRgb[0] + 12 && b.visuals.bgRgb[2] > b.visuals.bgRgb[0] + 12) ||
          (a.visuals.bgRgb[0] > a.visuals.bgRgb[2] + 16 && b.visuals.bgRgb[0] > b.visuals.bgRgb[2] + 16));
      const colorMatch =
        (rgbDist(a.visuals.bgRgb, b.visuals.bgRgb) <= (sameUiHue ? 130 : 75) &&
          Math.abs(a.visuals.bgGray - b.visuals.bgGray) <= (sameUiHue ? 65 : 40)) ||
        (a.visuals.isDarkUi && b.visuals.isDarkUi && Math.abs(a.visuals.bgGray - b.visuals.bgGray) <= 45);
      if (!colorMatch) continue;

      const aSys = a.textCue.score >= 0.25 || a.isStatNoise;
      const bSys = b.textCue.score >= 0.25 || b.isStatNoise;
      if (!aSys && !bSys) continue;

      const otherOk =
        (aSys && (itemHasFragmentCue(b) || ((a.visuals.isChromaticUi || a.visuals.isDarkUi) && b.lines.length <= 4))) ||
        (bSys && (itemHasFragmentCue(a) || ((b.visuals.isChromaticUi || b.visuals.isDarkUi) && a.lines.length <= 4)));
      if (otherOk) join(i, j);
    }
  }

  const grouped = new Map<number, WorkItem[]>();
  for (let i = 0; i < items.length; i++) {
    const r = find(i);
    grouped.set(r, [...(grouped.get(r) ?? []), items[i]]);
  }

  const claimedBlockIdx = new Set<number>();
  const claimedLineIdx = new Set<number>();
  const rawWindows: SystemWindow[] = [];

  for (const grp of grouped.values()) {
    const lineSet = new Set<number>();
    const blockIndices: number[] = [];
    for (const it of grp) {
      for (const li of it.lines) lineSet.add(li);
      if (it.blockIndex !== null) blockIndices.push(it.blockIndex);
    }
    let lineIndices = [...lineSet].sort((a, b) => a - b);
    let grpLines = lineIndices.map((i) => lines[i]);
    let groupText = grpLines.map((l) => l as Rect).reduce(union);
    const bubbles = grp.map((it) => it.bubble).filter((b): b is Rect => b !== null);
    const unifiedBubble = bubbles.length === grp.length && bubbles.length > 0 ? bubbles.reduce(union) : bubbles.length === 1 ? bubbles[0] : null;

    let textCue = scoreSystemText(grpLines);
    let visuals = analyzeWindowVisuals(strip, groupText, grpLines, unifiedBubble, flat);
    // If grouping staggered/cascading popups loses a single outer rectangle, preserve the strongest
    // verified sub-item frame so grouping never degrades a passing framed window.
    if (!visuals.frame && grp.length > 1) {
      const bestSub = grp
        .filter((it) => it.visuals.frame !== null)
        .sort((a, b) => b.visuals.score - a.visuals.score)[0];
      if (bestSub && bestSub.visuals.score > visuals.score) {
        visuals = { ...visuals, score: bestSub.visuals.score, cues: bestSub.visuals.cues };
      }
    }
    if (!passesSystemWindow(textCue, visuals)) continue;

    // Pick the tightest verified visual frame covering the group.
    let frame = visuals.frame ?? (visuals.bubbleRect ? unifiedBubble : null);
    if (!frame) {
      const subFrames = grp.map((it) => it.visuals.frame).filter((f): f is Rect => f !== null);
      if (subFrames.length) frame = subFrames.reduce(union);
    }

    // If a crisp 4-sided frame was found, absorb any remaining non-locked interior blocks or confident
    // numeric/label noise lines sitting inside that frame (e.g. description prose or standalone stat values).
    if (frame) {
      for (const [bi, b] of blocks.entries()) {
        if (claimedBlockIdx.has(bi) || blockIndices.includes(bi)) continue;
        const ov = intersect(frame, b.text);
        if (!ov || area(ov) < 0.8 * area(b.text)) continue;
        const bLines = b.lines.map((i) => lines[i]);
        if (scoreSystemText(bLines).excluded) continue;
        // Do not swallow an unrelated white oval speech balloon merely overlapping a corner.
        const bVis = analyzeWindowVisuals(strip, b.text, bLines, b.bubble, flat);
        if (bVis.whiteOval && scoreSystemText(bLines).score === 0) continue;
        blockIndices.push(bi);
        for (const li of b.lines) lineSet.add(li);
      }
      for (const [li, l] of lines.entries()) {
        if (lineSet.has(li) || l.kind !== 'noise' || l.readConf < 0.6) continue;
        if (!/[A-Za-z0-9]/.test(l.read) || isCreditText(l.read)) continue;
        const cx = (l.x0 + l.x1) / 2;
        const cy = (l.y0 + l.y1) / 2;
        if (cx >= frame.x0 && cx <= frame.x1 && cy >= frame.y0 && cy <= frame.y1) lineSet.add(li);
      }
      lineIndices = [...lineSet].sort((a, b) => a - b);
      grpLines = lineIndices.map((i) => lines[i]);
      groupText = grpLines.map((l) => l as Rect).reduce(union);
      textCue = scoreSystemText(grpLines);
      visuals = analyzeWindowVisuals(strip, groupText, grpLines, unifiedBubble, flat);
    }

    // Also absorb a standalone UI action button ("CLOSE", "OK", "CONFIRM", "ACCEPT", "DECLINE")
    // hanging directly under the window frame/zone without a gutter between them.
    const anchor = frame ?? unifiedBubble ?? groupText;
    for (const [bi, b] of blocks.entries()) {
      if (claimedBlockIdx.has(bi) || blockIndices.includes(bi)) continue;
      if (b.lines.length > 2) continue;
      const bLines = b.lines.map((i) => lines[i]);
      if (!bLines.every((l) => isShortButton(l.read) !== null)) continue;
      const gap = b.text.y0 - anchor.y1;
      if (gap < -8 || gap > 0.08 * width) continue;
      if (hasGutterBetween(flat, anchor.y1, b.text.y0)) continue;
      const bcx = (b.text.x0 + b.text.x1) / 2;
      if (bcx < anchor.x0 || bcx > anchor.x1) continue;
      blockIndices.push(bi);
      for (const li of b.lines) lineSet.add(li);
      lineIndices = [...lineSet].sort((a, b2) => a - b2);
      grpLines = lineIndices.map((i) => lines[i]);
      groupText = grpLines.map((l) => l as Rect).reduce(union);
    }

    const lineH = median(grpLines.map((l) => l.y1 - l.y0));
    const zone = frame
      ? union(frame, pad(groupText, 4, width, height))
      : unifiedBubble
        ? union(unifiedBubble, pad(groupText, 4, width, height))
        : pad(groupText, Math.max(16, Math.round(c.loosePadLines * lineH)), width, height);

    const visualTotal = Math.min(1, visuals.score + (textCue.hasTabularColumns ? 0.15 : 0));
    const confidence = round3(Math.min(1, 0.6 * Math.min(1, textCue.score) + 0.4 * visualTotal));
    const why = [...textCue.cues, ...visuals.cues].slice(0, 5).join(', ') || 'system window';

    for (const bi of blockIndices) claimedBlockIdx.add(bi);
    for (const li of lineIndices) claimedLineIdx.add(li);
    rawWindows.push({ id: 0, lines: lineIndices, text: groupText, frame, zone, score: confidence, why });
  }

  if (!rawWindows.length) return { lines, blocks, systemWindows: [] };

  // Merge overlapping system window zones.
  for (let changed = true; changed; ) {
    changed = false;
    outer: for (let i = 0; i < rawWindows.length; i++) {
      for (let j = i + 1; j < rawWindows.length; j++) {
        if (!intersect(rawWindows[i].zone, rawWindows[j].zone)) continue;
        const a = rawWindows[i];
        const b = rawWindows[j];
        rawWindows[i] = {
          id: 0,
          lines: [...new Set([...a.lines, ...b.lines])].sort((x, y) => x - y),
          text: union(a.text, b.text),
          frame: a.frame && b.frame ? union(a.frame, b.frame) : (a.frame ?? b.frame),
          zone: union(a.zone, b.zone),
          score: Math.max(a.score, b.score),
          why: a.score >= b.score ? a.why : b.why,
        };
        rawWindows.splice(j, 1);
        changed = true;
        break outer;
      }
    }
  }

  const systemWindows = rawWindows.sort((a, b) => a.zone.y0 - b.zone.y0).map((sw, i) => ({ ...sw, id: i }));
  const lineWhy = new Map<number, string>();
  for (const sw of systemWindows) {
    for (const li of sw.lines) lineWhy.set(li, sw.why);
  }
  const outLines = lines.map((l, i) =>
    claimedLineIdx.has(i) ? { ...l, kind: 'system' as const, why: `system window (${lineWhy.get(i)}): "${l.read}"` } : l,
  );
  const keptBlocks = blocks.filter((_, i) => !claimedBlockIdx.has(i)).map((b, i) => ({ ...b, id: i }));
  return { lines: outLines, blocks: keptBlocks, systemWindows };
}

const round3 = (v: number) => Math.round(v * 1000) / 1000;
