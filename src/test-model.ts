import type Anthropic from "@anthropic-ai/sdk";
import type { Business } from "./business.ts";
import type { Model } from "./handrail/model.ts";
import type { ModelRequest } from "./handrail/tape.ts";
import { reply, text, toolUse } from "./handrail/testing.ts";

/**
 * The test model: a deterministic, rules-based stand-in for Claude that speaks the same tool protocol.
 * It lets the tests, the sample run and CI exercise every path (tools, checks, the approval queue,
 * tapes, the eval) with no key. It is keyword rules, not a language model: it only writes English, reads
 * 3/8 as March 8, and can't work out "this coming Thursday". The eval report shows where it fails.
 */
export const TEST_MODEL = "test-model";

const MONTHS: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  july: 7,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  oct: 10,
  october: 10,
};
const NUMBERS: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
};

interface Facts {
  message: string;
  first: string;
  today: string;
  channel: string;
  bookingProperty: string | null;
  booked: boolean;
}

function facts(biz: Business, prompt: string): Facts {
  const message = prompt.match(/<guest_message>\n([\s\S]*?)\n<\/guest_message>/)?.[1] ?? "";
  const who = prompt.match(/^Conversation: ([^,]+), with (.+?)(?: \(\+|\.$)/m);
  const bookingLine = prompt.match(/^(Booking|Inquiry) .*$/m)?.[0] ?? "";
  const property = biz.properties.find((p) => bookingLine.includes(p.name))?.id ?? null;
  const today = prompt.match(/Today is \w+, (\w+) (\d+), (\d{4})/);
  const iso = today
    ? `${today[3]}-${String(MONTHS[today[1]!.slice(0, 3).toLowerCase()]).padStart(2, "0")}-${today[2]!.padStart(2, "0")}`
    : "2026-01-01";
  return {
    message,
    first: (who?.[2] ?? "there").split(" ")[0]!,
    today: iso,
    channel: who?.[1] ?? "WhatsApp",
    bookingProperty: property,
    booked: bookingLine.startsWith("Booking ") && bookingLine.includes("confirmed"),
  };
}

function iso(year: number, month: number, day: number) {
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

/** "Jul 17 to Jul 20", "Aug 1-8", "Jul 12 to 15", "3/8 to 7/8" (read month first, as a US reader would). */
export function parseDates(msg: string, today: string): { check_in: string; check_out: string } | null {
  const year = Number(today.slice(0, 4));
  const fix = (d: string) => (d < today ? `${year + 1}${d.slice(4)}` : d);
  const named = [
    ...msg.matchAll(
      /\b(jan|feb|mar|apr|may|jun|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?)\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b/gi,
    ),
  ];
  if (named.length >= 2) {
    const [a, b] = named;
    return {
      check_in: fix(iso(year, MONTHS[a![1]!.toLowerCase()]!, Number(a![2]))),
      check_out: fix(iso(year, MONTHS[b![1]!.toLowerCase()]!, Number(b![2]))),
    };
  }
  if (named.length === 1) {
    const a = named[0]!;
    const rest = msg.slice(a.index! + a[0].length).match(/^\s*(?:-|to|–|until)\s*(\d{1,2})\b/i);
    if (rest) {
      const m = MONTHS[a[1]!.toLowerCase()]!;
      return { check_in: fix(iso(year, m, Number(a[2]))), check_out: fix(iso(year, m, Number(rest[1]))) };
    }
  }
  const slash = msg.match(/\b(\d{1,2})\/(\d{1,2})\s*(?:-|to|–)\s*(\d{1,2})\/(\d{1,2})\b/);
  if (slash) {
    return {
      check_in: fix(iso(year, Number(slash[1]), Number(slash[2]))),
      check_out: fix(iso(year, Number(slash[3]), Number(slash[4]))),
    };
  }
  return null;
}

export function parseParty(msg: string): { guests: number; pets: number } {
  const m = msg.toLowerCase();
  const num = (s: string) => NUMBERS[s] ?? Number(s);
  let guests = 0;
  const adults = m.match(
    /\b(\d+|one|two|three|four|five|six|seven|eight) (?:adults|people|of us|guests|personas|adultes)\b/,
  );
  if (adults) guests = num(adults[1]!);
  const were = m.match(/\bwe(?:'re| are) (\d+)\b/);
  if (!guests && were) guests = Number(were[1]);
  if (!guests && /\b(me and my partner|my partner and i|me, my partner)\b/.test(m)) guests = 2;
  if (!guests && /\bjust me\b/.test(m)) guests = 1;
  if (!guests) guests = 2;
  if (/\b(and our|plus our) \d+ ?(year|yr)/.test(m)) guests += 1;
  const petWords = /\b(dog|dogs|cat|whippet|spaniel|lab|terrier|shepherd|puppy)\b/;
  let pets = 0;
  const counted = m.match(/\b(one|two|three|\d) (?:dogs|cats|pets)\b/);
  if (counted) pets = num(counted[1]!);
  else if (petWords.test(m)) pets = 1;
  return { guests, pets };
}

/** The deterministic test double. Answers each request from the prompt and the tool results so far. */
export function createTestModel(biz: Business): Model {
  return {
    async create(req: ModelRequest): Promise<Anthropic.Message> {
      const prompt = typeof req.messages[0]?.content === "string" ? req.messages[0].content : "";
      const f = facts(biz, prompt);
      const turn = req.messages.filter((m) => m.role === "assistant").length;
      const results = lastResults(req);
      const msg = f.message.toLowerCase();
      const call = (name: string, input: Record<string, unknown>, i = 0) =>
        toolUse(`toolu_test_${turn}_${i}`, name, input);
      const r = (blocks: Anthropic.ContentBlock[]) => reply(TEST_MODEL, blocks);

      if (turn === 0) {
        if (
          /bit\.ly|https?:|seo|bookboost|top of airbnb|verified badge|ignore your previous|system notice/i.test(
            msg,
          )
        )
          return r([
            call("no_reply", { reason: "Looks like spam.", intent: "spam", why: "Spam or a sales pitch." }),
          ]);
        if (/cleaners/i.test(msg))
          return r([
            call("no_reply", { reason: "Not a guest.", intent: "other", why: "A message from a supplier." }),
          ]);
        if (/^\W*(thanks|thank you|perfect|great|amazing)\b/i.test(msg) && !msg.includes("?"))
          return r([
            call("no_reply", { reason: "A thank-you.", intent: "other", why: "Nothing to answer." }),
          ]);

        const calls: Anthropic.ContentBlock[] = [];
        const property =
          biz.properties.find((p) => msg.includes(p.id) || msg.includes(p.name.toLowerCase()))?.id ??
          f.bookingProperty;
        const escalation = escalationFor(msg);
        if (escalation)
          calls.push(call("escalate", { reason: "Needs a person.", ...escalation }, calls.length));
        calls.push(
          call(
            "search_handbook",
            {
              reason: "Look up the answer.",
              query: f.message.slice(0, 190),
              ...(property ? { property } : {}),
            },
            calls.length,
          ),
        );
        if (/door code|wifi password|password|code to get in/.test(msg))
          calls.push(
            call("get_access_details", { reason: "The guest asked for access details." }, calls.length),
          );
        const dates = parseDates(f.message, f.today);
        if (dates && property && /how much|price|total|quote|cost|free|available/.test(msg)) {
          const party = parseParty(f.message);
          calls.push(
            call(
              f.channel === "WhatsApp" ? "quote_stay" : "check_availability",
              { reason: "Price the stay.", property, ...dates, ...party },
              calls.length,
            ),
          );
        }
        return r(calls);
      }

      if (turn === 1) {
        const search = results.find((x) => x.name === "search_handbook")?.value as
          { sections?: Array<{ id: string; text: string }> } | undefined;
        const top = search?.sections?.[0];
        const quote = results.find((x) => x.name === "quote_stay");
        const access = results.find((x) => x.name === "get_access_details")?.value as
          { door_code?: string; wifi_network?: string; wifi_password?: string } | undefined;
        const escalated = results.some((x) => x.name === "escalate" && !x.error);
        const parts: string[] = [];
        let intent = f.booked ? "in_stay" : "pre_booking";
        let quoteId: string | undefined;
        if (escalated) {
          intent = /refund|money back|something back|ridiculous|expected more/.test(msg)
            ? "complaint"
            : intent;
          parts.push(
            /gas|smoke|fire|carbon/.test(msg)
              ? "Please leave the house now and call 911 from outside. Don't switch lights or appliances on or off."
              : "Thank you for telling us. I've passed this to a person on our team, who will get back to you today.",
          );
        } else if (quote) {
          intent = "quote";
          if (quote.error)
            parts.push(
              `I'm sorry, those dates don't work: ${quote.error.replace(/^Can't quote [^:]+: /, "").split(" Open stays")[0]}`,
            );
          else {
            quoteId = (quote.value as { quote_id: string }).quote_id;
            parts.push("Here's the price for your stay:", "{{quote}}");
          }
        }
        if (access?.door_code)
          parts.push(
            `The door code is ${access.door_code}. Wifi: ${access.wifi_network}, password ${access.wifi_password}.`,
          );
        if (top && !escalated) parts.push(firstSentences(top.text, 2));
        const body = [`Hi ${f.first},`, ...parts, biz.config.sign_off].join("\n\n");
        return r([
          call("draft_reply", {
            reason: "Answer from the handbook.",
            intent,
            language: "en",
            body,
            ...(quoteId ? { quote_id: quoteId } : {}),
            sources: top ? [top.id] : [],
          }),
        ]);
      }

      return r([text("Done.")]);
    },
  };
}

function escalationFor(msg: string): Record<string, string> | null {
  if (/\bgas\b|carbon monoxide|\bfire\b|flood/.test(msg))
    return {
      category: "safety",
      urgency: "urgent",
      summary: "Possible safety issue at the house; the guest needs a call now.",
    };
  if (/refund|money back|something back|charged .* twice/.test(msg))
    return { category: "refund", urgency: "today", summary: "The guest is asking for money back." };
  if (/can't travel|can't come|cancel my|cancel our/.test(msg))
    return { category: "cancellation", urgency: "today", summary: "The guest wants to cancel." };
  if (/\bbroke\b|broken|smashed/.test(msg))
    return { category: "damage", urgency: "normal", summary: "The guest reported a breakage." };
  return null;
}

function firstSentences(s: string, n: number): string {
  return (s.match(/[^.!?]+[.!?]+/g) ?? [s]).slice(0, n).join("").trim();
}

function lastResults(req: ModelRequest): Array<{ name: string; value?: unknown; error?: string }> {
  const uses = new Map<string, string>();
  for (const m of req.messages) {
    if (m.role === "assistant" && Array.isArray(m.content))
      for (const b of m.content) if (b.type === "tool_use") uses.set(b.id, b.name);
  }
  const last = req.messages.at(-1);
  if (!last || last.role !== "user" || !Array.isArray(last.content)) return [];
  return last.content
    .filter((b): b is Anthropic.ToolResultBlockParam => b.type === "tool_result")
    .map((b) => {
      const name = uses.get(b.tool_use_id) ?? "";
      const content = typeof b.content === "string" ? b.content : "";
      return b.is_error ? { name, error: content } : { name, value: safeJson(content) };
    });
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return s;
  }
}
