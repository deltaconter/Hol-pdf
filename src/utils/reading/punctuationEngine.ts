import type { PageContent } from '../../types';
import type { EndingPunctuationType, ParagraphStructureType } from './readingTypes';

const TRAILING_CLOSERS_RE = /[\s»"”’')\]}]+$/g;

export function detectEndingPunctuation(text: string): EndingPunctuationType {
  if (!text) return 'none';
  const stripped = text.trim().replace(TRAILING_CLOSERS_RE, '');
  if (!stripped) return 'none';

  if (stripped.endsWith('…') || stripped.endsWith('...')) return 'ellipsis';
  const last = stripped[stripped.length - 1];
  switch (last) {
    case '.':
      return 'period';
    case '?':
      return 'question';
    case '!':
      return 'exclamation';
    case ';':
      return 'semicolon';
    case ':':
      return 'colon';
    case ',':
      return 'comma';
    default:
      return 'none';
  }
}

export function endsWithCompleteSentence(text: string): boolean {
  const ending = detectEndingPunctuation(text);
  return (
    ending === 'period' ||
    ending === 'question' ||
    ending === 'exclamation' ||
    ending === 'ellipsis' ||
    ending === 'colon'
  );
}

export interface ClassifyParagraphOptions {
  pageContent?: PageContent;
  paragraphIndex?: number;
  previousEndsIncomplete?: boolean;
  isCrossPageContinuation?: boolean;
}

const EXPLICIT_CHAPTER_RE =
  /^(?:chapitre|chapter|partie|livre|tome|acte|prologue|épilogue|introduction|conclusion|avant-propos|préface|sommaire|annexe|table\s+des\s+matières)\b/i;

const ROMAN_OR_NUMBERED_HEADING_RE =
  /^(?:[IVXLC]{1,6}|[0-9]{1,2}(?:\.[0-9]{1,2})?)\.\s+[A-ZÀ-ÖØ-Þ][^.!?]{2,75}$/;

const LIST_BULLET_RE = /^\s*(?:[•▪●◦‣*]|\d{1,2}\)|[a-zA-Z]\))\s+\S/;
const HYPHEN_LIST_RE = /^\s*-\s+\S/;
const EM_EN_DIALOGUE_RE = /^\s*[—–]\s+\S/;
const SPEECH_ATTRIBUTION_RE =
  /\b(?:dit|répondit|demanda|murmura|s['’]écria|ajouta|reprit|souffla|lança|chuchota)-(?:il|elle|on)|(?:dit|répondit|demanda)\s+[A-ZÀ-ÖØ-Þ]/i;

export function isChapterHeadingText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > 90) return false;
  return EXPLICIT_CHAPTER_RE.test(trimmed);
}

export function classifyParagraphStructure(
  text: string,
  options: ClassifyParagraphOptions = {}
): ParagraphStructureType {
  const trimmed = text.trim();
  if (!trimmed || !/[A-Za-zÀ-ÖØ-öø-ÿ0-9]/.test(trimmed)) {
    return 'unknown';
  }

  const { pageContent, previousEndsIncomplete, isCrossPageContinuation } = options;

  // 1. Explicit cross-page or incomplete-sentence continuation
  if (isCrossPageContinuation) {
    return 'continuation';
  }
  if (previousEndsIncomplete && /^[a-zà-öø-ÿ,;)]/.test(trimmed)) {
    return 'continuation';
  }

  // 2. Dialogue turns (em/en-dash, or quoted speech with attribution / short exchange)
  if (EM_EN_DIALOGUE_RE.test(trimmed)) {
    return 'dialogue';
  }
  if (/^[«"“]/.test(trimmed) && SPEECH_ATTRIBUTION_RE.test(trimmed)) {
    return 'dialogue';
  }

  // 3. Explicit bullet / lettered / parenthesized list items
  if (LIST_BULLET_RE.test(trimmed)) {
    return 'listItem';
  }
  if (HYPHEN_LIST_RE.test(trimmed)) {
    // Distinguish "- Dialogue !" from "- Élément de liste"
    if (/[?!]$/.test(trimmed) || SPEECH_ATTRIBUTION_RE.test(trimmed)) {
      return 'dialogue';
    }
    return 'listItem';
  }

  // 4. Numbered headings vs numbered list items
  if (/^\d{1,2}\.\s+\S/.test(trimmed)) {
    const wordCount = trimmed.split(/\s+/).length;
    if (ROMAN_OR_NUMBERED_HEADING_RE.test(trimmed) && wordCount <= 9 && !/[.!?]$/.test(trimmed)) {
      return 'subtitle';
    }
    if (trimmed.length <= 160 && wordCount >= 3) {
      return 'listItem';
    }
  }

  // 5. Explicit chapter titles & section subtitles
  if (EXPLICIT_CHAPTER_RE.test(trimmed) && trimmed.length <= 90) {
    return 'title';
  }

  if (ROMAN_OR_NUMBERED_HEADING_RE.test(trimmed) && !/[.!?]$/.test(trimmed)) {
    return 'subtitle';
  }

  if (pageContent) {
    const chapterTitleNorm = pageContent.chapterTitle?.trim();
    const chapterSubtitleNorm = pageContent.chapterSubtitle?.trim();
    if (
      chapterTitleNorm &&
      trimmed === chapterTitleNorm &&
      trimmed.length <= 85 &&
      !/[.!?]$/.test(trimmed)
    ) {
      return 'title';
    }
    if (
      chapterSubtitleNorm &&
      trimmed === chapterSubtitleNorm &&
      trimmed.length <= 100 &&
      !/[.!?]$/.test(trimmed)
    ) {
      return 'subtitle';
    }
  }

  // Conservative ALL-CAPS check: never treat long ALL-CAPS sentences as titles
  const lettersOnly = trimmed.replace(/[^A-Za-zÀ-ÖØ-öø-ÿ]/g, '');
  if (
    lettersOnly.length >= 4 &&
    lettersOnly === lettersOnly.toUpperCase() &&
    trimmed.length <= 70 &&
    trimmed.split(/\s+/).length <= 9 &&
    !/[.!?]$/.test(trimmed)
  ) {
    return 'title';
  }

  // 6. Quotations (entire paragraph wrapped in quotes without dialogue dash)
  if (
    (/^[«].*[»]$/.test(trimmed) || /^[“"].*[”"]$/.test(trimmed)) &&
    !SPEECH_ATTRIBUTION_RE.test(trimmed)
  ) {
    return 'quotation';
  }

  return 'paragraph';
}
