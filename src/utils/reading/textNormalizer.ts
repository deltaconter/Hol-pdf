export interface NormalizeTextOptions {
  language?: string;
  enableNormalization?: boolean;
  enableFrenchPronunciation?: boolean;
}

const PROTECTED_COMPOUND_WORDS = new Set([
  'grand-mère',
  'grand-père',
  'grand-tante',
  'grand-oncle',
  'grand-chose',
  'grand-place',
  'grand-rue',
  'rendez-vous',
  'peut-être',
  'arc-en-ciel',
  'socio-économique',
  'c’est-à-dire',
  "c'est-à-dire",
  'vis-à-vis',
  'face-à-face',
  'tête-à-tête',
  'avant-propos',
  'après-midi',
  'sous-titre',
  'porte-parole',
  'chef-d’œuvre',
  "chef-d'œuvre",
  'chef-lieu',
  'week-end',
  ' savoir-faire',
  'savoir-faire',
  'savoir-vivre',
  'bien-être',
  'mal-être',
  'arc-boutant',
  'quelques-uns',
  'quelques-unes',
  'celui-ci',
  'celui-là',
  'celle-ci',
  'celle-là',
  'ceux-ci',
  'ceux-là',
  'celles-ci',
  'celles-là',
  'là-bas',
  'là-haut',
  'là-dessus',
  'là-dessous',
  'ci-dessus',
  'ci-dessous',
  'ci-joint',
  'au-delà',
  'au-dessus',
  'au-dessous',
  'par-dessus',
  'par-dessous',
  'tout-à-fait',
  'long-terme',
  'court-terme',
  'moyen-âge',
  'moyen-orient',
  'extrême-orient',
  'nouveau-né',
  'premier-né',
  'saint-esprit',
  'garde-robe',
  'grille-pain',
  'lave-vaisselle',
  'tire-bouchon',
  'compte-rendu',
  'procès-verbal',
]);

const PROTECTED_COMPOUND_PREFIXES = new Set([
  'grand',
  'sous',
  'sur',
  'avant',
  'après',
  'quasi',
  'semi',
  'anti',
  'non',
  'ex',
  'mi',
  'co',
  'auto',
  'bio',
  'éco',
  'géo',
  'neuro',
  'psycho',
  'socio',
  'macro',
  'micro',
  'multi',
  'super',
  'hyper',
  'ultra',
  'extra',
  'inter',
  'intra',
  'franco',
  'anglo',
  'audio',
  'vidéo',
  'saint',
  'sainte',
  'chez',
  'dix',
  'vingt',
  'trente',
  'quarante',
  'cinquante',
  'soixante',
  'quatre',
  'porte',
  'chef',
  'contre',
  'entre',
  'arrière',
  'extra',
  'néo',
  'post',
  'pré',
  'proto',
  'pseudo',
  'télé',
  'vice',
]);

const PROTECTED_COMPOUND_SUFFIXES = new Set([
  'ci',
  'là',
  'même',
  'mêmes',
  'moi',
  'toi',
  'lui',
  'elle',
  'nous',
  'vous',
  'eux',
  'elles',
  'en',
  'y',
]);

export function isFrenchLanguage(language?: string): boolean {
  if (!language) return true;
  const normalized = language.trim().toLowerCase();
  return (
    normalized === 'fr' ||
    normalized.startsWith('fr-') ||
    normalized.startsWith('fr_') ||
    normalized.startsWith('français') ||
    normalized.startsWith('francais') ||
    normalized === 'french'
  );
}

export function repairLineBrokenHyphens(text: string): string {
  if (!text || !text.includes('\n')) return text;

  return text.replace(
    /([A-Za-zÀ-ÖØ-öø-ÿ]{2,})-\s*\n+\s*([a-zà-öø-ÿ]{2,}(?:-[a-zà-öø-ÿ]+)*)/g,
    (fullMatch, left: string, right: string) => {
      const leftLower = left.toLowerCase();
      const rightLower = right.toLowerCase();
      const joinedWithHyphen = `${leftLower}-${rightLower}`;

      if (PROTECTED_COMPOUND_WORDS.has(joinedWithHyphen)) {
        return `${left}-${right}`;
      }
      if (PROTECTED_COMPOUND_PREFIXES.has(leftLower)) {
        return `${left}-${right}`;
      }
      if (PROTECTED_COMPOUND_SUFFIXES.has(rightLower)) {
        return `${left}-${right}`;
      }

      // Conservative guard: only join cleanly when left has >= 3 letters
      if (left.length < 3) {
        return `${left}-${right}`;
      }

      return `${left}${right}`;
    }
  );
}

const FRENCH_UNITS = [
  'zéro',
  'un',
  'deux',
  'trois',
  'quatre',
  'cinq',
  'six',
  'sept',
  'huit',
  'neuf',
  'dix',
  'onze',
  'douze',
  'treize',
  'quatorze',
  'quinze',
  'seize',
  'dix-sept',
  'dix-huit',
  'dix-neuf',
];

const FRENCH_TENS = [
  '',
  'dix',
  'vingt',
  'trente',
  'quarante',
  'cinquante',
  'soixante',
  'soixante',
  'quatre-vingt',
  'quatre-vingt',
];

function integerBelowThousandToFrench(n: number): string {
  if (n < 20) return FRENCH_UNITS[n];

  if (n < 100) {
    const ten = Math.floor(n / 10);
    const unit = n % 10;

    if (ten === 7 || ten === 9) {
      const base = FRENCH_TENS[ten];
      const sub = 10 + unit;
      if (ten === 7 && sub === 11) return `${base} et onze`;
      return `${base}-${FRENCH_UNITS[sub]}`;
    }

    if (ten === 8) {
      if (unit === 0) return 'quatre-vingts';
      return `quatre-vingt-${FRENCH_UNITS[unit]}`;
    }

    const base = FRENCH_TENS[ten];
    if (unit === 0) return base;
    if (unit === 1) return `${base} et un`;
    return `${base}-${FRENCH_UNITS[unit]}`;
  }

  const hundreds = Math.floor(n / 100);
  const rest = n % 100;
  const hundredPrefix = hundreds === 1 ? 'cent' : `${FRENCH_UNITS[hundreds]} cent`;

  if (rest === 0) {
    return hundreds > 1 ? `${hundredPrefix}s` : hundredPrefix;
  }

  return `${hundredPrefix} ${integerBelowThousandToFrench(rest)}`;
}

export function numberToFrenchWords(n: number): string {
  if (!Number.isFinite(n)) return String(n);
  if (n < 0) return `moins ${numberToFrenchWords(Math.abs(n))}`;

  const rounded = Math.trunc(n);
  if (rounded === 0) return 'zéro';
  if (rounded < 1000) return integerBelowThousandToFrench(rounded);
  if (rounded >= 1_000_000) return String(rounded);

  const thousands = Math.floor(rounded / 1000);
  const rest = rounded % 1000;
  const thousandPrefix =
    thousands === 1
      ? 'mille'
      : `${integerBelowThousandToFrench(thousands).replace(/vingts$/, 'vingt').replace(/cents$/, 'cent')} mille`;

  if (rest === 0) return thousandPrefix;
  return `${thousandPrefix} ${integerBelowThousandToFrench(rest)}`;
}

function integerToFrenchOrdinal(n: number): string {
  if (n === 1) return 'premier';
  if (n === 2) return 'deuxième';
  const base = numberToFrenchWords(n);
  if (base.endsWith('e')) return `${base.slice(0, -1)}ième`;
  if (base.endsWith('f')) return `${base.slice(0, -1)}vième`;
  if (base.endsWith('q')) return `${base}uième`;
  if (base.endsWith('ts')) return `${base.slice(0, -1)}ième`;
  return `${base}ième`;
}

export function decimalTextToFrenchWords(numText: string, feminineOne = false): string {
  const cleaned = numText.trim().replace(/\s+/g, '');
  const negative = cleaned.startsWith('-');
  const unsigned = negative ? cleaned.slice(1) : cleaned;
  const parts = unsigned.split(/[.,]/);

  const intVal = Number.parseInt(parts[0], 10);
  if (!Number.isFinite(intVal)) return numText;

  let intWords = numberToFrenchWords(intVal);
  if (feminineOne && intVal === 1 && parts.length === 1) {
    intWords = 'une';
  }

  const prefix = negative ? 'moins ' : '';
  if (parts.length === 1 || !parts[1]) {
    return `${prefix}${intWords}`;
  }

  const decStr = parts[1];
  const leadingZeros = decStr.match(/^0+/)?.[0] || '';
  if (leadingZeros.length === decStr.length) {
    const zerosText = Array.from({ length: leadingZeros.length }, () => 'zéro').join(' ');
    return `${prefix}${intWords} virgule ${zerosText}`;
  }

  if (leadingZeros.length > 0) {
    const zerosText = Array.from({ length: leadingZeros.length }, () => 'zéro').join(' ');
    const tailVal = Number.parseInt(decStr.slice(leadingZeros.length), 10);
    return `${prefix}${intWords} virgule ${zerosText} ${numberToFrenchWords(tailVal)}`;
  }

  const decVal = Number.parseInt(decStr, 10);
  return `${prefix}${intWords} virgule ${numberToFrenchWords(decVal)}`;
}

const FRENCH_MONTHS = [
  '',
  'janvier',
  'février',
  'mars',
  'avril',
  'mai',
  'juin',
  'juillet',
  'août',
  'septembre',
  'octobre',
  'novembre',
  'décembre',
];

const DAYS_IN_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

const FRENCH_UNIT_MAP: Record<string, { singular: string; plural: string }> = {
  kg: { singular: 'kilogramme', plural: 'kilogrammes' },
  km: { singular: 'kilomètre', plural: 'kilomètres' },
  'km/h': { singular: 'kilomètre par heure', plural: 'kilomètres par heure' },
  cm: { singular: 'centimètre', plural: 'centimètres' },
  mm: { singular: 'millimètre', plural: 'millimètres' },
  ml: { singular: 'millilitre', plural: 'millilitres' },
  cl: { singular: 'centilitre', plural: 'centilitres' },
  mg: { singular: 'milligramme', plural: 'milligrammes' },
  m: { singular: 'mètre', plural: 'mètres' },
  g: { singular: 'gramme', plural: 'grammes' },
};

function isPluralQuantity(numText: string): boolean {
  const normalized = Number.parseFloat(numText.replace(',', '.'));
  return Number.isFinite(normalized) && Math.abs(normalized) >= 2;
}

export function applyFrenchPronunciation(text: string): string {
  if (!text) return '';

  let out = text;

  // 1. Unambiguous French numeric dates: DD/MM/YYYY or DD-MM-YYYY
  out = out.replace(
    /(?<![\d/.-])(\d{1,2})[/-](\d{1,2})[/-](\d{4})(?![\d/.-])/g,
    (full, dStr: string, mStr: string, yStr: string) => {
      const day = Number.parseInt(dStr, 10);
      const month = Number.parseInt(mStr, 10);
      const year = Number.parseInt(yStr, 10);
      if (month < 1 || month > 12 || year < 1000 || year > 2999) return full;
      if (day < 1 || day > DAYS_IN_MONTH[month]) return full;
      const dayWord = day === 1 ? 'premier' : numberToFrenchWords(day);
      return `${dayWord} ${FRENCH_MONTHS[month]} ${numberToFrenchWords(year)}`;
    }
  );

  // 2. Hours: 14 h 30, 14h30, 8 h 05, 14 h
  out = out.replace(
    /(?<![\d.,])\b(\d{1,2})\s*[hH](?:\s*(\d{2})(?![.,]?\d)|\b(?![A-Za-zÀ-ÖØ-öø-ÿ\d]))/g,
    (full, hStr: string, mStr?: string) => {
      const hour = Number.parseInt(hStr, 10);
      if (hour < 0 || hour > 23) return full;
      const minute = mStr !== undefined ? Number.parseInt(mStr, 10) : null;
      if (minute !== null && (minute < 0 || minute > 59)) return full;

      const hourWord = hour === 1 ? 'une' : numberToFrenchWords(hour);
      const hourUnit = hour <= 1 ? 'heure' : 'heures';
      if (minute === null || minute === 0) {
        return `${hourWord} ${hourUnit}`;
      }
      return `${hourWord} ${hourUnit} ${numberToFrenchWords(minute)}`;
    }
  );

  // 3. Percentages: 12,5 %, 50%
  out = out.replace(
    /(?<![\d.])(-?\d+(?:[.,]\d+)?)\s*%/g,
    (_full, numStr: string) => `${decimalTextToFrenchWords(numStr)} pour cent`
  );
  out = out.replace(/%/g, ' pour cent');

  // 4. Temperatures in Celsius: 25 °C, -3,5 °C
  out = out.replace(
    /(?<![\d.])(-?\d+(?:[.,]\d+)?)\s*°\s*C\b/g,
    (_full, numStr: string) => {
      const val = Number.parseFloat(numStr.replace(',', '.'));
      const unit = Math.abs(val) < 2 && !numStr.includes(',') && !numStr.includes('.') ? 'degré Celsius' : 'degrés Celsius';
      return `${decimalTextToFrenchWords(numStr)} ${unit}`;
    }
  );
  out = out.replace(/°\s*C\b/g, ' degrés Celsius');

  // 5. Measurement units paired with numbers (strictly contextual)
  out = out.replace(
    /(?<![\d.])(\d+(?:[.,]\d+)?)\s*(km\/h|kg|km|cm|mm|ml|cl|mg|m|g)\b(?=\s|[.,;:!?»”")']|$)/g,
    (full, numStr: string, unit: string) => {
      const entry = FRENCH_UNIT_MAP[unit];
      if (!entry) return full;
      const label = isPluralQuantity(numStr) ? entry.plural : entry.singular;
      return `${decimalTextToFrenchWords(numStr)} ${label}`;
    }
  );

  // 6. Clear currencies: 25 €, 12,50 €, 10 $, 10 £
  out = out.replace(
    /(?<![\d.])(\d+(?:[.,]\d+)?)\s*€/g,
    (_full, numStr: string) => {
      const parts = numStr.split(/[.,]/);
      const euros = Number.parseInt(parts[0], 10);
      const euroWord = euros === 1 ? 'un euro' : `${numberToFrenchWords(euros)} euros`;
      if (parts.length === 2 && parts[1].length === 2) {
        const cents = Number.parseInt(parts[1], 10);
        if (cents === 0) return euroWord;
        return `${euroWord} ${numberToFrenchWords(cents)}`;
      }
      if (parts.length === 2 && parts[1]) {
        return `${decimalTextToFrenchWords(numStr)} ${euros <= 1 ? 'euro' : 'euros'}`;
      }
      return euroWord;
    }
  );
  out = out.replace(
    /(?<![\d.])(\d+(?:[.,]\d+)?)\s*\$/g,
    (_full, numStr: string) =>
      `${decimalTextToFrenchWords(numStr)} ${isPluralQuantity(numStr) ? 'dollars' : 'dollar'}`
  );
  out = out.replace(
    /(?<![\d.])(\d+(?:[.,]\d+)?)\s*£/g,
    (_full, numStr: string) =>
      `${decimalTextToFrenchWords(numStr, true)} ${isPluralQuantity(numStr) ? 'livres sterling' : 'livre sterling'}`
  );

  // 7. Standalone French decimal numbers (e.g., 12,5 -> douze virgule cinq)
  out = out.replace(
    /(?<![\d.,/:-])(-?\d+),(\d+)(?![\d.,/:-])/g,
    (full, intPart: string, decPart: string) => decimalTextToFrenchWords(`${intPart},${decPart}`) || full
  );

  // 8. Context-safe abbreviations & titles
  out = out.replace(/&/g, ' et ');
  out = out.replace(/(?<![A-Za-zÀ-ÖØ-öø-ÿ])n°\s*/gi, 'numéro ');
  out = out.replace(/\betc\./gi, 'et cetera');
  out = out.replace(/(?<![A-Za-zÀ-ÖØ-öø-ÿ.])M\.(?=\s+[A-ZÀ-ÖØ-Þ]|\s*$)/g, 'Monsieur');
  out = out.replace(/(?<![A-Za-zÀ-ÖØ-öø-ÿ.])Mme\.?(?=\s+[A-ZÀ-ÖØ-Þ]|\s*$)/g, 'Madame');
  out = out.replace(/(?<![A-Za-zÀ-ÖØ-öø-ÿ.])Mlle\.?(?=\s+[A-ZÀ-ÖØ-Þ]|\s*$)/g, 'Mademoiselle');
  out = out.replace(/(?<![A-Za-zÀ-ÖØ-öø-ÿ.])Dr\.?(?=\s+[A-ZÀ-ÖØ-Þ])/g, 'Docteur');
  out = out.replace(/(?<![A-Za-zÀ-ÖØ-öø-ÿ.])Pr\.?(?=\s+[A-ZÀ-ÖØ-Þ])/g, 'Professeur');

  // 9. French ordinals: 1er, 1re, 2e, 3e, 4e, 5e...
  out = out.replace(/\b1er\b/gi, 'premier');
  out = out.replace(/\b1(?:re|ère)\b/gi, 'première');
  out = out.replace(/\b(\d{1,3})(?:ème|e)\b/g, (full, digits: string) => {
    const val = Number.parseInt(digits, 10);
    if (!Number.isFinite(val) || val < 2) return full;
    return integerToFrenchOrdinal(val);
  });

  return out;
}

export function normalizeForReading(text: string, options: NormalizeTextOptions = {}): string {
  if (!text) return '';

  const {
    language = 'fr-FR',
    enableNormalization = true,
    enableFrenchPronunciation = true,
  } = options;

  let out = text;

  if (enableNormalization) {
    // Normalize line breaks before de-hyphenation
    out = out.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

    // Remove invisible control/zero-width characters
    out = out.replace(/[\u00AD\u200B-\u200D\uFEFF\u2060]/g, '');

    // Normalize non-breaking and special Unicode spaces to ASCII space
    out = out.replace(/[\u00A0\u202F\u2007\u2009\u200A\u2002-\u2006\u205F\u3000]/g, ' ');

    // Decompose typographic ligatures (fi, fl, ff, ffi, ffl, ft, st) while preserving œ/æ
    out = out
      .replace(/\uFB00/g, 'ff')
      .replace(/\uFB01/g, 'fi')
      .replace(/\uFB02/g, 'fl')
      .replace(/\uFB03/g, 'ffi')
      .replace(/\uFB04/g, 'ffl')
      .replace(/\uFB05/g, 'ft')
      .replace(/\uFB06/g, 'st')
      .normalize('NFC');

    // Repair words hyphenated across line breaks while protecting compound words
    out = repairLineBrokenHyphens(out);

    // Strip leading bullet markers and dialogue dashes cleanly so TTS doesn't read "puce" or "tiret"
    out = out.replace(/^\s*[•▪●◦‣]\s*/gm, '');
    out = out.replace(/[•▪●◦‣]/g, ', ');
    out = out.replace(/^\s*[—–]\s+/gm, '');
    out = out.replace(/^\s*-\s+(?=\S)/gm, '');
    // Parenthetical em/en dashes inside prose -> soft comma pause
    out = out.replace(/\s+[—–]\s+/g, ', ');

    // Remove URLs and bracketed numeric citation markers like [12]
    out = out.replace(/https?:\/\/\S+|www\.\S+/gi, ' ');
    out = out.replace(/\[\s*\d+\s*\]/g, '');

    // Collapse newlines & repeated spaces into single spaces
    out = out.replace(/\n+/g, ' ');
    out = out.replace(/\s+/g, ' ').trim();

    // Clean spaces right before standard punctuation except French spacing before ? ! : ; »
    out = out.replace(/\s+([.,])/g, '$1');
  } else {
    out = out.replace(/\s+/g, ' ').trim();
  }

  if (enableFrenchPronunciation && isFrenchLanguage(language)) {
    out = applyFrenchPronunciation(out);
    out = out.replace(/\s+/g, ' ').trim();
  }

  return out;
}
