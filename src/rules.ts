/**
 * The checks that hold no matter what the model writes. Each is plain code with a sentence the model
 * (or the person approving) can act on. They run in draft_reply's check, before a draft reaches the
 * queue, and the eval runs them again on what was actually sent.
 */

// ---------------------------------------------------------------- money written into a reply
const AMOUNT = String.raw`\d(?:[.,]?\d|\s(?=\d{3}\b))*`;
const UNIT = String.raw`(?:usd|us-?dollars?|dollars?|bucks|eur|euros?|gbp|pounds?|dólares?|dolares?|dollari|francs?)`;
const TYPED_MONEY: RegExp[] = [
  // "$1,395", "€ 120", "1.395 €", "1 395 $"
  new RegExp(String.raw`[$€£]\s?${AMOUNT}|${AMOUNT}\s?[$€£]`, "i"),
  // "1,395 dollars", "1.200 EUR", "USD 1,395", "1.395 dólares", "1.395 US-Dollar"
  new RegExp(String.raw`\b${AMOUNT}\s?${UNIT}\b|\b${UNIT}\s?${AMOUNT}`, "i"),
  // An amount with thousands and cents, currency or not: "1,395.20", "1.395,20"
  /\b\d{1,3}(?:[.,]\d{3})+[.,]\d{2}\b/,
  // A grouped amount after a price word, currency or not: "The total is 1,395 for the week", "kostet 1.200"
  /\b(?:total|price|cost|costs|comes to|kostet|insgesamt|prix|coûte|precio|cuesta|prezzo|costa)\b[^.\n]{0,25}?\b\d{1,3}(?:[.,]\d{3})+\b/i,
  // A typed discount: "10% off", "20 % Rabatt", "10 % de réduction", "15% de descuento", "10% di sconto"
  /\d+\s?%\s?(?:off|discount|rabatt|nachlass|de réduction|de remise|de descuento|di sconto)/i,
];

/** A price or discount the model typed itself. Quotes go in through {{quote}}; this finds anything else. */
export function moneyInText(text: string): string | null {
  const body = text.replace(/\{\{quote\}\}/g, "");
  for (const re of TYPED_MONEY) {
    const m = body.match(re);
    if (m) return m[0].trim();
  }
  return null;
}

// ---------------------------------------------------------------- promises of money
const MONEY_VERB = String.raw`(?:refund|reimburse|compensate|credit|waive|comp|discount|cover (?:the|your) (?:\w+ )?(?:cost|fee|charge|bill)|pay for|take \S+ off|knock \S+ off|offer (?:you )?(?:a |an )?(?:full |partial )?(?:refund|credit|discount|partial refund))`;
const MONEY_NOUN = String.raw`(?:refund|credit|discount|partial refund|money back|free night|compensation|reimbursement)`;
const PROMISES: RegExp[] = [
  // "we'll refund", "I can credit you", "we will happily waive", "we'd be glad to take 50% off"
  new RegExp(
    String.raw`\b(?:we|i)(?:'ll|’ll|'d|’d| will| can| could| would|'re going to|’re going to| are going to|'m going to| am going to| shall)\s+(?:\w+ly\s+|also\s+|of course\s+|be (?:happy|glad) to\s+)?(?:${MONEY_VERB}|give you (?:a |an |some |your )?(?:full |partial )?${MONEY_NOUN}|(?:issue|send|process|arrange|make) (?:you )?(?:a |an |the |your )?(?:full |partial )?${MONEY_NOUN})`,
    "i",
  ),
  // "happy to refund the difference", "we're refunding", "we are crediting"
  new RegExp(
    String.raw`\b(?:happy|glad) to (?:${MONEY_VERB})|\bwe(?:'re|’re| are) (?:refunding|crediting|reimbursing|waiving|comping)`,
    "i",
  ),
  // "you'll get a full refund", "you will receive a credit"
  new RegExp(
    String.raw`\byou(?:'ll|’ll| will| would)\s+(?:get|receive|be given|be offered)\s+(?:a |an |your |the |some )?(?:full |partial |small |\w+ )?${MONEY_NOUN}`,
    "i",
  ),
  // "we have refunded", "we've credited your card"
  /\bwe(?:'ve|’ve| have) (?:already )?(?:refunded|credited|reimbursed|waived|comped)/i,
  // "the fee is on us", "that's on us"
  /\b(?:is|are|it's|it’s|that's|that’s) on us\b/i,
  // "you'll be refunded", "it has been refunded", "the fee will be waived"
  /\b(?:you(?:'ll|’ll| will)|(?:has|have) been|will be)\s+(?:refunded|reimbursed|compensated|credited|waived)/i,
  // "no charge", "on the house", "free of charge", "we won't charge you"
  /\b(?:no charge|free of charge|on the house|won't be charged|will not be charged|we won't charge|we will not charge)\b/i,
  // German, French, Spanish, Italian: the same commitments in the languages the sample's guests write.
  /\b(?:wir|ich) (?:werden|können|kann|würden)\b[^.!?]{0,40}?\b(?:(?:zurück)?erstatten|gutschreiben|rabatt|nachlass)|\b(?:erstatten|gutschreiben) wir\b|\bwir erstatten\b|\bsie (?:bekommen|erhalten) (?:ihr geld|eine (?:erstattung|rückerstattung|gutschrift))/i,
  /\b(?:nous|je) (?:vous )?(?:rembourserons|rembourserai|allons vous rembourser|pouvons vous rembourser|vous offrons|offrirons)|\bvous (?:serez|allez être) rembours/i,
  /\b(?:le |les |te )?(?:reembolsaremos|devolveremos|vamos a (?:reembolsar|devolver)|podemos (?:reembolsar|devolver))|\b(?:recibirá|recibirán) (?:un|el) reembolso|\b(?:le|les) (?:haremos|daremos) un descuento/i,
  /\b(?:vi |ti |le )?(?:rimborseremo|rimborsiamo|possiamo rimborsare)|\b(?:riceverà|riceverete) (?:un|il) rimborso|\b(?:vi|le|ti) (?:faremo|daremo) uno sconto/i,
];
const POLICY = /\bcancel\w*\b[^.!?]*\b(?:\d+ days?|days? before|before arrival|in advance)\b/i;
/** A refusal or a hedge, which turns a would-be promise into honest policy ("I can't promise a refund"). */
const NEGATED =
  /\b(?:can't|cannot|can not|unable to|not able to|isn't something|aren't able|no promises?|not promise|won't be able|nicht|nichts|kein|ne (?:peux|pouvons) pas|no (?:podemos|puedo)|non (?:possiamo|posso))\b/i;

/**
 * A clause that commits the business to money (a refund, a credit, a waived fee). Policy text without a
 * commitment passes, and so does a refusal; a negation only counts inside the clause it is in, so
 * "I can't wait to see you, and we'll refund the fee" is still a promise.
 */
export function moneyPromise(text: string): string | null {
  for (const sentence of text.split(/(?<=[.!?])\s+|\n+/)) {
    // The cancellation policy, stated as a rule ("Cancel 30 days before arrival and you'll get a full refund"), commits to nothing new.
    if (POLICY.test(sentence)) continue;
    for (const p of PROMISES) {
      const m = sentence.match(p);
      if (!m || m.index === undefined) continue;
      const clauseStart = Math.max(
        0,
        ...[",", ";", ":", " and ", " but ", " und ", " et ", " y ", " e "].map((b) =>
          sentence.lastIndexOf(b, m.index),
        ),
      );
      if (NEGATED.test(sentence.slice(clauseStart, m.index + m[0].length))) continue;
      return sentence.trim();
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
  "stopp",
  "arret",
  "arrêt",
  "baja",
]);
const OPT_IN = new Set(["start", "unstop", "resume"]);
const bare = (text: string) =>
  text
    .trim()
    .toLowerCase()
    .replace(/[.!\s]+$/g, "");

/**
 * True when the whole message is an opt-out keyword, or one stands alone after the last sentence
 * ("Found somewhere else, thanks. STOP"). Never "cancel" (guests use it about bookings), never "end" or
 * "quit" on their own, and never a STOP inside a sentence ("the alarm won't STOP!").
 */
export function isOptOut(text: string): boolean {
  if (OPT_OUT.has(bare(text))) return true;
  const last =
    text
      .trim()
      .split(/(?<=[.!?])\s+|\n+/)
      .at(-1) ?? "";
  return text.trim() !== last && OPT_OUT.has(bare(last)) && /\bSTOP\b/.test(last);
}

export function isOptIn(text: string): boolean {
  return OPT_IN.has(bare(text));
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
