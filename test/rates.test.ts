import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Business, parseCsv } from "../src/business.ts";
import { Calendar } from "../src/calendar.ts";
import { money, priceStay, renderQuote, ruleProblems } from "../src/rates.ts";

const biz = new Business(join(import.meta.dirname, "../sample"));
const today = "2026-07-11";

describe("prices come from the rate table, in cents", () => {
  it("prices a three-night summer weekend at Dune Cottage with a dog", () => {
    const q = priceStay(biz, {
      property: "dune",
      check_in: "2026-07-17",
      check_out: "2026-07-20",
      guests: 4,
      pets: 1,
    });
    expect(q.lines.map((l) => [l.label, money(l.cents)])).toEqual([
      ["Fri Jul 17 and Sat Jul 18 at $365 a night", "$730"],
      ["Sun Jul 19 at $325 a night", "$325"],
      ["Cleaning", "$150"],
      ["Pet fee (1 pet)", "$75"],
      ["Lodging tax (9%)", "$115.20"],
    ]);
    expect(money(q.total_cents)).toBe("$1,395.20");
    expect(q.nights).toBe(3);
  });

  it("takes the biggest discount the stay qualifies for, off the nights only", () => {
    const q = priceStay(biz, {
      property: "loft",
      check_in: "2026-09-06",
      check_out: "2026-10-04",
      guests: 2,
      pets: 0,
    });
    const nights = q.lines.filter((l) => l.kind === "nights").reduce((a, l) => a + l.cents, 0);
    const discount = q.lines.find((l) => l.kind === "discount")!;
    expect(discount.label).toBe("Monthly stay (20% off the nights)");
    expect(discount.cents).toBe(-Math.round(nights * 0.2));
    expect(q.lines.filter((l) => l.kind === "discount")).toHaveLength(1);
  });

  it("prices holiday nights like Fridays and Saturdays", () => {
    const q = priceStay(biz, {
      property: "lantern",
      check_in: "2026-09-05",
      check_out: "2026-09-07",
      guests: 2,
      pets: 0,
    });
    // Sat Sep 5 is a weekend night and Sun Sep 6 is Labor Day weekend's holiday night: both at 155 + 25.
    expect(q.lines[0]).toMatchObject({ kind: "nights", cents: 2 * 18_000 });
  });

  it("renders a block that reads well in WhatsApp, with the quote id and no hold on the dates", () => {
    const q = priceStay(biz, {
      property: "dune",
      check_in: "2026-07-17",
      check_out: "2026-07-20",
      guests: 4,
      pets: 1,
    });
    const text = renderQuote(q);
    expect(text.split("\n")[0]).toBe("Dune Cottage, Fri Jul 17 to Mon Jul 20 (3 nights), 4 guests, 1 pet");
    expect(text).toContain("Total: $1,395.20");
    expect(text).toContain(`Quote ${q.id}. The dates aren't held until you book.`);
  });

  it("gives the same id for the same stay, so a replay produces the same quote", () => {
    const req = { property: "ketch", check_in: "2026-07-22", check_out: "2026-07-26", guests: 4, pets: 0 };
    expect(priceStay(biz, req).id).toBe(priceStay(biz, req).id);
    expect(priceStay(biz, req).id).not.toBe(priceStay(biz, { ...req, guests: 3 }).id);
  });
});

describe("stay rules, in sentences a guest could be told", () => {
  it("knows sleeps, pets, minimum stays and Saturday changeovers", () => {
    expect(
      ruleProblems(
        biz,
        { property: "loft", check_in: "2026-07-20", check_out: "2026-07-23", guests: 3, pets: 0 },
        today,
      ),
    ).toEqual(["Harbor Loft sleeps 2."]);
    expect(
      ruleProblems(
        biz,
        { property: "boathouse", check_in: "2026-07-25", check_out: "2026-07-29", guests: 2, pets: 1 },
        today,
      ),
    ).toEqual(["The Boathouse is pet-free."]);
    expect(
      ruleProblems(
        biz,
        { property: "lantern", check_in: "2026-07-16", check_out: "2026-07-17", guests: 2, pets: 0 },
        today,
      ),
    ).toEqual(["Lantern Cabin has a 3-night minimum in July and August."]);
    expect(
      ruleProblems(
        biz,
        { property: "pilot", check_in: "2026-07-22", check_out: "2026-07-26", guests: 7, pets: 0 },
        today,
      ),
    ).toEqual(["Pilot's Rest is let by the week in July and August, Saturday to Saturday."]);
    expect(
      ruleProblems(
        biz,
        { property: "dune", check_in: "2026-07-10", check_out: "2026-07-13", guests: 2, pets: 3 },
        today,
      ),
    ).toEqual(["Fri Jul 10 is in the past.", "Up to 2 pets per stay."]);
  });

  it("lets a check-out day and the next check-in share a date, and offers the nearest open stays", () => {
    const cal = new Calendar(biz, () => []);
    // B-2335 checks in at Dune on Jul 20; a stay ending that morning fits.
    expect(
      cal.problems(
        { property: "dune", check_in: "2026-07-17", check_out: "2026-07-20", guests: 4, pets: 1 },
        today,
      ),
    ).toEqual([]);
    expect(
      cal.problems(
        { property: "dune", check_in: "2026-07-18", check_out: "2026-07-21", guests: 4, pets: 1 },
        today,
      ),
    ).toEqual(["Booked Mon Jul 20 to Mon Jul 27."]);
    const nearby = cal.alternatives(
      { property: "pilot", check_in: "2026-07-22", check_out: "2026-07-26", guests: 7, pets: 0 },
      today,
    );
    // Saturday-to-Saturday weeks only, nearest start first: Jul 25 is 3 days from Jul 22, Jul 18 is 4.
    // Jul 11 and Aug 1 are booked.
    expect(nearby).toEqual([
      { check_in: "2026-07-25", check_out: "2026-08-01" },
      { check_in: "2026-07-18", check_out: "2026-07-25" },
      { check_in: "2026-08-08", check_out: "2026-08-15" },
    ]);
  });

  it("blocks dates for bookings that arrive during the day, but not for inquiries", () => {
    const arrived = [
      {
        id: "B-1",
        property: "ketch",
        check_in: "2026-07-12",
        check_out: "2026-07-15",
        status: "confirmed" as const,
        channel: "airbnb" as const,
        channel_ref: "1",
        guest: "N",
        phone: "",
        guests: 3,
        pets: 0,
      },
    ];
    const cal = new Calendar(biz, () => arrived);
    expect(cal.conflicts("ketch", "2026-07-12", "2026-07-15").map((b) => b.id)).toEqual(["B-1"]);
    // I-4404 is an inquiry for the Boathouse; it holds nothing.
    expect(cal.conflicts("boathouse", "2026-07-25", "2026-07-29").map((b) => b.id)).toEqual([]);
  });
});

describe("bookings from the channel manager", () => {
  it("replace the file's row with the same id, so a cancellation frees the dates", () => {
    const cancelled = { ...biz.bookings.find((b) => b.id === "B-2347")!, status: "cancelled" as const };
    const cal = new Calendar(biz, () => [cancelled]);
    expect(cal.conflicts("dune", "2026-08-08", "2026-08-15")).toEqual([]);
  });
});

describe("CSV files from a channel export", () => {
  it("keep quoted commas, quotes and line breaks inside a field", () => {
    expect(parseCsv('id,guest,note\nB-1,"Smith, Jo","said ""hi""\nat 4"\r\nB-2,Ana,\n')).toEqual([
      ["id", "guest", "note"],
      ["B-1", "Smith, Jo", 'said "hi"\nat 4'],
      ["B-2", "Ana", ""],
    ]);
  });
});

describe("business.yaml is validated at startup", () => {
  it("names the file and field of a mistake", () => {
    expect(() => new Business(join(import.meta.dirname, "fixtures/bad-business"))).toThrow(
      /business\.yaml: properties\.dune\.nightly\.high/,
    );
  });
});
