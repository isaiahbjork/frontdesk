import type { Booking, Business } from "./business.ts";
import { addDays, daysBetween, ruleProblems, shortDate, weekday, type StayRequest } from "./rates.ts";

/**
 * Availability: the bookings file plus any booking that arrived since (from the channel manager, or a
 * calendar event in the sample day). Only confirmed bookings block dates; an inquiry doesn't.
 */
export class Calendar {
  private readonly biz: Business;
  private readonly arrived: () => Booking[];

  constructor(biz: Business, arrived: () => Booking[]) {
    this.biz = biz;
    this.arrived = arrived;
  }

  /** Confirmed bookings. A booking that arrived later replaces the file's row with the same id (a cancellation, say). */
  bookings(): Booking[] {
    const byId = new Map<string, Booking>();
    for (const b of [...this.biz.bookings, ...this.arrived()]) byId.set(b.id, b);
    return [...byId.values()].filter((b) => b.status === "confirmed");
  }

  /** Confirmed bookings that overlap the stay. Check-out day and the next check-in day may be the same. */
  conflicts(property: string, check_in: string, check_out: string): Booking[] {
    return this.bookings().filter(
      (b) => b.property === property && b.check_in < check_out && check_in < b.check_out,
    );
  }

  /** Every reason the stay can't happen: the house rules, then the calendar. */
  problems(req: StayRequest, today: string): string[] {
    const rules = ruleProblems(this.biz, req, today);
    if (
      rules.some(
        (r) => r.startsWith("There is no") || r.startsWith("Dates must") || r.startsWith("Check-out must"),
      )
    )
      return rules;
    const taken = this.conflicts(req.property, req.check_in, req.check_out).map(
      (b) => `Booked ${shortDate(b.check_in)} to ${shortDate(b.check_out)}.`,
    );
    return [...rules, ...taken];
  }

  /**
   * Open stays of the same length at the same house, nearest to the requested dates first.
   * For a Saturday-to-Saturday house, only Saturday starts are tried.
   */
  alternatives(req: StayRequest, today: string, limit = 3): Array<{ check_in: string; check_out: string }> {
    const nights = Math.max(1, daysBetween(req.check_in, req.check_out));
    const out: Array<{ check_in: string; check_out: string; distance: number }> = [];
    for (let offset = -14; offset <= 28; offset++) {
      const check_in = addDays(req.check_in, offset);
      if (check_in < today) continue;
      const p = this.biz.property(req.property);
      let length = nights;
      if (p.changeover?.high === "saturday" && check_in.slice(5, 7) >= "07" && check_in.slice(5, 7) <= "08") {
        if (weekday(check_in) !== 6) continue;
        length = Math.max(7, Math.round(nights / 7) * 7);
      }
      const check_out = addDays(check_in, length);
      if (this.problems({ ...req, check_in, check_out }, today).length === 0)
        out.push({ check_in, check_out, distance: Math.abs(offset) });
    }
    return out
      .sort((a, b) => a.distance - b.distance || a.check_in.localeCompare(b.check_in))
      .slice(0, limit)
      .map(({ check_in, check_out }) => ({ check_in, check_out }));
  }
}
