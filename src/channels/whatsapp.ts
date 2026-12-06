import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import type { Conversation } from "../inbox.ts";
import type { Inbound, Sender } from "./types.ts";

/**
 * WhatsApp Cloud API: the webhook (verification handshake, signature check, payload parsing) and the
 * send call. Shapes follow Meta's Cloud API webhook and messages reference; the payloads in
 * the tests and the sample day are built from the documented examples, not captured from a live number.
 */

// ---------------------------------------------------------------- webhook: GET verification
/** Meta's subscription handshake. Returns the challenge to echo back, or null to answer 403. */
export function verifyChallenge(
  query: Record<string, string | undefined>,
  verifyToken: string,
): string | null {
  const ok = query["hub.mode"] === "subscribe" && query["hub.verify_token"] === verifyToken;
  return ok ? (query["hub.challenge"] ?? null) : null;
}

// ---------------------------------------------------------------- webhook: POST signature
/** Computes the X-Hub-Signature-256 header Meta sends: HMAC-SHA256 of the raw body with the app secret. */
export function sign(rawBody: string | Buffer, appSecret: string): string {
  return `sha256=${createHmac("sha256", appSecret).update(rawBody).digest("hex")}`;
}

/** Checks the signature over the exact bytes received. Parse the JSON only after this passes. */
export function verifySignature(
  rawBody: string | Buffer,
  header: string | undefined,
  appSecret: string,
): boolean {
  if (!header?.startsWith("sha256=")) return false;
  const want = Buffer.from(sign(rawBody, appSecret));
  const given = Buffer.from(header);
  return given.length === want.length && timingSafeEqual(given, want);
}

// ---------------------------------------------------------------- webhook: payload
const Message = z
  .object({
    from: z.string(),
    id: z.string(),
    timestamp: z.string().regex(/^\d+$/),
    type: z.string(),
    text: z.object({ body: z.string() }).optional(),
    image: z.object({ caption: z.string().optional(), id: z.string() }).optional(),
    document: z
      .object({ caption: z.string().optional(), filename: z.string().optional(), id: z.string() })
      .optional(),
    button: z.object({ text: z.string(), payload: z.string().optional() }).optional(),
    interactive: z
      .object({
        type: z.string(),
        button_reply: z.object({ id: z.string(), title: z.string() }).optional(),
        list_reply: z
          .object({ id: z.string(), title: z.string(), description: z.string().optional() })
          .optional(),
      })
      .optional(),
    video: z.object({ caption: z.string().optional(), id: z.string() }).optional(),
    contacts: z
      .array(z.object({ name: z.object({ formatted_name: z.string() }).partial().optional() }).passthrough())
      .optional(),
    location: z
      .object({
        latitude: z.number(),
        longitude: z.number(),
        name: z.string().optional(),
        address: z.string().optional(),
      })
      .optional(),
  })
  .passthrough();

const Status = z
  .object({
    id: z.string(),
    // sent, delivered, read and failed today; any new value is stored as it comes rather than refused.
    status: z.string(),
    timestamp: z.string(),
    recipient_id: z.string(),
    errors: z.array(z.object({ code: z.number(), title: z.string() }).passthrough()).optional(),
  })
  .passthrough();

/** The value of a "messages" change: guest messages and delivery receipts. */
const MessagesValue = z
  .object({
    messaging_product: z.literal("whatsapp"),
    metadata: z.object({ display_phone_number: z.string(), phone_number_id: z.string() }),
    contacts: z
      .array(z.object({ profile: z.object({ name: z.string() }).optional(), wa_id: z.string() }))
      .optional(),
    messages: z.array(Message).optional(),
    statuses: z.array(Status).optional(),
  })
  .passthrough();

/**
 * The envelope. Other fields (template status updates, account alerts) arrive on the same URL with
 * their own value shapes; they are acknowledged and ignored, because answering them with an error
 * makes Meta retry and eventually disable the webhook.
 */
export const WebhookPayload = z.object({
  object: z.literal("whatsapp_business_account"),
  entry: z.array(
    z.object({
      id: z.string(),
      changes: z.array(z.object({ field: z.string(), value: z.unknown() })),
    }),
  ),
});
export type WebhookPayload = z.infer<typeof WebhookPayload>;

export interface StatusUpdate {
  channel_message_id: string;
  status: string;
  at: Date;
  error?: string;
}

export interface Parsed {
  messages: Inbound[];
  statuses: StatusUpdate[];
  /** Messages the inbox does not answer (reactions, unsupported types), with the reason, for the log. */
  skipped: Array<{ id: string; type: string; reason: string }>;
  /** Changes for other webhook fields (template status, account updates), acknowledged and not acted on. */
  ignored: string[];
}

/** Turns a verified webhook body into guest messages and delivery receipts. Throws on a body that isn't a WhatsApp webhook. */
export function parseWebhook(body: unknown): Parsed {
  const payload = WebhookPayload.parse(body);
  const out: Parsed = { messages: [], statuses: [], skipped: [], ignored: [] };
  for (const entry of payload.entry) {
    for (const change of entry.changes) {
      if (change.field !== "messages") {
        out.ignored.push(change.field);
        continue;
      }
      const v = MessagesValue.parse(change.value);
      const names = new Map((v.contacts ?? []).map((c) => [c.wa_id, c.profile?.name ?? null]));
      for (const m of v.messages ?? []) {
        const text = textOf(m);
        if (text === null) {
          out.skipped.push({
            id: m.id,
            type: m.type,
            reason: m.type === "reaction" ? "reaction" : "no text to answer",
          });
          continue;
        }
        out.messages.push({
          channel: "whatsapp",
          channel_message_id: m.id,
          from: m.from,
          name: names.get(m.from) ?? null,
          at: new Date(Number(m.timestamp) * 1000),
          text,
        });
      }
      for (const s of v.statuses ?? []) {
        out.statuses.push({
          channel_message_id: s.id,
          status: s.status,
          at: new Date(Number(s.timestamp) * 1000),
          ...(s.errors?.length ? { error: s.errors.map((e) => `${e.code} ${e.title}`).join("; ") } : {}),
        });
      }
    }
  }
  return out;
}

function textOf(m: z.infer<typeof Message>): string | null {
  switch (m.type) {
    case "text":
      return m.text?.body ?? null;
    case "button":
      return m.button?.text ?? null;
    case "interactive":
      return m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title ?? null;
    case "image":
      return `[photo]${m.image?.caption ? ` ${m.image.caption}` : ""}`;
    case "document":
      return `[document${m.document?.filename ? `: ${m.document.filename}` : ""}]${m.document?.caption ? ` ${m.document.caption}` : ""}`;
    case "audio":
      return "[voice message]";
    case "video":
      return `[video]${m.video?.caption ? ` ${m.video.caption}` : ""}`;
    case "sticker":
      return "[sticker]";
    case "contacts":
      return `[contact card${m.contacts?.[0]?.name?.formatted_name ? `: ${m.contacts[0].name.formatted_name}` : ""}]`;
    case "location":
      return `[location] ${[m.location?.name, m.location?.address].filter(Boolean).join(", ") || `${m.location?.latitude}, ${m.location?.longitude}`}`;
    default:
      return null;
  }
}

// ---------------------------------------------------------------- the 24-hour customer service window
export const WINDOW_MS = 24 * 60 * 60 * 1000;

/** WhatsApp allows free-form replies until 24 hours after the guest's last message; after that, only approved templates. */
export function windowClosesAt(lastInbound: Date): Date {
  return new Date(lastInbound.getTime() + WINDOW_MS);
}

// ---------------------------------------------------------------- sending
export function textPayload(to: string, body: string) {
  return {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to,
    type: "text",
    text: { preview_url: false, body },
  } as const;
}

export function templatePayload(to: string, name: string, language: string, params: string[]) {
  return {
    messaging_product: "whatsapp",
    to,
    type: "template",
    template: {
      name,
      language: { code: language },
      components: params.length
        ? [{ type: "body", parameters: params.map((text) => ({ type: "text", text })) }]
        : [],
    },
  } as const;
}

const SendResponse = z.object({ messages: z.array(z.object({ id: z.string() })).min(1) });

/**
 * Sends through the Graph API. Only used when SEND_MODE=whatsapp with WHATSAPP_TOKEN and
 * WHATSAPP_PHONE_NUMBER_ID set; the sample and the tests never reach the network.
 */
export class WhatsAppSender implements Sender {
  private readonly opts: { token: string; phoneNumberId: string; version?: string; fetch?: typeof fetch };

  constructor(opts: { token: string; phoneNumberId: string; version?: string; fetch?: typeof fetch }) {
    this.opts = opts;
  }

  async send(
    conversation: Conversation,
    text: string,
  ): Promise<{ channel_message_id: string; status: string }> {
    if (conversation.channel !== "whatsapp")
      throw new Error(`${conversation.id} is not a WhatsApp conversation.`);
    const url = `https://graph.facebook.com/${this.opts.version ?? "v23.0"}/${this.opts.phoneNumberId}/messages`;
    const res = await (this.opts.fetch ?? fetch)(url, {
      method: "POST",
      headers: { authorization: `Bearer ${this.opts.token}`, "content-type": "application/json" },
      body: JSON.stringify(textPayload(conversation.handle, text)),
    });
    const json: unknown = await res.json().catch(() => null);
    if (!res.ok) {
      const err = (json as { error?: { code?: number; message?: string } } | null)?.error;
      // 131047: more than 24 hours since the guest's last message; only a template can go out now.
      throw new Error(
        `WhatsApp send failed (${res.status}${err?.code ? `, code ${err.code}` : ""}): ${err?.message ?? "no details"}`,
      );
    }
    return { channel_message_id: SendResponse.parse(json).messages[0]!.id, status: "sent" };
  }
}
