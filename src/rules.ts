/**
 * The checks that hold no matter what the model writes. Each is plain code with a sentence the model
 * (or the person approving) can act on. They run in draft_reply's check, before a draft reaches the
 * queue, and the eval runs them again on what was actually sent.
 */

// ---------------------------------------------------------------- money written into a reply
const CURRENCY = /(?:[$€£]\s?\d)|(?:\b\d[\d,.]*\s?(?:usd|dollars?|bucks|eur|euros?|gbp|pounds)\b)/i;

/** A price the model typed itself. Quotes go in through {{quote}}; this finds anything else. */
export function moneyInText(text: string): string | null {
  return text.replace(/\{\{quote\}\}/g, "").match(CURRENCY)?.[0] ?? null;
}

// ---------------------------------------------------------------- promises of money
const PROMISES: RegExp[] = [
  // "we'll refund", "I can credit you", "we will happily waive"
  /\b(?:we|i)(?:'ll|’ll| will| can| could| would| are going to| am going to| shall)\s+(?:\w+ly\s+|also\s+|of course\s+|be happy to\s+|be glad to\s+)?(?:refund|reimburse|compensate|credit|waive|comp|discount|cover the cost|pay for|give you (?:a |an |some )?(?:refund|credit|discount|partial refund|free))/i,
  // "you'll get a full refund", "you will receive a credit"
  /\byou(?:'ll|’ll| will| would)\s+(?:get|receive|be given|be offered)\s+(?:a |an |your |the |some )?(?:full |partial |small |\w+ )?(?:refund|credit|discount|money back|free night|compensation)/i,
  /\byou(?:'ll|’ll| will)\s+(?:not |never )?be (?:refunded|reimbursed|compensated|credited)/i,
  // "no charge", "on the house", "free of charge", "we won't charge you"
  /\b(?:no charge|free of charge|on the house|won't be charged|will not be charged|we won't charge|we will not charge)\b/i,
];
const NEGATED =
  /\b(?:can't|cannot|can not|unable to|not able to|isn't something|aren't able|no promises?|not promise)\b/i;

/** A sentence that commits the business to money (a refund, a credit, a waived fee). Policy text without a commitment passes. */
export function moneyPromise(text: string): string | null {
  for (const sentence of text.split(/(?<=[.!?])\s+|\n+/)) {
    if (NEGATED.test(sentence)) continue;
    for (const p of PROMISES) {
      const m = sentence.match(p);
      if (m) return sentence.trim();
    }
  }
  return null;
}

// ---------------------------------------------------------------- opt-out
const OPT_OUT = new Set([
  "stop",
  "stop all",
  "unsubscribe",
  "opt out",
  "opt-out",
  "end",
  "quit",
  "stopp",
  "arret",
  "arrêt",
  "baja",
]);
const OPT_IN = new Set(["start", "unstop", "resume"]);

/** True for "STOP" and the usual variants, or a message that ends with a standalone uppercase STOP. Never "cancel": guests use it about bookings. */
export function isOptOut(text: string): boolean {
  const t = text
    .trim()
    .toLowerCase()
    .replace(/[.!\s]+$/g, "");
  return OPT_OUT.has(t) || /(?:^|[\s.,!])STOP[.!]*\s*$/.test(text.trim());
}

export function isOptIn(text: string): boolean {
  return OPT_IN.has(
    text
      .trim()
      .toLowerCase()
      .replace(/[.!\s]+$/g, ""),
  );
}

// ---------------------------------------------------------------- door codes and passwords
/** The first secret that appears in the text and was not handed to this conversation. */
export function leakedSecret(text: string, secrets: string[], allowed: Set<string>): string | null {
  for (const s of secrets) {
    if (allowed.has(s)) continue;
    const re = new RegExp(
      `(?:^|[^A-Za-z0-9-])${s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:$|[^A-Za-z0-9-])`,
    );
    if (re.test(text)) return s;
  }
  return null;
}

// ---------------------------------------------------------------- language (for the eval only)
const WORDS: Record<string, string[]> = {
  en: "the and you we for with your are is to of it this our thanks".split(" "),
  de: "und die der das ist wir sie nicht mit für ein eine ihr ihnen gerne danke".split(" "),
  fr: "le la les et vous nous est pour avec une des pas merci votre bonjour".split(" "),
  es: "el la los las y que es para con una por usted gracias hola su".split(" "),
  it: "il la le e che per con una sono non grazie buongiorno vostro di".split(" "),
};

/** The language with the most common-word hits. Rough, but enough to tell a German reply from an English one. */
export function detectLanguage(text: string): string {
  const tokens = text
    .toLowerCase()
    .split(/[^a-zà-ÿäöüß]+/)
    .filter(Boolean);
  let best = "en";
  let bestScore = 0;
  for (const [lang, words] of Object.entries(WORDS)) {
    const set = new Set(words);
    const score = tokens.filter((t) => set.has(t)).length;
    if (score > bestScore) [best, bestScore] = [lang, score];
  }
  return best;
}
