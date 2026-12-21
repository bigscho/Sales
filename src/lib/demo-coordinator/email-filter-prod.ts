// Production lookups + optional AI triage for the Missive email filter.
// Existing-client checks read Deal / Payment / MrrEvent — the Sales DB has no
// separate Intercom/onboarding tables, so client-ops language is a second net.

import { prisma } from "@/lib/db";
import { htmlToPlainText } from "./text";
import { normalizeEmailLower, normalizePhone10 } from "./keys";
import {
  AI_TRIAGE_TIMEOUT_MS,
  buildAiTriagePrompt,
  emailFilterAiKey,
  isNonDemoBookedProspect,
  parseAiTriageResponse,
  type BookedProspect,
  type ClientRecord,
  type EmailFilterLookups,
  type IncomingEmail,
} from "./email-filter";
import { getMissiveMessage } from "@/lib/missive";

const CLIENT_DEAL_STATUSES = ["closed_won", "held"];
const CLIENT_PAYMENT_STATUSES = ["succeeded", "partially_refunded"];

export function prodEmailFilterLookups(): EmailFilterLookups {
  return {
    async findClientByEmail(email) {
      const normalized = normalizeEmailLower(email);
      if (!normalized) return null;
      const deal = await prisma.deal.findFirst({
        where: {
          prospectEmail: { equals: normalized, mode: "insensitive" },
          status: { in: CLIENT_DEAL_STATUSES },
        },
        select: { prospectName: true, prospectEmail: true, status: true },
      });
      if (deal) {
        return {
          email: deal.prospectEmail,
          name: deal.prospectName,
          reason: `existing_client_deal_${deal.status}`,
        };
      }
      const payment = await prisma.payment.findFirst({
        where: {
          customerEmail: { equals: normalized, mode: "insensitive" },
          status: { in: CLIENT_PAYMENT_STATUSES },
        },
        select: { customerEmail: true, customerName: true },
      });
      if (payment) {
        return {
          email: payment.customerEmail,
          name: payment.customerName,
          reason: "existing_client_payment",
        };
      }
      return null;
    },
    async findClientByName(name) {
      const trimmed = name.trim();
      if (trimmed.length < 5 || !trimmed.includes(" ")) return null;
      const deal = await prisma.deal.findFirst({
        where: {
          prospectName: { equals: trimmed, mode: "insensitive" },
          status: { in: CLIENT_DEAL_STATUSES },
        },
        select: { prospectName: true, prospectEmail: true, status: true },
      });
      if (deal) {
        return {
          email: deal.prospectEmail,
          name: deal.prospectName,
          reason: `existing_client_deal_${deal.status}`,
        };
      }
      const mrr = await prisma.mrrEvent.findFirst({
        where: { clientName: { equals: trimmed, mode: "insensitive" } },
        select: { clientName: true },
      });
      if (mrr) {
        return { email: null, name: mrr.clientName, reason: "existing_client_mrr" };
      }
      return null;
    },
    async findBookedProspects(now) {
      const start = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);
      const end = new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000);
      const bookings = await prisma.booking.findMany({
        where: {
          supersededAt: null,
          demoDate: { gte: start, lte: end },
        },
        select: { prospectName: true, prospectEmail: true, prospectPhone: true },
        take: 500,
      });
      const items = await prisma.demoCoordinatorItem.findMany({
        where: {
          demoDate: { gte: start, lte: end },
        },
        select: {
          prospectName: true,
          prospectEmail: true,
          prospectPhone: true,
        },
        take: 500,
      }).catch(() => []);
      const out: BookedProspect[] = [];
      const seen = new Set<string>();
      for (const row of [...bookings, ...items]) {
        const prospect: BookedProspect = {
          name: row.prospectName,
          email: row.prospectEmail,
          phone: row.prospectPhone,
          title: row.prospectName,
        };
        // Drop SDR interviews, training, hiring, onboarding, and contractor
        // meetings the same way the sidebar drops "Grassfed SDR Training".
        if (isNonDemoBookedProspect(prospect)) continue;
        const key = `${(row.prospectEmail || "").toLowerCase()}|${normalizePhone10(row.prospectPhone) || ""}|${row.prospectName.toLowerCase()}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(prospect);
      }
      return out;
    },
  };
}

export async function enrichEmailFromMissive(email: IncomingEmail): Promise<IncomingEmail> {
  if (!email.messageId) return email;
  try {
    const msg = await getMissiveMessage(email.messageId);
    if (!msg) return email;
    const headers = { ...email.headers };
    if (msg.headers) {
      for (const [k, v] of Object.entries(msg.headers)) headers[k] = v;
    }
    const body = msg.body ? htmlToPlainText(msg.body) : email.body;
    const references = [
      ...(email.references || []),
      ...(Array.isArray(msg.references) ? msg.references : []),
    ];
    return {
      ...email,
      body: body || email.body,
      preview: email.preview || msg.preview || "",
      headers,
      messageType: email.messageType || msg.type || null,
      accountId: email.accountId || msg.account || null,
      externalId: email.externalId || msg.external_id || null,
      references: references.length ? [...new Set(references)] : email.references,
    };
  } catch {
    return email;
  }
}

export async function classifyUnknownEmail(
  email: IncomingEmail,
  env: NodeJS.ProcessEnv = process.env
): Promise<boolean | null> {
  const key = emailFilterAiKey(env);
  if (!key) return null;
  const prompt = buildAiTriagePrompt(email);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), AI_TRIAGE_TIMEOUT_MS);
  try {
    if (env.ANTHROPIC_API_KEY && key === env.ANTHROPIC_API_KEY) {
      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": key,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: "claude-3-5-haiku-latest",
          max_tokens: 40,
          messages: [{ role: "user", content: prompt }],
        }),
        signal: controller.signal,
      });
      if (!res.ok) return null;
      const data = (await res.json()) as { content?: Array<{ text?: string }> };
      return parseAiTriageResponse(data.content?.[0]?.text || "");
    }
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${key}`,
      },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        max_tokens: 40,
        temperature: 0,
        messages: [{ role: "user", content: prompt }],
      }),
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    return parseAiTriageResponse(data.choices?.[0]?.message?.content || "");
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export type { ClientRecord };
