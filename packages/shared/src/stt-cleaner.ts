export interface TranscriptCleanOptions {
  removeFillerWords?: boolean;
  customFillerPatterns?: string[];
}

/**
 * Default hesitation / pause filler patterns (matching Hex's filler removals
 * plus common variants like "ah", "uhm", "erm", "hmm").
 * Matched ONLY as standalone tokens so real words ("umbrella", "earth",
 * "humble", "ahead", "her") are never modified.
 */
export const DEFAULT_FILLER_PATTERNS: readonly string[] = [
  'uh+',
  'um+',
  'uhm+',
  'ah+',
  'eh+',
  'er+',
  'erm+',
  'hm+',
  'mm+',
  'mhm+',
];

const CLAUSE_INTRO_WORDS = new Set([
  'so',
  'well',
  'actually',
  'basically',
  'anyway',
  'however',
  'first',
  'second',
  'third',
  'finally',
  'yes',
  'yeah',
  'no',
  'okay',
  'ok',
  'right',
  'sure',
  'hey',
  'hi',
  'hello',
  'please',
]);

function sanitizePatterns(patterns: readonly string[]): string[] {
  const safe: string[] = [];
  for (const raw of patterns) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 48) continue;
    try {
      new RegExp(trimmed, 'i');
      safe.push(`(?:${trimmed})`);
    } catch {
      // Skip invalid regex pattern safely
    }
  }
  return safe;
}

/**
 * Cleans spoken filler/pause words ("um", "uh", "ah", "er", "hmm", etc.)
 * and fixes resulting punctuation/spacing artifacts while preserving
 * technical tokens (filenames like App.tsx, ports like localhost:8443, versions like v1.0.3).
 */
export function cleanTranscriptText(rawText: string, options: TranscriptCleanOptions = {}): string {
  let text = rawText.trim();
  if (!text) return '';

  const removeFillers = options.removeFillerWords !== false;
  if (!removeFillers) {
    return text.replace(/\s+/g, ' ').trim();
  }

  const startedWithUpper = /^[A-Z]/.test(text);
  const rawPatterns =
    options.customFillerPatterns && options.customFillerPatterns.length > 0
      ? options.customFillerPatterns
      : DEFAULT_FILLER_PATTERNS;
  const safePatterns = sanitizePatterns(rawPatterns);

  if (safePatterns.length > 0) {
    const fillerCore = `(?:${safePatterns.join('|')})`;

    // Pass 1: Comma-wrapped fillers, e.g. "check the, uh, tests" vs "So, uh, check this"
    // Run iteratively to handle chains like "the, um, uh, tests"
    const commaWrappedRe = new RegExp(
      `([A-Za-z0-9'’]+)\\s*,\\s*${fillerCore}(?:\\s*[,…]|\\s*\\.{3})*(?=\\s|$|[.!?])`,
      'gi',
    );
    for (let i = 0; i < 4; i++) {
      const next = text.replace(commaWrappedRe, (_m, prevWord: string) => {
        if (CLAUSE_INTRO_WORDS.has(prevWord.toLowerCase())) {
          return `${prevWord},`;
        }
        return prevWord;
      });
      if (next === text) break;
      text = next;
    }

    // Pass 2: Leading fillers at start of string or after terminal punctuation
    // e.g. "Um, check this" or "Done. Uh, let's test"
    const leadingRe = new RegExp(
      `(^|[.!?]\\s+)${fillerCore}(?:\\s*[,…]+|\\s*\\.{3})?(?=$|[\\s,.;:!?…])`,
      'gi',
    );
    for (let i = 0; i < 4; i++) {
      const next = text.replace(leadingRe, '$1');
      if (next === text) break;
      text = next;
    }

    // Pass 3: Remaining standalone inline or trailing fillers
    // e.g. "check uh the tests", "check ah, the tests", "check this, uh."
    const inlineRe = new RegExp(
      `(^|[\\s(\\[{"'“‘]+)(?:,\\s*)?${fillerCore}(?:\\s*[,…]+|\\s*\\.{3})?(?=$|[\\s,.;:!?…)\\]}"'”’])`,
      'gi',
    );
    for (let i = 0; i < 4; i++) {
      const next = text.replace(inlineRe, '$1');
      if (next === text) break;
      text = next;
    }
  }

  // Tidy punctuation & spacing artifacts left by removed fillers
  text = text.replace(/^[\s,;:.…\-–—]+/, '');
  text = text.replace(/,\s*,+/g, ',');
  text = text.replace(/([.!?])\s*,+/g, '$1');
  text = text.replace(/,\s*([.!?])/g, '$1');
  text = text.replace(/\s+([,.;:!?])/g, '$1');
  text = text.replace(/\s{2,}/g, ' ').trim();
  text = text.replace(/,\s*$/, '').trim();

  // If the entire utterance was just punctuation/fillers (e.g. "Um." -> ".")
  if (!/[A-Za-z0-9]/.test(text)) return '';

  // Restore capitalization when a leading filler was removed ("Um, check..." -> "Check...")
  if (startedWithUpper && /^[a-z]/.test(text)) {
    text = text[0].toUpperCase() + text.slice(1);
  }
  text = text.replace(/([.!?]\s+)([a-z])/g, (_m, prefix: string, ch: string) => prefix + ch.toUpperCase());

  return text;
}
