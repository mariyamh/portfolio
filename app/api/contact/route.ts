import { validateContact, type ContactFields } from "@/lib/validate-contact";
import { site } from "@/content/site";
import nodemailer from "nodemailer";

/**
 * The contact endpoint.
 *
 * Each submission is emailed to my inbox via Gmail SMTP with an app password.
 * Credentials never leave the server. If Gmail is not configured the endpoint
 * says so and the form falls back to a prefilled mailto link.
 */

export const runtime = "nodejs";

/** Best-effort, per-instance. A real deployment behind several instances would
 *  want this in Redis; for a personal site one process is the whole fleet. */
const WINDOW_MS = 60 * 60 * 1000;
const MAX_PER_WINDOW = 5;
const hits = new Map<string, number[]>();

function rateLimited(ip: string): boolean {
  const now = Date.now();
  const recent = (hits.get(ip) ?? []).filter((t) => now - t < WINDOW_MS);
  recent.push(now);
  hits.set(ip, recent);

  // Keep the map from growing without bound on a long-lived process.
  if (hits.size > 5000) {
    for (const [key, times] of hits) {
      if (times.every((t) => now - t >= WINDOW_MS)) hits.delete(key);
    }
  }

  return recent.length > MAX_PER_WINDOW;
}

type Lead = {
  name: string;
  email: string;
  message: string;
};

async function sendGmail(user: string, pass: string, to: string, lead: Lead) {
  const transport = nodemailer.createTransport({
    service: "gmail",
    auth: { user, pass },
  });
  await transport.sendMail({
    // Gmail only sends as the authenticated account; reply-to reaches the visitor.
    from: `Portfolio <${user}>`,
    to,
    replyTo: `${lead.name} <${lead.email}>`,
    subject: `Portfolio enquiry — ${lead.name}`,
    text: `From: ${lead.name} <${lead.email}>\n\n${lead.message}`,
  });
}

function json(body: unknown, status: number) {
  return Response.json(body, { status });
}

export async function POST(request: Request) {
  const ip =
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "unknown";

  if (rateLimited(ip)) {
    return json(
      { error: "That is a lot of messages. Try again later, or email me directly." },
      429,
    );
  }

  let body: Partial<ContactFields> & { website?: string; startedAt?: number };
  try {
    body = await request.json();
  } catch {
    return json({ error: "Malformed request." }, 400);
  }

  // Spam, caught two ways: a field no human sees, and a form submitted faster
  // than anyone could type it. Both fail silently so a bot learns nothing.
  const looksAutomated =
    Boolean(body.website) ||
    typeof body.startedAt !== "number" ||
    Date.now() - body.startedAt < 2000;

  if (looksAutomated) return json({ ok: true }, 200);

  const errors = validateContact(body);
  if (Object.keys(errors).length > 0) return json({ errors }, 422);

  const gmailUser = process.env.GMAIL_USER;
  const gmailPass = process.env.GMAIL_APP_PASSWORD;
  const to = process.env.CONTACT_TO_EMAIL || site.email;

  if (!gmailUser || !gmailPass) {
    return json({ error: "not_configured" }, 503);
  }

  const lead: Lead = {
    name: body.name!.trim(),
    email: body.email!.trim(),
    message: body.message!.trim(),
  };

  try {
    await sendGmail(gmailUser, gmailPass, to, lead);
  } catch (error) {
    console.error("contact: delivery failed", error);
    return json({ error: "Sending failed. Please email me directly." }, 502);
  }

  return json({ ok: true }, 200);
}
