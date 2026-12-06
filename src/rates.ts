import { createHash } from "node:crypto";
import type { Business, Property, Season } from "./business.ts";

/**
 * Prices and stay rules, computed from business.yaml. The model never writes a price: it calls
 * quote_stay, gets a quote id, and puts {{quote}} in its reply where this file's rendering goes.
 * Amounts are integer cents throughout.
 */

export interface StayRequest {
  property: string;
  check_in: string;
  check_out: string;
  guests: number;
  pets: number;
}

export interface QuoteLine {
  kind: "nights" | "discount" | "cleaning" | "pets" | "tax";
  label: string;
  cents: number;
}

export interface Quote extends StayRequest {
  id: string;
  name: string;
  nights: number;
  lines: QuoteLine[];
  total_cents: number;
}

// ---------------------------------------------------------------- dates (YYYY-MM-DD, calendar days, no time zones)
export const addDays = (iso: string, n: number): string => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
export const daysBetween = (a: string, b: string): number =>
  Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
export const weekday = (iso: string): number => new Date(`${iso}T00:00:00Z`).getUTCDay();
export const nightsOf = (check_in: string, check_out: string): string[] =>
  Array.from({ length: Math.max(0, daysBetween(check_in, check_out)) }, (_, i) => addDays(check_in, i));
const isDate = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`));

const DAY = new Intl.DateTimeFormat("en-US", {
  weekday: "short",
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});
/** "Fri, Jul 17" -> "Fri Jul 17" */
export const shortDate = (iso: string): string => DAY.format(new Date(`${iso}T12:00:00Z`)).replace(",", "");

export function seasonOf(biz: Business, night: string): Season {
  const md = night.slice(5);
  for (const s of biz.config.pricing.seasons) if (md >= s.from && md <= s.to) return s.name;
  return "low";
}

function isWeekendNight(biz: Business, night: string): boolean {
  const d = weekday(night);
  return d === 5 || d === 6 || biz.config.pricing.holiday_nights.includes(night);
}

export function nightlyCents(biz: Business, p: Property, night: string): number {
  const base = p.nightly[seasonOf(biz, night)];
  return Math.round((base + (isWeekendNight(biz, night) ? p.weekend_extra : 0)) * 100);
}

// ---------------------------------------------------------------- stay rules (everything except the calendar)
/**
 * Why a stay can't be quoted, in sentences a guest could be told. Empty when the rules allow it.
 * `today` is the business's local date; stays can't start before it.
 */
export function ruleProblems(biz: Business, req: StayRequest, today: string): string[] {
  const p = biz.properties.find((x) => x.id === req.property);
  if (!p) return [`There is no property "${req.property}".`];
  if (!isDate(req.check_in) || !isDate(req.check_out)) return ["Dates must be YYYY-MM-DD."];
  const out: string[] = [];
  const nights = daysBetween(req.check_in, req.check_out);
  if (nights <= 0) return ["Check-out must be after check-in."];
  if (req.check_in < today) out.push(`${shortDate(req.check_in)} is in the past.`);
  if (req.guests < 1) out.push("At least one guest is needed.");
  if (req.guests > p.sleeps) out.push(`${p.name} sleeps ${p.sleeps}.`);
  const fee = biz.config.pricing.pet_fee;
  if (req.pets > 0 && !p.pets) out.push(`${p.name} is pet-free.`);
  else if (req.pets > fee.max_pets) out.push(`Up to ${fee.max_pets} pets per stay.`);
  const season = seasonOf(biz, req.check_in);
  const min = p.min_nights[season];
  if (season === "high" && p.changeover?.high === "saturday") {
    if (weekday(req.check_in) !== 6 || weekday(req.check_out) !== 6 || nights % 7 !== 0)
      out.push(`${p.name} is let by the week in ${seasonName(season)}, Saturday to Saturday.`);
  } else if (nights < min) {
    out.push(`${p.name} has a ${min}-night minimum in ${seasonName(season)}.`);
  }
  return out;
}

const seasonName = (s: Season) =>
  s === "high"
    ? "July and August"
    : s === "shoulder"
      ? "June, September and early October"
      : "the off-season";

// ---------------------------------------------------------------- the quote
export function priceStay(biz: Business, req: StayRequest): Quote {
  const p = biz.property(req.property);
  const pricing = biz.config.pricing;
  const nights = nightsOf(req.check_in, req.check_out);
  const lines: QuoteLine[] = [];

  // Nights grouped by rate, in date order of each group's first night.
  const groups = new Map<number, string[]>();
  for (const n of nights) {
    const c = nightlyCents(biz, p, n);
    groups.set(c, [...(groups.get(c) ?? []), n]);
  }
  for (const [cents, ns] of groups) {
    const each = money(cents);
    const label =
      ns.length <= 3
        ? `${listOf(ns.map(shortDate))} at ${each} a night`
        : `${ns.length} nights at ${each}${ns.every((n) => isWeekendNight(biz, n)) ? " (Fri, Sat and holiday nights)" : ns.every((n) => !isWeekendNight(biz, n)) ? " (Sun to Thu)" : ""}`;
    lines.push({ kind: "nights", label, cents: cents * ns.length });
  }
  const nightsTotal = lines.reduce((a, l) => a + l.cents, 0);

  const discount = [...pricing.discounts]
    .sort((a, b) => b.min_nights - a.min_nights)
    .find((d) => nights.length >= d.min_nights);
  if (discount) {
    lines.push({
      kind: "discount",
      label: `${discount.label} (${discount.percent}% off the nights)`,
      cents: -Math.round((nightsTotal * discount.percent) / 100),
    });
  }
  lines.push({ kind: "cleaning", label: "Cleaning", cents: Math.round(p.cleaning * 100) });
  if (req.pets > 0) {
    lines.push({
      kind: "pets",
      label: `Pet fee (${req.pets} ${req.pets === 1 ? "pet" : "pets"})`,
      cents: Math.round(pricing.pet_fee.per_pet * 100) * req.pets,
    });
  }
  const taxable = lines.reduce((a, l) => a + l.cents, 0);
  lines.push({
    kind: "tax",
    label: `${pricing.tax.label} (${pricing.tax.percent}%)`,
    cents: Math.round((taxable * pricing.tax.percent) / 100),
  });
  const total = lines.reduce((a, l) => a + l.cents, 0);
  const id = `Q-${createHash("sha256")
    .update(JSON.stringify([req.property, req.check_in, req.check_out, req.guests, req.pets, total]))
    .digest("hex")
    .slice(0, 6)
    .toUpperCase()}`;
  return { id, ...req, name: p.name, nights: nights.length, lines, total_cents: total };
}

const listOf = (xs: string[]) =>
  xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`;

export const money = (cents: number): string => {
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const dollars = Math.floor(abs / 100).toLocaleString("en-US");
  const rest = abs % 100;
  return `${sign}$${dollars}${rest ? `.${String(rest).padStart(2, "0")}` : ""}`;
};

/** The block that replaces {{quote}} in a reply. Plain text that reads well in WhatsApp and booking-site inboxes. */
export function renderQuote(q: Quote): string {
  const who = `${q.guests} ${q.guests === 1 ? "guest" : "guests"}${q.pets ? `, ${q.pets} ${q.pets === 1 ? "pet" : "pets"}` : ""}`;
  return [
    `${q.name}, ${shortDate(q.check_in)} to ${shortDate(q.check_out)} (${q.nights} ${q.nights === 1 ? "night" : "nights"}), ${who}`,
    ...q.lines.map((l) => `• ${l.label}: ${money(l.cents)}`),
    `Total: ${money(q.total_cents)}`,
    `Quote ${q.id}. The dates aren't held until you book.`,
  ].join("\n");
}
