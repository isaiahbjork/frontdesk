import type { Channel, Quote } from "./types.ts";

export function Mark() {
  return (
    <svg className="mark" viewBox="0 0 32 32" aria-hidden>
      <rect width="32" height="32" rx="7" />
      <path d="M8 22h16M10 22a6 6 0 0 1 12 0M16 13.5v2.5" />
    </svg>
  );
}

let zone = "America/New_York";
export const setZone = (tz: string) => void (zone = tz);

/** "14:05" in the business's time zone. */
export const hhmm = (iso: string) =>
  new Intl.DateTimeFormat("en-GB", {
    timeZone: zone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(new Date(iso));
/** "Sat Jul 11" */
export const dayLabel = (iso: string) =>
  new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "short", month: "short", day: "numeric" })
    .format(new Date(iso))
    .replace(",", "");

export const usd = (n: number | null | undefined) =>
  !n ? "$0" : n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(3)}`;
export const num = (n: number | null | undefined) => (n ?? 0).toLocaleString("en-US");
export const cents = (c: number) => {
  const abs = Math.abs(c);
  const s = `$${Math.floor(abs / 100).toLocaleString("en-US")}${abs % 100 ? `.${String(abs % 100).padStart(2, "0")}` : ""}`;
  return c < 0 ? `-${s}` : s;
};

const CHANNEL: Record<Channel, string> = {
  whatsapp: "WA",
  airbnb: "Airbnb",
  booking: "Booking",
  vrbo: "Vrbo",
};
export function ChannelTag({ channel }: { channel: Channel }) {
  return <span className={`ch ch-${channel}`}>{CHANNEL[channel]}</span>;
}

/** The breakdown quote_stay computed, as the guest receives it (plain text lines), laid out to read at a glance. */
export function QuoteBlock({ quote }: { quote: Quote }) {
  const head = `${quote.name}, ${quote.nights} ${quote.nights === 1 ? "night" : "nights"}, ${quote.guests} ${quote.guests === 1 ? "guest" : "guests"}${quote.pets ? `, ${quote.pets} ${quote.pets === 1 ? "pet" : "pets"}` : ""}`;
  return (
    <div className="quote" role="table" aria-label={`Quote ${quote.id}`}>
      <p className="quote-head">{head}</p>
      {quote.lines.map((l) => (
        <div className="quote-line" role="row" key={l.label}>
          <span role="cell">{l.label}</span>
          <span role="cell" className="amt">
            {cents(l.cents)}
          </span>
        </div>
      ))}
      <div className="quote-line total" role="row">
        <span role="cell">Total</span>
        <span role="cell" className="amt">
          {cents(quote.total_cents)}
        </span>
      </div>
      <p className="quote-foot">
        Quote {quote.id} · computed by <code>quote_stay</code> from the rate table; the model never types a
        price
      </p>
    </div>
  );
}

/** A draft body with {{quote}} replaced by the computed breakdown. */
export function DraftBody({ body, quote }: { body: string; quote: Quote | null }) {
  const [before, after] = body.split("{{quote}}") as [string, string | undefined];
  return (
    <div className="body">
      {before.trim() && <p className="text">{before.trim()}</p>}
      {quote && after !== undefined && <QuoteBlock quote={quote} />}
      {after?.trim() && <p className="text">{after.trim()}</p>}
    </div>
  );
}
