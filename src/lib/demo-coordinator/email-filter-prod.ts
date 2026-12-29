// Production lookups + optional AI triage for the Missive email filter.
// Existing-client checks read Deal / Payment / MrrEvent — the Sales DB has no
// separate Intercom/onboarding tables, so client-ops language is a second net.

import { prisma } from "@/lib/db";
import { htmlToPlainText } from "./text";
import { hasPromoAddress } from "./promo-filter";
import { normalizeEmailLower, normalizePhone10 } from "./keys";
import {
  AI_TRIAGE_TIMEOUT_MS,
  buildAiTriagePrompt,
  EMAIL_FILTER_ANTHROPIC_MODEL,
  emailFilterAiKey,
  emailFilterUsesAnthropic,
  isNonDemoBookedProspect,
  parseAiTriageResponse,
  personNameLookupForms,
  type BookedProspect,
  type ClientRecord,
  type EmailFilterLookups,
  type IncomingEmail,
} from "./email-filter";
import {
  getConversationMessages,
  getMissiveMessage,
  type MissiveAddressField,
  type MissiveMessageDetail,
} from "@/lib/missive";

const CLIENT_DEAL_STATUSES = ["closed_won", "held"];
const CLIENT_PAYMENT_STATUSES = ["succeeded", "partially_refunded"];

export function prodEmailFilterLookups(): EmailFilterLookups {
  return {
    async findClientByEmail(email) {
      const normalized = normalizeEmailLower(email);
      if (!normalized) return null;
      const [deal, payment] = await Promise.all([
        prisma.deal.findFirst({
          where: {
            prospectEmail: { equals: normalized, mode: "insensitive" },
            status: { in: CLIENT_DEAL_STATUSES },
          },
          select: { prospectName: true, prospectEmail: true, status: true },
        }),
        prisma.payment.findFirst({
          where: {
            customerEmail: { equals: normalized, mode: "insensitive" },
            status: { in: CLIENT_PAYMENT_STATUSES },
          },
          select: { customerEmail: true, customerName: true },
        }),
      ]);
      if (deal) {
        return {
          email: deal.prospectEmail,
          name: deal.prospectName,
          reason: `existing_client_deal_${deal.status}`,
        };
      }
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
      const forms = personNameLookupForms(name);
      if (forms.length === 0) return null;
      const nameWhere = forms.map((form) => ({
        equals: form,
        mode: "insensitive" as const,
      }));
      const [deal, mrr] = await Promise.all([
        prisma.deal.findFirst({
          where: {
            OR: nameWhere.map((prospectName) => ({ prospectName })),
            status: { in: CLIENT_DEAL_STATUSES },
          },
          select: { prospectName: true, prospectEmail: true, status: true },
        }),
        prisma.mrrEvent.findFirst({
          where: { OR: nameWhere.map((clientName) => ({ clientName })) },
          select: { clientName: true },
        }),
      ]);
      if (deal) {
        return {
          email: deal.prospectEmail,
          name: deal.prospectName,
          reason: `existing_client_deal_${deal.status}`,
        };
      }
      if (mrr) {
        return { email: null, name: mrr.clientName, reason: "existing_client_mrr" };
      }
      return null;
    },
    async isPromoThread(conversationId) {
      const messages = await getConversationMessages(conversationId);
      return messages.some((m) => hasPromoAddress(m.recipients || []));
    },

    async findBookedProspects(now) {
      const start = new Date(now.getTime() - 14 * 24 * 60 * 60 * 1000);
      const end = new Date(now.getTime() + 45 * 24 * 60 * 60 * 1000);
      const recentCancel = new Date(now.getTime() - 48 * 60 * 60 * 1000);
      const [bookings, items] = await Promise.all([
        prisma.booking.findMany({
          where: {
            demoDate: { gte: start, lte: end },
            OR: [{ supersededAt: null }, { supersededAt: { gte: recentCancel } }],
          },
          select: { prospectName: true, prospectEmail: true, prospectPhone: true },
          orderBy: [{ demoDate: "asc" }, { id: "asc" }],
          take: 500,
        }),
        prisma.demoCoordinatorItem
          .findMany({
            where: {
              demoDate: { gte: start, lte: end },
            },
            select: {
              prospectName: true,
              prospectEmail: true,
              prospectPhone: true,
            },
            orderBy: [{ demoDate: "asc" }, { id: "asc" }],
            take: 500,
          })
          .catch((err: unknown) => {
            console.error(
              "missive email filter coordinator items lookup failed:",
              err instanceof Error ? err.message : "error"
            );
            return [];
          }),
      ]);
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

export interface EnrichEmailDeps {
  getMessage(messageId: string): Promise<MissiveMessageDetail | null>;
  listConversationMessages(
    conversationId: string
  ): Promise<Array<{ id?: string; type?: string | null }>>;
}

function emailsFromFields(fields?: MissiveAddressField[] | null): string[] {
  return (fields || [])
    .map((f) => normalizeEmailLower(f.address))
    .filter((v): v is string => !!v);
}

function mergeFetchedMessage(
  email: IncomingEmail,
  msg: MissiveMessageDetail,
  preferFetched: boolean
): IncomingEmail {
  const headers = { ...email.headers };
  if (msg.headers) {
    for (const [k, v] of Object.entries(msg.headers)) headers[k] = v;
  }
  const fetchedBody = msg.body ? htmlToPlainText(msg.body) : "";
  const references = [
    ...(email.references || []),
    ...(Array.isArray(msg.references) ? msg.references : []),
  ];
  const fetchedFrom = normalizeEmailLower(msg.from_field?.address);
  const fetchedFromName = msg.from_field?.name?.trim() || null;
  const fetchedTo = emailsFromFields(msg.to_fields);
  const fetchedCc = emailsFromFields(msg.cc_fields);
  const fetchedSubject = typeof msg.subject === "string" ? msg.subject : "";
  const fetchedPreview = msg.preview || "";
  return {
    ...email,
    messageId: email.messageId || (typeof msg.id === "string" ? msg.id : null),
    // Webhook from_field wins. Fetch fills a missing sender (authors are never
    // copied onto fromEmail, so a closer address cannot poison the prospect).
    fromEmail: email.fromEmail || fetchedFrom,
    fromName: email.fromName || fetchedFromName,
    toEmails: preferFetched
      ? fetchedTo.length
        ? fetchedTo
        : email.toEmails
      : email.toEmails.length
        ? email.toEmails
        : fetchedTo,
    ccEmails: preferFetched
      ? fetchedCc.length
        ? fetchedCc
        : email.ccEmails
      : email.ccEmails.length
        ? email.ccEmails
        : fetchedCc,
    subject: preferFetched
      ? fetchedSubject || email.subject
      : email.subject || fetchedSubject,
    body: fetchedBody || email.body,
    preview: preferFetched
      ? fetchedPreview || email.preview
      : email.preview || fetchedPreview,
    headers,
    messageType: email.messageType || msg.type || null,
    accountId: email.accountId || msg.account || null,
    externalId: email.externalId || msg.external_id || null,
    references: references.length ? [...new Set(references)] : email.references,
  };
}

const defaultEnrichDeps: EnrichEmailDeps = {
  getMessage: (messageId) => getMissiveMessage(messageId),
  listConversationMessages: (conversationId) => getConversationMessages(conversationId),
};

export async function enrichEmailFromMissive(
  email: IncomingEmail,
  deps: EnrichEmailDeps = defaultEnrichDeps
): Promise<IncomingEmail> {
  try {
    const preferFetched = !email.messageId;
    let messageId = email.messageId;
    if (!messageId && email.conversationId) {
      const messages = await deps.listConversationMessages(email.conversationId);
      const latestEmail = messages.find(
        (m) => typeof m.id === "string" && m.id && (m.type || "").toLowerCase() === "email"
      );
      const latestAny = messages.find((m) => typeof m.id === "string" && m.id);
      messageId = latestEmail?.id || latestAny?.id || null;
    }
    if (!messageId) return email;
    const msg = await deps.getMessage(messageId);
    if (!msg) {
      console.error("missive email filter enrich missed message", {
        hasConversationId: !!email.conversationId,
        hasMessageId: true,
      });
      return { ...email, messageId };
    }
    return mergeFetchedMessage({ ...email, messageId }, msg, preferFetched);
  } catch (err) {
    console.error(
      "missive email filter enrich failed:",
      err instanceof Error ? err.message : "error"
    );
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
    if (emailFilterUsesAnthropic(key, env)) {
      const res = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": key,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: EMAIL_FILTER_ANTHROPIC_MODEL,
          max_tokens: 40,
          messages: [{ role: "user", content: prompt }],
        }),
        signal: controller.signal,
      });
      if (!res.ok) {
        await logAiTriageFailure("anthropic", res);
        return null;
      }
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
    if (!res.ok) {
      await logAiTriageFailure("openai", res);
      return null;
    }
    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
    };
    return parseAiTriageResponse(data.choices?.[0]?.message?.content || "");
  } catch (err) {
    const name = err instanceof Error ? err.name : "error";
    console.error("missive email filter ai triage failed:", {
      timeout: name === "AbortError" || name === "TimeoutError",
      errorType: name,
    });
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function logAiTriageFailure(provider: "anthropic" | "openai", res: Response): Promise<void> {
  const body = await res.text().catch(() => "");
  let errorType: string | null = null;
  try {
    const parsed = JSON.parse(body) as {
      error?: { type?: string; code?: string };
      type?: string;
    };
    errorType = parsed.error?.type || parsed.error?.code || parsed.type || null;
  } catch {
    errorType = null;
  }
  console.error("missive email filter ai triage failed:", {
    provider,
    status: res.status,
    errorType,
  });
}

export type { ClientRecord };
