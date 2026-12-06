import type { ConsoleData, EvalReport } from "./types.ts";

/** Reads the console data: static files on GitHub Pages, or the same shapes from `frontdesk serve`. */

async function get<T>(path: string): Promise<T> {
  const token = serverToken();
  const r = await fetch(
    `./data/${path}`,
    token ? { headers: { authorization: `Bearer ${token}` } } : undefined,
  );
  if (!r.ok) throw new Error(`${path}: ${r.status} ${r.statusText}`);
  return (await r.json()) as T;
}

export const loadDay = () => get<ConsoleData>("day.json");
export const loadEval = () => get<EvalReport>("eval.json");

/** The bearer token from `frontdesk serve`, passed in the URL fragment so it never reaches a server log. */
let token: string | null | undefined;
export function serverToken(): string | null {
  if (token !== undefined) return token;
  const match = location.hash.match(/token=([\w-]+)/);
  try {
    if (match) sessionStorage.setItem("frontdesk-token", match[1]!);
    token = match?.[1] ?? sessionStorage.getItem("frontdesk-token");
  } catch {
    token = match?.[1] ?? null;
  }
  return token;
}

/** The approver's name, asked once per tab and written on every decision. */
export function approverName(): string {
  try {
    return sessionStorage.getItem("frontdesk-approver") ?? "";
  } catch {
    return "";
  }
}

export function setApproverName(name: string): void {
  try {
    sessionStorage.setItem("frontdesk-approver", name);
  } catch {
    // private mode: the name lives only in component state
  }
}

async function post(path: string, body: unknown): Promise<unknown> {
  const r = await fetch(`./api/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${serverToken() ?? ""}` },
    body: JSON.stringify(body),
  });
  const json = (await r.json()) as { error?: string };
  if (!r.ok) throw new Error(json.error ?? `HTTP ${r.status}`);
  return json;
}

export const sendDecision = (
  id: string,
  d: { action: "approve" | "reject"; by: string; body?: string; note?: string },
) =>
  post(`approvals/${id}`, {
    action: d.action,
    by: d.by,
    note: d.note,
    ...(d.body ? { input: { body: d.body } } : {}),
  });

export const takeOver = (conversationId: string, by: string) =>
  post(`conversations/${encodeURIComponent(conversationId)}/takeover`, { by });
export const handBack = (conversationId: string, by: string) =>
  post(`conversations/${encodeURIComponent(conversationId)}/handback`, { by });
