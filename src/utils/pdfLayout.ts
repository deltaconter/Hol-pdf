import type { PageParagraph } from '../types';

/**
 * Reconstruction des paragraphes d'une page PDF à partir des éléments de texte de pdf.js,
 * avec détection des colonnes (2 ou 3) pour respecter l'ordre de lecture.
 * Module pur : aucune dépendance à pdf.js ni à Vite (testable avec tsx).
 */

export interface RawTextItem {
  str: string;
  transform: number[];
  width: number;
  height: number;
  hasEOL?: boolean;
}

interface Item {
  str: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

interface Line {
  y: number;
  text: string;
  height: number;
}

interface Segment {
  kind: 'col' | 'full';
  lines: Line[];
}

interface Para {
  text: string;
  kind: 'col' | 'full';
  first: boolean; // premier paragraphe de son segment
  last: boolean; // dernier paragraphe de son segment
}

const LINE_TOLERANCE = 4;

export function cleanText(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[\t ]+/g, ' ')
    .trim();
}

function toItems(raw: RawTextItem[]): Item[] {
  const out: Item[] = [];
  for (const it of raw) {
    if (!it || !it.str || !it.str.trim()) continue;
    const t = it.transform;
    out.push({
      str: it.str,
      x: t[4],
      y: t[5],
      w: Math.max(0, it.width || 0),
      h: Math.abs(t[0] || it.height || 12),
    });
  }
  return out;
}

/** Regroupe des éléments en lignes (de haut en bas, puis de gauche à droite). */
function buildLines(items: Item[]): Line[] {
  const byY = [...items].sort((a, b) => b.y - a.y);
  const clusters: Item[][] = [];
  let cur: Item[] = [];
  let refY = 0;
  for (const it of byY) {
    if (cur.length === 0) {
      cur = [it];
      refY = it.y;
    } else if (Math.abs(refY - it.y) <= LINE_TOLERANCE) {
      cur.push(it);
    } else {
      clusters.push(cur);
      cur = [it];
      refY = it.y;
    }
  }
  if (cur.length) clusters.push(cur);

  return clusters.map((c) => {
    c.sort((a, b) => a.x - b.x);
    let text = '';
    let height = 0;
    for (const it of c) {
      if (text === '') text = it.str;
      else if (!text.endsWith(' ') && !it.str.startsWith(' ')) text += ' ' + it.str;
      else text += it.str;
      height = Math.max(height, it.h);
    }
    return { y: c[0].y, text, height };
  });
}

/** Assemble des lignes consécutives en paragraphes (même logique que l'ancienne version). */
function assembleParagraphs(lines: Line[]): string[] {
  const paragraphs: string[] = [];
  if (lines.length === 0) return paragraphs;
  let currentParaText = '';
  let lastY = lines[0].y;
  let lastHeight = lines[0].height;

  for (const line of lines) {
    const lineText = cleanText(line.text);
    if (!lineText) continue;

    const yGap = Math.abs(lastY - line.y);
    const expectedLineGap = Math.max(10, lastHeight * 1.6);
    const isSignificantGap = yGap > expectedLineGap;
    const endsWithPeriod = /[.!?:]$/.test(currentParaText.trim());

    if (currentParaText && (isSignificantGap || (endsWithPeriod && yGap > lastHeight * 1.35))) {
      paragraphs.push(cleanText(currentParaText));
      currentParaText = lineText;
    } else if (currentParaText) {
      if (currentParaText.endsWith('-')) currentParaText = currentParaText.slice(0, -1) + lineText;
      else currentParaText += ' ' + lineText;
    } else {
      currentParaText = lineText;
    }
    lastY = line.y;
    lastHeight = line.height;
  }
  if (currentParaText.trim()) paragraphs.push(cleanText(currentParaText));
  return paragraphs;
}

function columnIndex(it: Item, boundaries: number[]): number {
  const center = it.x + it.w / 2;
  let idx = 0;
  for (const b of boundaries) if (center > b) idx++;
  return idx;
}

/**
 * Détecte les gouttières verticales (espaces blancs qui traversent la page).
 * Retourne les abscisses des frontières entre colonnes (tableau vide = une seule colonne).
 */
export function detectColumnBoundaries(items: Item[]): number[] {
  if (items.length < 12) return [];

  let left = Infinity;
  let right = -Infinity;
  for (const it of items) {
    left = Math.min(left, it.x);
    right = Math.max(right, it.x + it.w);
  }
  const span = right - left;
  if (!(span > 200)) return [];

  // Les éléments très larges (titres, lignes pleine largeur) ne participent pas à la recherche
  const narrow = items.filter((it) => it.w <= 0.6 * span);
  if (narrow.length < 12) return [];
  const narrowChars = narrow.reduce((s, it) => s + it.str.length, 0);
  const totalChars = items.reduce((s, it) => s + it.str.length, 0);
  if (narrowChars < 0.7 * totalChars) return [];

  // Occupation horizontale (1 pt par case) par les éléments étroits
  const size = Math.ceil(span) + 2;
  const bins = new Uint16Array(size);
  for (const it of narrow) {
    const a = Math.max(0, Math.floor(it.x - left));
    const b = Math.min(size - 1, Math.max(a, Math.ceil(it.x + it.w - left)));
    for (let i = a; i <= b; i++) bins[i]++;
  }

  // Plages vides dans la zone centrale
  const zoneStart = Math.floor(0.15 * span);
  const zoneEnd = Math.ceil(0.85 * span);
  const minGutter = Math.max(8, 0.012 * span);
  const gutters: Array<{ center: number; width: number }> = [];
  let runStart = -1;
  for (let i = zoneStart; i <= zoneEnd + 1; i++) {
    const empty = i <= zoneEnd && bins[i] === 0;
    if (empty && runStart < 0) runStart = i;
    if (!empty && runStart >= 0) {
      const width = i - runStart;
      if (width >= minGutter) gutters.push({ center: left + runStart + width / 2, width });
      runStart = -1;
    }
  }
  if (gutters.length === 0) return [];

  let boundaries = gutters.map((g) => g.center);
  const widths = gutters.map((g) => g.width);

  // Validation : chaque colonne doit être substantielle et les colonnes doivent coexister verticalement
  const minItems = Math.max(5, Math.ceil(0.1 * narrow.length));
  for (let guard = 0; guard < 6 && boundaries.length > 0; guard++) {
    const n = boundaries.length + 1;
    const counts = new Array(n).fill(0);
    const yMin = new Array(n).fill(Infinity);
    const yMax = new Array(n).fill(-Infinity);
    for (const it of narrow) {
      const c = columnIndex(it, boundaries);
      counts[c]++;
      yMin[c] = Math.min(yMin[c], it.y);
      yMax[c] = Math.max(yMax[c], it.y);
    }
    let bad = -1;
    for (let c = 0; c < n; c++) {
      if (counts[c] < minItems) {
        bad = c;
        break;
      }
    }
    if (bad < 0) {
      for (let c = 0; c < n - 1; c++) {
        const overlap = Math.min(yMax[c], yMax[c + 1]) - Math.max(yMin[c], yMin[c + 1]);
        const smaller = Math.min(yMax[c] - yMin[c], yMax[c + 1] - yMin[c + 1]);
        if (!(overlap >= 0.5 * smaller)) {
          bad = counts[c] <= counts[c + 1] ? c : c + 1;
          break;
        }
      }
    }
    if (bad < 0) return boundaries;

    // Retirer la frontière la plus étroite adjacente à la colonne invalide
    const candidates: number[] = [];
    if (bad > 0) candidates.push(bad - 1);
    if (bad < n - 1) candidates.push(bad);
    const drop = candidates.sort((a, b) => widths[a] - widths[b])[0];
    boundaries = boundaries.filter((_, i) => i !== drop);
    widths.splice(drop, 1);
  }
  return [];
}

function canContinue(prev: string, next: string): boolean {
  const p = prev.trim();
  const n = next.trim();
  if (p.length < 40 || !n) return false;
  if (/[.!?…:;»"”)\]]$/.test(p)) return false;
  return /^[a-zà-öø-ÿ0-9(]/.test(n);
}

/**
 * Point d'entrée : transforme les éléments de texte d'une page en paragraphes, dans l'ordre de lecture.
 * Page sans texte exploitable : retourne [].
 */
export function reconstructParagraphsFromItems(raw: RawTextItem[], pageIndex: number): PageParagraph[] {
  if (!raw || raw.length === 0) return [];
  const items = toItems(raw);
  if (items.length === 0) return [];

  const boundaries = detectColumnBoundaries(items);
  const segments: Segment[] = [];

  if (boundaries.length === 0) {
    segments.push({ kind: 'col', lines: buildLines(items) });
  } else {
    const crosses = (it: Item) =>
      boundaries.some((b) => it.x < b - 1 && it.x + it.w > b + 1);

    // Éléments pleine largeur (traversent une gouttière) et ceux sur la même ligne
    const full = new Set<Item>(items.filter(crosses));
    const fullYs = buildLines([...full]).map((l) => l.y);
    for (const it of items) {
      if (!full.has(it) && fullYs.some((fy) => Math.abs(fy - it.y) <= LINE_TOLERANCE)) full.add(it);
    }
    const fullLines = buildLines([...full]); // triées de haut en bas
    const fullLineYs = fullLines.map((l) => l.y);
    const colItems = items.filter((it) => !full.has(it));

    const bandOf = (it: Item) => fullLineYs.filter((fy) => fy > it.y + LINE_TOLERANCE).length;
    const nCols = boundaries.length + 1;

    for (let band = 0; band <= fullLines.length; band++) {
      for (let c = 0; c < nCols; c++) {
        const part = colItems.filter((it) => bandOf(it) === band && columnIndex(it, boundaries) === c);
        if (part.length > 0) segments.push({ kind: 'col', lines: buildLines(part) });
      }
      if (band < fullLines.length) {
        const last = segments[segments.length - 1];
        if (last && last.kind === 'full') last.lines.push(fullLines[band]);
        else segments.push({ kind: 'full', lines: [fullLines[band]] });
      }
    }
  }

  // Paragraphes par segment
  const paras: Para[] = [];
  for (const seg of segments) {
    const texts = assembleParagraphs(seg.lines);
    texts.forEach((text, i) =>
      paras.push({ text, kind: seg.kind, first: i === 0, last: i === texts.length - 1 })
    );
  }

  // Un paragraphe interrompu en bas d'une colonne se poursuit en haut de la suivante
  const merged: Para[] = [];
  for (const p of paras) {
    const prev = merged[merged.length - 1];
    if (prev && prev.kind === 'col' && p.kind === 'col' && prev.last && p.first && canContinue(prev.text, p.text)) {
      prev.text = prev.text.endsWith('-') ? prev.text.slice(0, -1) + p.text : prev.text + ' ' + p.text;
      prev.last = p.last;
    } else {
      merged.push({ ...p });
    }
  }

  return merged
    .filter((p) => p.text.trim())
    .map((p, i) => ({ id: `p-${pageIndex}-${i + 1}`, text: cleanText(p.text), isHighlighted: false }));
}
