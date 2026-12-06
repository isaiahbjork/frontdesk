/**
 * The property handbook: markdown files split into sections with stable ids (`general#pets`,
 * `ketch#hot-water`). Replies cite these ids, and a draft may only cite a section the agent actually
 * retrieved in that run.
 *
 * Search is plain term scoring with a boost for title words. The handbook is a few dozen sections,
 * so this is fast and, more usefully, explainable: the agent sees exactly which sections came back.
 */

export interface Section {
  id: string;
  file: string;
  title: string;
  text: string;
}

const STOP = new Set(
  "a an and are at be by can do does for from has have how i if in is it its me my of on or our the there this to we what when where which with you your".split(
    " ",
  ),
);

export function terms(text: string): string[] {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 1 && !STOP.has(t))
    .map(stem);
}

/** Just enough stemming for "towels"/"towel", "parking"/"park", "kayaks"/"kayak". */
function stem(t: string): string {
  if (t.length > 5 && t.endsWith("ing")) return t.slice(0, -3);
  if (t.length > 4 && t.endsWith("ies")) return `${t.slice(0, -3)}y`;
  if (t.length > 3 && t.endsWith("s") && !t.endsWith("ss")) return t.slice(0, -1);
  return t;
}

export class Handbook {
  readonly sections: Section[];

  constructor(files: Array<{ file: string; text: string }>) {
    this.sections = files.flatMap(({ file, text }) => parseSections(file, text));
    const seen = new Set<string>();
    for (const s of this.sections) {
      if (seen.has(s.id)) throw new Error(`handbook: duplicate section id ${s.id}`);
      seen.add(s.id);
    }
  }

  files(): string[] {
    return [...new Set(this.sections.map((s) => s.file))];
  }

  get(id: string): Section | undefined {
    return this.sections.find((s) => s.id === id);
  }

  /** Sections for a question, best first. With a property, that house's pages plus the general rules. */
  search(query: string, opts: { property?: string; limit?: number } = {}): Section[] {
    const q = terms(query);
    if (q.length === 0) return [];
    const pool = this.sections.filter(
      (s) => !opts.property || s.file === "general" || s.file === opts.property,
    );
    const df = new Map<string, number>();
    for (const s of pool)
      for (const t of new Set(terms(`${s.title} ${s.text}`))) df.set(t, (df.get(t) ?? 0) + 1);
    const scored = pool.map((s) => {
      const title = new Set(terms(s.title));
      const body = terms(s.text);
      let score = 0;
      for (const t of new Set(q)) {
        const idf = Math.log(1 + pool.length / (df.get(t) ?? pool.length));
        if (title.has(t)) score += 2 * idf;
        const hits = body.filter((b) => b === t).length;
        if (hits) score += idf * Math.min(hits, 3) * 0.6;
      }
      if (opts.property && s.file === opts.property) score *= 1.5;
      return { s, score };
    });
    return scored
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || a.s.id.localeCompare(b.s.id))
      .slice(0, opts.limit ?? 4)
      .map((x) => x.s);
  }
}

function parseSections(file: string, text: string): Section[] {
  const out: Section[] = [];
  let current: Section | null = null;
  for (const line of text.split("\n")) {
    const h = line.match(/^##\s+(.+?)\s+\{#([a-z0-9-]+)\}\s*$/);
    if (h) {
      if (current) out.push(current);
      current = { id: `${file}#${h[2]}`, file, title: h[1]!, text: "" };
      continue;
    }
    if (line.startsWith("## "))
      throw new Error(`handbook/${file}.md: section "${line}" needs an id, like "## Parking {#parking}"`);
    if (current && !line.startsWith("# ")) current.text += `${line}\n`;
  }
  if (current) out.push(current);
  return out.map((s) => ({ ...s, text: s.text.trim() }));
}
