/**
 * Mini-convertisseur Markdown pour les réponses de « Ask the Book ».
 * Module pur (aucune dépendance) : produit des blocs et des éléments en ligne,
 * rendus ensuite par React (aucun HTML injecté, donc aucun risque d'injection).
 * Gère : titres (#), paragraphes, listes à puces et numérotées (avec 2 niveaux d'indentation),
 * citations (>), blocs de code, séparateurs, **gras**, *italique*, `code` et les repères [Page N].
 */

export type Inline =
  | { t: 'text'; v: string }
  | { t: 'bold'; c: Inline[] }
  | { t: 'italic'; c: Inline[] }
  | { t: 'code'; v: string }
  | { t: 'cite'; page: number };

export interface ListItem {
  level: number; // 0, 1 ou 2
  marker: string; // '•' ou '1.'
  inlines: Inline[];
}

export type Block =
  | { type: 'heading'; level: 1 | 2 | 3; inlines: Inline[] }
  | { type: 'paragraph'; inlines: Inline[] }
  | { type: 'list'; items: ListItem[] }
  | { type: 'quote'; inlines: Inline[] }
  | { type: 'code'; text: string }
  | { type: 'hr' };

const isWordChar = (ch?: string) => !!ch && /[\p{L}\p{N}]/u.test(ch);
const isSpace = (ch?: string) => !ch || /\s/.test(ch);

export function parseInline(s: string): Inline[] {
  const out: Inline[] = [];
  let buf = '';
  const flush = () => {
    if (buf) {
      out.push({ t: 'text', v: buf });
      buf = '';
    }
  };

  let i = 0;
  while (i < s.length) {
    const ch = s[i];

    // Repère de page : [Page 12]
    if (ch === '[') {
      const m = /^\[\s*[Pp]ages?\s+(\d+)\s*\]/.exec(s.slice(i));
      if (m) {
        flush();
        out.push({ t: 'cite', page: parseInt(m[1], 10) });
        i += m[0].length;
        continue;
      }
    }

    // `code`
    if (ch === '`') {
      const j = s.indexOf('`', i + 1);
      if (j > i + 1) {
        flush();
        out.push({ t: 'code', v: s.slice(i + 1, j) });
        i = j + 1;
        continue;
      }
    }

    // **gras**
    if (s.startsWith('**', i) && !isSpace(s[i + 2])) {
      const j = s.indexOf('**', i + 2);
      if (j > i + 2) {
        flush();
        out.push({ t: 'bold', c: parseInline(s.slice(i + 2, j)) });
        i = j + 2;
        continue;
      }
    }

    // *italique*
    if (ch === '*' && s[i + 1] !== '*' && !isSpace(s[i + 1])) {
      let j = i + 1;
      let found = -1;
      while (j < s.length) {
        j = s.indexOf('*', j);
        if (j < 0) break;
        if (s[j + 1] !== '*' && s[j - 1] !== '*' && !isSpace(s[j - 1])) {
          found = j;
          break;
        }
        j++;
      }
      if (found > i + 1) {
        flush();
        out.push({ t: 'italic', c: parseInline(s.slice(i + 1, found)) });
        i = found + 1;
        continue;
      }
    }

    // _italique_ (uniquement aux frontières de mots, pour ne pas casser snake_case)
    if (ch === '_' && !isWordChar(s[i - 1]) && !isSpace(s[i + 1]) && s[i + 1] !== '_') {
      let j = i + 1;
      let found = -1;
      while (j < s.length) {
        j = s.indexOf('_', j);
        if (j < 0) break;
        if (!isSpace(s[j - 1]) && !isWordChar(s[j + 1]) && s[j - 1] !== '_') {
          found = j;
          break;
        }
        j++;
      }
      if (found > i + 1) {
        flush();
        out.push({ t: 'italic', c: parseInline(s.slice(i + 1, found)) });
        i = found + 1;
        continue;
      }
    }

    buf += ch;
    i++;
  }
  flush();
  return out;
}

const HEADING_RE = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const HR_RE = /^\s*([-*_])(?:\s*\1){2,}\s*$/;
const UL_RE = /^(\s*)([-*•+])\s+(.*)$/;
const OL_RE = /^(\s*)(\d+)[.)]\s+(.*)$/;
const QUOTE_RE = /^\s*>\s?(.*)$/;

function levelOf(indent: string): number {
  // Les modèles indentent de 2 ou de 4 espaces par niveau : 0-1 => 0, 2-5 => 1, 6 et plus => 2
  const width = indent.replace(/\t/g, '    ').length;
  if (width < 2) return 0;
  return width < 6 ? 1 : 2;
}

export function parseMarkdown(text: string): Block[] {
  const lines = (text || '').replace(/\r\n?/g, '\n').split('\n');
  const blocks: Block[] = [];

  let para: string[] = [];
  let quote: string[] = [];
  let list: ListItem[] = [];
  let lastItemRaw = '';

  const flushPara = () => {
    if (para.length) {
      blocks.push({ type: 'paragraph', inlines: parseInline(para.join('\n')) });
      para = [];
    }
  };
  const flushQuote = () => {
    if (quote.length) {
      blocks.push({ type: 'quote', inlines: parseInline(quote.join('\n')) });
      quote = [];
    }
  };
  const flushList = () => {
    if (list.length) {
      blocks.push({ type: 'list', items: list });
      list = [];
      lastItemRaw = '';
    }
  };
  const flushAll = () => {
    flushPara();
    flushQuote();
    flushList();
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];

    // Bloc de code
    if (/^\s*```/.test(line)) {
      flushAll();
      const code: string[] = [];
      idx++;
      while (idx < lines.length && !/^\s*```/.test(lines[idx])) {
        code.push(lines[idx]);
        idx++;
      }
      blocks.push({ type: 'code', text: code.join('\n') });
      continue;
    }

    if (!line.trim()) {
      flushAll();
      continue;
    }

    if (HR_RE.test(line)) {
      flushAll();
      blocks.push({ type: 'hr' });
      continue;
    }

    const h = HEADING_RE.exec(line);
    if (h) {
      flushAll();
      const level = Math.min(3, h[1].length) as 1 | 2 | 3;
      blocks.push({ type: 'heading', level, inlines: parseInline(h[2]) });
      continue;
    }

    const q = QUOTE_RE.exec(line);
    if (q) {
      flushPara();
      flushList();
      quote.push(q[1]);
      continue;
    }

    const ul = UL_RE.exec(line);
    const ol = ul ? null : OL_RE.exec(line);
    if (ul || ol) {
      flushPara();
      flushQuote();
      const m = (ul || ol)!;
      const raw = m[3];
      list.push({
        level: levelOf(m[1]),
        marker: ul ? '•' : `${m[2]}.`,
        inlines: parseInline(raw),
      });
      lastItemRaw = raw;
      continue;
    }

    // Ligne de continuation d'un élément de liste (indentée), sinon ligne de paragraphe
    if (list.length && /^\s+\S/.test(line)) {
      const cont = line.trim();
      lastItemRaw = lastItemRaw + ' ' + cont;
      list[list.length - 1].inlines = parseInline(lastItemRaw);
      continue;
    }

    flushQuote();
    flushList();
    para.push(line.trim());
  }
  flushAll();
  return blocks;
}

function inlinesToPlain(inlines: Inline[], forSpeech: boolean): string {
  return inlines
    .map((n) => {
      switch (n.t) {
        case 'text':
          return n.v;
        case 'code':
          return n.v;
        case 'cite':
          return forSpeech ? `page ${n.page}` : `(page ${n.page})`;
        default:
          return inlinesToPlain(n.c, forSpeech);
      }
    })
    .join('');
}

const endsWithPunctuation = (s: string) => /[.!?…:;]$/.test(s.trim());

/**
 * Texte sans symboles Markdown.
 * forSpeech = false : pour « Copier » (puces « • » et numéros conservés).
 * forSpeech = true : pour la lecture à voix haute (pas de puces, un point de fin ajouté aux titres et éléments).
 */
export function markdownToPlainText(text: string, opts: { forSpeech?: boolean } = {}): string {
  const forSpeech = !!opts.forSpeech;
  const parts: string[] = [];
  for (const b of parseMarkdown(text)) {
    switch (b.type) {
      case 'heading': {
        const t = inlinesToPlain(b.inlines, forSpeech).trim();
        parts.push(forSpeech && !endsWithPunctuation(t) ? t + '.' : t);
        break;
      }
      case 'paragraph':
      case 'quote':
        parts.push(inlinesToPlain(b.inlines, forSpeech).trim());
        break;
      case 'list': {
        const lines = b.items.map((it) => {
          const t = inlinesToPlain(it.inlines, forSpeech).trim();
          if (forSpeech) return endsWithPunctuation(t) ? t : t + '.';
          return `${'  '.repeat(it.level)}${it.marker} ${t}`;
        });
        parts.push(lines.join('\n'));
        break;
      }
      case 'code':
        parts.push(b.text);
        break;
      case 'hr':
        break;
    }
  }
  return parts.filter(Boolean).join('\n\n');
}
