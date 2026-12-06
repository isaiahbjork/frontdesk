import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { Handbook } from "./handbook.ts";

/**
 * The business the inbox works for: houses, rates, channel rules, bookings, access details and the
 * handbook. Everything is read from one folder (sample/ in this repo) and validated here, so a typo
 * in a rate fails at startup with the file and the field, not halfway through a guest's quote.
 */

const MonthDay = z.string().regex(/^\d{2}-\d{2}$/, "use MM-DD, e.g. 07-01");
const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "use YYYY-MM-DD");
const Money = z.number().nonnegative();
const Seasonal = <T extends z.ZodType>(t: T) => z.object({ low: t, shoulder: t, high: t });
export type Season = "low" | "shoulder" | "high";

export const ChannelId = z.enum(["whatsapp", "airbnb", "booking", "vrbo"]);
export type ChannelId = z.infer<typeof ChannelId>;

const Property = z.object({
  name: z.string(),
  bedrooms: z.number().int().positive(),
  sleeps: z.number().int().positive(),
  pets: z.boolean(),
  summary: z.string(),
  nightly: Seasonal(Money),
  weekend_extra: Money,
  cleaning: Money,
  min_nights: Seasonal(z.number().int().positive()),
  changeover: z.object({ high: z.literal("saturday").optional() }).optional(),
});
export type Property = z.infer<typeof Property> & { id: string };

export const BusinessConfig = z.object({
  name: z.string(),
  sign_off: z.string(),
  town: z.string(),
  time_zone: z.string(),
  website: z.string(),
  staff: z.array(z.string()).min(1),
  channels: z.record(
    ChannelId,
    z.object({ label: z.string(), quotes: z.boolean(), note: z.string().optional() }),
  ),
  check_in: z.string().regex(/^\d{2}:\d{2}$/),
  check_out: z.string().regex(/^\d{2}:\d{2}$/),
  pricing: z.object({
    currency: z.literal("USD"),
    seasons: z.array(z.object({ name: z.enum(["shoulder", "high"]), from: MonthDay, to: MonthDay })),
    holiday_nights: z.array(IsoDate),
    discounts: z.array(
      z.object({
        min_nights: z.number().int().positive(),
        percent: z.number().min(0).max(100),
        label: z.string(),
      }),
    ),
    pet_fee: z.object({ per_pet: Money, max_pets: z.number().int().nonnegative() }),
    tax: z.object({ label: z.string(), percent: z.number().min(0).max(100) }),
  }),
  properties: z.record(z.string().regex(/^[a-z][a-z0-9-]*$/), Property),
});
export type BusinessConfig = z.infer<typeof BusinessConfig>;

export const Booking = z.object({
  id: z.string().min(1),
  property: z.string(),
  check_in: IsoDate,
  check_out: IsoDate,
  status: z.enum(["confirmed", "inquiry", "cancelled"]),
  channel: ChannelId,
  channel_ref: z.string(),
  guest: z.string(),
  phone: z.string(),
  guests: z.coerce.number().int().nonnegative(),
  pets: z.coerce.number().int().nonnegative(),
});
export type Booking = z.infer<typeof Booking>;

const Access = z.record(
  z.string(),
  z.object({ door_code: z.string(), wifi_network: z.string(), wifi_password: z.string(), note: z.string() }),
);
export type Access = z.infer<typeof Access>[string];

export class Business {
  readonly dir: string;
  readonly config: BusinessConfig;
  readonly properties: Property[];
  readonly bookings: Booking[];
  readonly access: Record<string, Access>;
  readonly handbook: Handbook;

  constructor(dir: string) {
    this.dir = dir;
    this.config = parseFile(join(dir, "business.yaml"), BusinessConfig);
    this.properties = Object.entries(this.config.properties).map(([id, p]) => ({ id, ...p }));
    this.bookings = readCsv(join(dir, "bookings.csv")).map((row, i) => {
      const parsed = Booking.safeParse(row);
      if (!parsed.success) throw new Error(`bookings.csv row ${i + 2}: ${issues(parsed.error)}`);
      if (!this.config.properties[parsed.data.property])
        throw new Error(`bookings.csv row ${i + 2}: unknown property "${parsed.data.property}"`);
      if (parsed.data.check_out <= parsed.data.check_in)
        throw new Error(`bookings.csv row ${i + 2}: check_out must be after check_in`);
      return parsed.data;
    });
    this.access = parseFile(join(dir, "access.yaml"), Access);
    for (const p of this.properties) {
      if (!this.access[p.id]) throw new Error(`access.yaml: no entry for property "${p.id}"`);
    }
    const handbookDir = join(dir, "handbook");
    this.handbook = new Handbook(
      readdirSync(handbookDir)
        .filter((f) => f.endsWith(".md"))
        .sort()
        .map((f) => ({ file: f.replace(/\.md$/, ""), text: readFileSync(join(handbookDir, f), "utf8") })),
    );
    for (const file of this.handbook.files()) {
      if (file !== "general" && !this.config.properties[file])
        throw new Error(`handbook/${file}.md: no property "${file}" in business.yaml`);
    }
  }

  property(id: string): Property {
    const p = this.properties.find((x) => x.id === id);
    if (!p) throw new Error(`No property "${id}". Known: ${this.properties.map((x) => x.id).join(", ")}.`);
    return p;
  }

  /** Every door code and wifi password, so a draft can be checked for one it was not given. */
  secrets(): string[] {
    return Object.values(this.access).flatMap((a) => [a.door_code, a.wifi_password]);
  }
}

function parseFile<T>(path: string, schema: z.ZodType<T>): T {
  if (!existsSync(path)) throw new Error(`Missing ${path}.`);
  const parsed = schema.safeParse(parseYaml(readFileSync(path, "utf8"), { schema: "core" }));
  if (!parsed.success) throw new Error(`${path}: ${issues(parsed.error)}`);
  return parsed.data;
}

function issues(error: z.ZodError): string {
  return error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
}

/** A small CSV reader: comma-separated, a header row, no quoted commas (the sample files have none). */
export function readCsv(path: string): Record<string, string>[] {
  const [header, ...rows] = readFileSync(path, "utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim() !== "");
  if (!header) return [];
  const cols = header.split(",");
  return rows.map((line) => {
    const cells = line.split(",");
    if (cells.length !== cols.length)
      throw new Error(`${path}: expected ${cols.length} columns, got ${cells.length} in "${line}"`);
    return Object.fromEntries(cols.map((c, i) => [c, cells[i]!.trim()]));
  });
}
