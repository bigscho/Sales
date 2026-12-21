"use client";

// Demo Coordinator — 320px Missive sidebar client. Single-column, zero
// horizontal scroll, 12–13px type, ≥32px tap targets. Three tabs (Confirms ·
// Today · Reschedules) + a pinned Current Thread Match card driven by
// Missive.on("change:conversations"). All API calls carry the sidebar JWT
// obtained from the #auth= fragment (stripped immediately via replaceState).

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  DemosPayload,
  ReschedulePayload,
  SidebarDemoCard,
} from "@/lib/demo-coordinator/sidebar-data";
import type { CallOutcome } from "@/lib/demo-coordinator/call-log";

/* eslint-disable @typescript-eslint/no-explicit-any */
declare global {
  interface Window {
    Missive?: any;
  }
}

// ─── Auth ────────────────────────────────────────────────────────────────────

type AuthState =
  | { phase: "loading" }
  | { phase: "ready"; jwt: string | null } // null = cookie session fallback
  | { phase: "expired" }
  | { phase: "denied" };

function useSidebarAuth(): [AuthState, () => void] {
  const [state, setState] = useState<AuthState>({ phase: "loading" });

  const boot = useCallback(async () => {
    setState({ phase: "loading" });
    // 1. Fragment token (#auth=... — compat fallback ?auth=). Strip instantly.
    let fragToken: string | null = null;
    try {
      const hash = window.location.hash;
      if (hash.startsWith("#auth=")) fragToken = decodeURIComponent(hash.slice("#auth=".length));
      if (!fragToken) {
        const qs = new URLSearchParams(window.location.search);
        fragToken = qs.get("auth");
      }
      if (fragToken) window.history.replaceState(null, "", "/missive-sidebar");
    } catch {
      fragToken = null;
    }
    // 2. Cached JWT from this browser session.
    const cached = sessionStorage.getItem("missive_sidebar_jwt");
    if (!fragToken && cached) {
      setState({ phase: "ready", jwt: cached });
      return;
    }
    if (fragToken) {
      try {
        const res = await fetch("/api/missive-sidebar/session", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ auth: fragToken }),
        });
        if (res.ok) {
          const data = (await res.json()) as { jwt: string };
          sessionStorage.setItem("missive_sidebar_jwt", data.jwt);
          setState({ phase: "ready", jwt: data.jwt });
          return;
        }
      } catch {
        // fall through to cookie attempt
      }
    }
    // 3. Dashboard cookie session (direct open outside Missive).
    try {
      const res = await fetch("/api/missive-sidebar/demos?day=today");
      if (res.status !== 401) {
        setState({ phase: "ready", jwt: null });
        return;
      }
    } catch {
      // ignore
    }
    setState({ phase: "denied" });
  }, []);

  useEffect(() => {
    void boot();
  }, [boot]);

  return [state, boot];
}

// ─── API ─────────────────────────────────────────────────────────────────────

class ApiError extends Error {
  constructor(
    public status: number,
    public code: string
  ) {
    super(code);
  }
}

function makeApi(jwt: string | null, onExpired: () => void) {
  return async function api<T>(path: string, init?: RequestInit): Promise<T> {
    const res = await fetch(path, {
      ...init,
      headers: {
        ...(init?.headers || {}),
        ...(jwt ? { Authorization: `Bearer ${jwt}` } : {}),
        ...(init?.body ? { "Content-Type": "application/json" } : {}),
      },
    });
    if (res.status === 401) {
      onExpired();
      throw new ApiError(401, "unauthorized");
    }
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      throw new ApiError(res.status, (data.error as string) || `http_${res.status}`);
    }
    return data as T;
  };
}

type Api = ReturnType<typeof makeApi>;

// ─── Missive JS bridge (every call guarded; page also works outside Missive) ──

function missive(): any | null {
  return typeof window !== "undefined" && window.Missive ? window.Missive : null;
}

function missiveCopy(text: string) {
  const M = missive();
  if (M?.writeToClipboard) M.writeToClipboard(text);
  else void navigator.clipboard?.writeText(text);
}

function missiveOpenUrl(url: string) {
  const M = missive();
  if (M?.openURL) M.openURL(url);
  else window.open(url, "_blank", "noopener");
}

function missiveNavigate(conversationId: string) {
  const M = missive();
  if (M?.navigate) M.navigate({ conversationId });
  else if (M?.openConversation) M.openConversation(conversationId);
}

// ─── Formatting ──────────────────────────────────────────────────────────────

const ET = "America/New_York";

function fmtTime(iso: string, tz: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(iso));
}

function tzShort(iso: string, tz: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    timeZoneName: "short",
  }).formatToParts(new Date(iso));
  return parts.find((p) => p.type === "timeZoneName")?.value || "";
}

/** "1:30 PM ET" + muted "· 10:30 AM PT" when the prospect is non-Eastern. */
function demoTimeLabel(card: Pick<SidebarDemoCard, "demoDate" | "prospectTimezone">): {
  et: string;
  local: string | null;
} {
  if (!card.demoDate) return { et: "—", local: null };
  const et = `${fmtTime(card.demoDate, ET)} ET`;
  const tz = card.prospectTimezone;
  if (!tz || tz === ET) return { et, local: null };
  try {
    const localTime = fmtTime(card.demoDate, tz);
    if (localTime === fmtTime(card.demoDate, ET)) return { et, local: null };
    return { et, local: `${localTime} ${tzShort(card.demoDate, tz)}` };
  } catch {
    return { et, local: null };
  }
}

function fmtPhone(phone: string | null): string | null {
  const d = String(phone ?? "").replace(/\D/g, "");
  if (d.length < 10) return null;
  const t = d.slice(-10);
  return `(${t.slice(0, 3)}) ${t.slice(3, 6)}-${t.slice(6)}`;
}

function telHref(phone: string | null): string | null {
  const d = String(phone ?? "").replace(/\D/g, "");
  return d.length >= 10 ? `tel:+1${d.slice(-10)}` : null;
}

function dayHeading(ymd: string): string {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  }).format(new Date(Date.UTC(y, m - 1, d)));
}

function shiftYmdLocal(ymd: string, days: number): string {
  const [y, m, d] = ymd.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + days));
  return `${t.getUTCFullYear()}-${String(t.getUTCMonth() + 1).padStart(2, "0")}-${String(t.getUTCDate()).padStart(2, "0")}`;
}

function etNowParts(now: Date): { ymd: string; minutes: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: ET,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "00";
  return {
    ymd: `${get("year")}-${get("month")}-${get("day")}`,
    minutes: (parseInt(get("hour"), 10) % 24) * 60 + parseInt(get("minute"), 10),
  };
}

const OUTCOME_LABELS: Record<CallOutcome, string> = {
  confirmed: "✅ Confirmed",
  vm: "📵 VM",
  no_answer: "🚫 No answer",
  call_back: "🔁 Call back",
  reschedule: "📅 Reschedule",
  cancelled: "❌ Canceled",
  wrong_number: "⚠ Wrong #",
};

const OUTCOME_SHORT: Record<CallOutcome, string> = {
  confirmed: "✅",
  vm: "VM",
  no_answer: "NA",
  call_back: "CB",
  reschedule: "RS",
  cancelled: "X",
  wrong_number: "W#",
};

const ALL_OUTCOMES: CallOutcome[] = [
  "confirmed",
  "vm",
  "no_answer",
  "call_back",
  "reschedule",
  "cancelled",
  "wrong_number",
];

// ─── Shared bits ─────────────────────────────────────────────────────────────

const S = {
  page: {
    fontSize: 13,
    lineHeight: 1.35,
    maxWidth: "100%",
    overflowX: "hidden" as const,
    padding: "8px 8px 24px",
    color: "var(--missive-text-color-a)",
    background: "var(--missive-background-color)",
    minHeight: "100%",
  },
  card: {
    border: "1px solid var(--missive-light-border-color)",
    borderRadius: 8,
    padding: 8,
    marginBottom: 8,
    background: "var(--missive-conversation-list-background-color)",
  },
  muted: { color: "var(--missive-text-color-c)", fontSize: 12 },
  btn: {
    minHeight: 32,
    padding: "4px 10px",
    borderRadius: 6,
    border: "1px solid var(--missive-light-border-color)",
    background: "var(--missive-light-active-color)",
    cursor: "pointer",
    fontSize: 12,
    color: "var(--missive-text-color-a)",
  },
  amber: { color: "var(--missive-orange-color)" },
  red: { color: "var(--missive-red-color)" },
  green: { color: "var(--missive-green-color)" },
  input: {
    width: "100%",
    minHeight: 32,
    fontSize: 12,
    padding: "4px 8px",
    borderRadius: 6,
    border: "1px solid var(--missive-light-border-color)",
    background: "var(--missive-light-active-color)",
    color: "var(--missive-text-color-a)",
  },
};

function Badge({
  children,
  tone,
}: {
  children: React.ReactNode;
  tone?: "amber" | "red" | "green" | "muted";
}) {
  const colors: Record<string, { bg: string; fg: string }> = {
    amber: { bg: "var(--missive-light-orange-color)", fg: "var(--missive-orange-color)" },
    red: {
      bg: "color-mix(in srgb, var(--missive-red-color) 18%, transparent)",
      fg: "var(--missive-red-color)",
    },
    green: {
      bg: "color-mix(in srgb, var(--missive-green-color) 18%, transparent)",
      fg: "var(--missive-green-color)",
    },
    muted: { bg: "var(--missive-token-background-color)", fg: "var(--missive-text-color-b)" },
  };
  const c = colors[tone || "muted"];
  return (
    <span
      style={{
        background: c.bg,
        color: c.fg,
        borderRadius: 4,
        padding: "1px 6px",
        fontSize: 11,
        whiteSpace: "nowrap",
      }}
    >
      {children}
    </span>
  );
}

// ─── Call pills ──────────────────────────────────────────────────────────────

function CallPills({
  card,
  onAction,
}: {
  card: SidebarDemoCard;
  onAction: (
    itemId: string,
    body: Record<string, unknown>
  ) => Promise<void>;
}) {
  const [picker, setPicker] = useState<"new" | number | null>(null);
  const [busy, setBusy] = useState(false);

  if (!card.itemId) return null;
  const itemId = card.itemId;

  const act = async (body: Record<string, unknown>) => {
    setBusy(true);
    try {
      await onAction(itemId, body);
      setPicker(null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ marginTop: 6 }}>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
        {card.callLog.map((e) => (
          <button
            key={e.n}
            style={{ ...S.btn, minHeight: 32 }}
            disabled={busy}
            onClick={() => setPicker(picker === e.n ? null : e.n)}
            title={`Call ${e.n}: ${OUTCOME_LABELS[e.outcome]}`}
          >
            {e.n} · {fmtTime(e.at, ET).replace(" ", "").toLowerCase()}{" "}
            {OUTCOME_SHORT[e.outcome]}
          </button>
        ))}
        {card.callAttempts < 3 && (
          <button
            style={{ ...S.btn, fontWeight: 600 }}
            disabled={busy}
            onClick={() => setPicker(picker === "new" ? null : "new")}
          >
            + Call {card.callAttempts + 1}
          </button>
        )}
      </div>
      {picker !== null && (
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            gap: 4,
            marginTop: 4,
            padding: 6,
            borderRadius: 6,
            background: "var(--missive-token-background-color)",
          }}
        >
          {ALL_OUTCOMES.map((o) => (
            <button
              key={o}
              style={S.btn}
              disabled={busy}
              onClick={() =>
                picker === "new"
                  ? act({ action: "logCall", outcome: o })
                  : act({ action: "editCall", n: picker, outcome: o })
              }
            >
              {OUTCOME_LABELS[o]}
            </button>
          ))}
          {typeof picker === "number" && (
            <button
              style={{ ...S.btn, ...S.red }}
              disabled={busy}
              onClick={() => act({ action: "removeCall", n: picker })}
            >
              Remove
            </button>
          )}
          <button style={{ ...S.btn, opacity: 0.6 }} onClick={() => setPicker(null)}>
            Close
          </button>
        </div>
      )}
    </div>
  );
}

// ─── Notes (autosave 800ms + blur) ───────────────────────────────────────────

function Notes({
  card,
  onAction,
}: {
  card: SidebarDemoCard;
  onAction: (itemId: string, body: Record<string, unknown>) => Promise<void>;
}) {
  const [value, setValue] = useState(card.notes ?? "");
  const [saved, setSaved] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latest = useRef(value);
  latest.current = value;

  const save = useCallback(async () => {
    if (!card.itemId) return;
    if ((card.notes ?? "") === latest.current) return;
    await onAction(card.itemId, { notes: latest.current });
    setSaved(true);
    setTimeout(() => setSaved(false), 1500);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [card.itemId, card.notes]);

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  if (!card.itemId) return null;
  return (
    <div style={{ marginTop: 6, position: "relative" }}>
      <textarea
        value={value}
        placeholder="Notes…"
        rows={value ? 2 : 1}
        style={{
          width: "100%",
          fontSize: 12,
          padding: "4px 6px",
          borderRadius: 6,
          border: "1px solid var(--missive-light-border-color)",
          background: "var(--missive-light-active-color)",
          color: "var(--missive-text-color-a)",
          resize: "vertical",
        }}
        onChange={(e) => {
          setValue(e.target.value);
          if (timer.current) clearTimeout(timer.current);
          timer.current = setTimeout(() => void save(), 800);
        }}
        onBlur={() => void save()}
      />
      {saved && (
        <span style={{ ...S.green, position: "absolute", right: 6, top: 4, fontSize: 11 }}>
          Saved ✓
        </span>
      )}
    </div>
  );
}

// ─── Demo card (Confirms + Today) ────────────────────────────────────────────

function DemoCard({
  card,
  mode,
  now,
  onAction,
  onNoShow,
  onFindChat,
}: {
  card: SidebarDemoCard;
  mode: "confirms" | "today";
  now: Date;
  onAction: (itemId: string, body: Record<string, unknown>) => Promise<void>;
  onNoShow?: (card: SidebarDemoCard) => Promise<void>;
  onFindChat: (groupId: string) => Promise<string | null>;
}) {
  const [expanded, setExpanded] = useState(false);
  const [chatBusy, setChatBusy] = useState(false);
  const time = demoTimeLabel(card);
  const phoneDisplay = fmtPhone(card.prospectPhone);
  const tel = telHref(card.prospectPhone);

  const urgency = useMemo(() => {
    if (mode !== "today" || !card.demoDate) return null;
    const diffMin = Math.round((new Date(card.demoDate).getTime() - now.getTime()) / 60000);
    if (diffMin > 60) {
      const h = Math.floor(diffMin / 60);
      return { label: `in ${h}h ${diffMin % 60}m`, tone: "muted" as const };
    }
    if (diffMin > 15) return { label: `in ${diffMin} min`, tone: "amber" as const };
    if (diffMin > 0) return { label: `in ${diffMin} min`, tone: "red" as const };
    if (diffMin > -2) return { label: "now", tone: "red" as const };
    if (diffMin > -45) return { label: `started ${-diffMin}m ago`, tone: "amber" as const };
    return { label: "past", tone: "muted" as const };
  }, [mode, card.demoDate, now]);

  const openChat = async () => {
    if (card.conversationId) {
      missiveNavigate(card.conversationId);
      return;
    }
    if (!card.groupId) return;
    setChatBusy(true);
    try {
      const conv = await onFindChat(card.groupId);
      if (conv) missiveNavigate(conv);
    } finally {
      setChatBusy(false);
    }
  };

  const email = () => {
    const M = missive();
    if (!card.prospectEmail) return;
    if (M?.compose) {
      M.compose({
        to_fields: [{ address: card.prospectEmail, name: card.prospectName }],
        subject: "Our call",
      });
    } else {
      missiveOpenUrl(`mailto:${card.prospectEmail}`);
    }
  };

  const confirmed = card.confirmStatus === "confirmed";

  return (
    <div
      style={{
        ...S.card,
        ...(confirmed ? { opacity: 0.75 } : {}),
        ...(card.callAttempts >= 3 && !confirmed ? { opacity: 0.6 } : {}),
      }}
    >
      {/* Row 1: name + time + urgency/unread */}
      <div style={{ display: "flex", justifyContent: "space-between", gap: 6 }}>
        <div style={{ fontWeight: 600, minWidth: 0, overflowWrap: "anywhere" }}>
          {card.unread && (
            <span
              title="New inbound text"
              style={{
                display: "inline-block",
                width: 8,
                height: 8,
                borderRadius: 4,
                background: "var(--missive-blue-color)",
                marginRight: 5,
              }}
            />
          )}
          {card.prospectName}
        </div>
        <div style={{ textAlign: "right", whiteSpace: "nowrap" }}>
          <div>{time.et}</div>
          {time.local && <div style={S.muted}>· {time.local}</div>}
        </div>
      </div>

      {/* Row 2: closer chip + badges */}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 4, marginTop: 4, alignItems: "center" }}>
        <Badge tone="muted">
          {card.closerName || (card.calendarLabel ? "Unassigned · Shared" : "Unassigned")}
        </Badge>
        {urgency && <Badge tone={urgency.tone}>{urgency.label}</Badge>}
        {confirmed && <Badge tone="green">Confirmed</Badge>}
        {card.confirmStatus === "reschedule_requested" && <Badge tone="amber">Resched req.</Badge>}
        {card.confirmStatus === "cancelled" && <Badge tone="red">Canceled</Badge>}
        {card.inviteStatus === "declined" && <Badge tone="red">Declined invite</Badge>}
        {card.inviteStatus === "accepted" && <Badge tone="green">✓ invite</Badge>}
        {card.optedOut && <Badge tone="amber">SMS opted out · call only</Badge>}
        {(card.dbMismatch || card.statusMismatch) && (
          <Badge tone="amber">Records disagree · check calendar</Badge>
        )}
        {card.possibleDuplicate && <Badge tone="amber">Possible duplicate</Badge>}
        {card.isNew && <Badge tone="green">New</Badge>}
        {card.movedFrom && (
          <Badge tone="amber">Moved: was {fmtTime(card.movedFrom, ET)}</Badge>
        )}
      </div>

      {/* Row 3: listing address (prominent) */}
      <div style={{ marginTop: 5 }}>
        {card.addressKind === "listing" && card.listingAddress ? (
          <div style={{ display: "flex", gap: 4, alignItems: "baseline", minWidth: 0 }}>
            <div
              style={{
                fontWeight: 600,
                whiteSpace: expanded ? "normal" : "nowrap",
                overflow: "hidden",
                textOverflow: "ellipsis",
                cursor: "pointer",
                overflowWrap: "anywhere",
              }}
              onClick={() => setExpanded(!expanded)}
              title={card.listingAddress}
            >
              {card.listingAddress}
            </div>
            <button
              style={{ ...S.btn, minHeight: 26, padding: "0 6px" }}
              onClick={() => missiveCopy(card.listingAddress!)}
              title="Copy address"
            >
              ⧉
            </button>
          </div>
        ) : card.addressKind === "area_only" ? (
          <span style={S.muted}>Area only: {card.listingAddress || "—"}</span>
        ) : (
          <span style={S.muted}>No listing address submitted</span>
        )}
      </div>

      {/* Row 4: phone + actions */}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 4, marginTop: 6, alignItems: "center" }}>
        {phoneDisplay && tel ? (
          <>
            <a href={tel} style={{ ...S.btn, textDecoration: "none", display: "inline-flex", alignItems: "center" }}>
              📞 {phoneDisplay}
            </a>
            <button
              style={{ ...S.btn, minHeight: 32, padding: "4px 8px" }}
              onClick={() => missiveCopy(`+1${String(card.prospectPhone).replace(/\D/g, "").slice(-10)}`)}
              title="Copy phone"
            >
              ⧉
            </button>
          </>
        ) : (
          <span style={S.muted}>No phone on file</span>
        )}
        <button
          style={{ ...S.btn, ...(card.conversationId || card.groupId ? {} : { opacity: 0.45, cursor: "default" }) }}
          disabled={chatBusy || (!card.conversationId && !card.groupId)}
          onClick={() => void openChat()}
        >
          💬 {card.conversationId ? "Group" : card.groupId ? (chatBusy ? "Finding…" : "Find chat") : "No group"}
        </button>
        <button
          style={{ ...S.btn, ...(card.prospectEmail ? {} : { opacity: 0.45, cursor: "default" }) }}
          disabled={!card.prospectEmail}
          onClick={email}
        >
          ✉ Email{card.closerName ? ` as ${card.closerName}` : ""}
        </button>
        {card.htmlLink && (
          <button style={S.btn} onClick={() => missiveOpenUrl(card.htmlLink!)}>
            📆 Cal
          </button>
        )}
        {mode === "today" && onNoShow && !confirmed && (
          <button style={{ ...S.btn, ...S.amber }} onClick={() => void onNoShow(card)}>
            No-Show → Reschedule
          </button>
        )}
      </div>

      {/* Row 5: call pills + set status */}
      <CallPills card={card} onAction={onAction} />
      {card.itemId && !confirmed && (
        <div style={{ marginTop: 4 }}>
          <button
            style={{ ...S.btn, ...S.green, minHeight: 28 }}
            onClick={() => void onAction(card.itemId!, { confirmStatus: "confirmed" })}
            title="Set status without logging a call (confirmed by text/email)"
          >
            Set ✅ Confirmed (no call)
          </button>
        </div>
      )}

      <Notes card={card} onAction={onAction} />
    </div>
  );
}

// ─── Confirms tab ────────────────────────────────────────────────────────────

const PASSES = [
  { n: 1, label: "Pass 1 (8:30–11:30)", from: 8 * 60 + 30, to: 11 * 60 + 30 },
  { n: 2, label: "Pass 2 (11:30–3)", from: 11 * 60 + 30, to: 15 * 60 },
  { n: 3, label: "Pass 3 (3–6)", from: 15 * 60, to: 18 * 60 },
];

function PassHeader({ data, now }: { data: DemosPayload; now: Date }) {
  const { minutes } = etNowParts(now);
  const { stats } = data;
  const pct = stats.total ? Math.round((stats.confirmed / stats.total) * 100) : 0;
  return (
    <div
      style={{
        position: "sticky",
        top: 0,
        zIndex: 5,
        background: "var(--missive-background-color)",
        paddingBottom: 6,
        marginBottom: 4,
        borderBottom: "1px solid var(--missive-light-border-color)",
      }}
    >
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", fontSize: 11 }}>
        {PASSES.map((p) => {
          const active = minutes >= p.from && minutes < p.to;
          return (
            <span
              key={p.n}
              style={{
                padding: "1px 6px",
                borderRadius: 4,
                ...(active
                  ? { background: "var(--missive-light-blue-color)", fontWeight: 600 }
                  : { opacity: 0.6 }),
              }}
            >
              {p.label}
            </span>
          );
        })}
      </div>
      <div style={{ marginTop: 4, fontSize: 12 }}>
        <b>
          {stats.confirmed}/{stats.total} confirmed
        </b>{" "}
        · {stats.needCall2} need call #2 · {stats.needCall3} need call #3
      </div>
      <div
        style={{
          height: 5,
          borderRadius: 3,
          background: "var(--missive-token-background-color)",
          marginTop: 4,
          overflow: "hidden",
        }}
      >
        <div style={{ width: `${pct}%`, height: "100%", background: "var(--missive-green-color)" }} />
      </div>
      {minutes >= 17 * 60 && (
        <div style={{ ...S.muted, marginTop: 4 }}>
          Left for tomorrow morning: {stats.total - stats.confirmed} unconfirmed ·{" "}
          {stats.needCall1} never reached
        </div>
      )}
    </div>
  );
}

type CloserFilter = "All" | "Colin" | "Matthew" | "Shared";
type StatusFilter = "needs_call" | "confirmed" | "all";

function matchesFilters(
  card: SidebarDemoCard,
  closer: CloserFilter,
  status: StatusFilter,
  search: string
): boolean {
  if (closer === "Colin" || closer === "Matthew") {
    if (card.closerName !== closer) return false;
  } else if (closer === "Shared") {
    if (card.closerName) return false;
  }
  const confirmed = card.confirmStatus === "confirmed";
  const terminal = card.confirmStatus === "cancelled" || card.demoStatus === "cancelled";
  if (status === "needs_call" && (confirmed || terminal)) return false;
  if (status === "confirmed" && !confirmed) return false;
  if (search) {
    const q = search.toLowerCase();
    const digits = search.replace(/\D/g, "");
    const hay = [
      card.prospectName,
      card.prospectEmail || "",
      card.listingAddress || "",
    ]
      .join(" ")
      .toLowerCase();
    const phoneDigits = String(card.prospectPhone || "").replace(/\D/g, "");
    if (!hay.includes(q) && !(digits.length >= 3 && phoneDigits.includes(digits))) return false;
  }
  return true;
}

function sortNeedsCall(a: SidebarDemoCard, b: SidebarDemoCard): number {
  if (a.callAttempts !== b.callAttempts) return a.callAttempts - b.callAttempts;
  const at = a.demoDate ? new Date(a.demoDate).getTime() : 0;
  const bt = b.demoDate ? new Date(b.demoDate).getTime() : 0;
  if (at !== bt) return at - bt;
  const ac = a.closerName || "zz";
  const bc = b.closerName || "zz";
  if (ac !== bc) return ac.localeCompare(bc);
  return a.prospectName.localeCompare(b.prospectName);
}

function Section({
  title,
  count,
  collapsed: initialCollapsed,
  children,
}: {
  title: string;
  count: number;
  collapsed?: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(!initialCollapsed);
  if (count === 0) return null;
  return (
    <div style={{ marginTop: 8 }}>
      <button
        style={{
          ...S.btn,
          width: "100%",
          textAlign: "left",
          border: "none",
          fontWeight: 600,
          padding: "4px 2px",
        }}
        onClick={() => setOpen(!open)}
      >
        {open ? "▾" : "▸"} {title} ({count})
      </button>
      {open && children}
    </div>
  );
}

// ─── Reschedules tab ─────────────────────────────────────────────────────────

function RescheduleCard({
  item,
  now,
  onAction,
  onFindChat,
}: {
  item: ReschedulePayload["open"][number];
  now: Date;
  onAction: (itemId: string, body: Record<string, unknown>) => Promise<void>;
  onFindChat: (groupId: string) => Promise<string | null>;
}) {
  const sourceLabels: Record<string, string> = {
    text: "Text",
    email: "Email",
    calendly: "Calendly",
    no_show: "No-show",
    manual: "Manual",
  };
  const surfaced = item.surfacedAt ? new Date(item.surfacedAt) : null;
  const ageMin = surfaced ? Math.round((now.getTime() - surfaced.getTime()) / 60000) : 0;
  const stale = ageMin > 180 && item.callAttempts === 0;
  const time = demoTimeLabel(item);
  return (
    <div style={S.card}>
      <div style={{ display: "flex", justifyContent: "space-between", gap: 6 }}>
        <div style={{ fontWeight: 600, overflowWrap: "anywhere" }}>{item.prospectName}</div>
        {surfaced && (
          <span style={{ ...S.muted, whiteSpace: "nowrap" }}>
            surfaced {fmtTime(item.surfacedAt!, ET)}
          </span>
        )}
      </div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 4, marginTop: 4 }}>
        {item.sources.map((s) => (
          <Badge key={s} tone="muted">
            {sourceLabels[s] || s}
          </Badge>
        ))}
        {item.rescheduleReason && <Badge tone="muted">{item.rescheduleReason}</Badge>}
        {stale && <Badge tone="amber">waiting {Math.floor(ageMin / 60)}h · 0 calls</Badge>}
        {item.demoDate && (
          <Badge tone="muted">
            was {time.et}
            {item.closerName ? ` · ${item.closerName}` : ""}
          </Badge>
        )}
      </div>
      {item.suggestion && item.itemId && (
        <div
          style={{
            marginTop: 6,
            padding: 6,
            borderRadius: 6,
            background: "color-mix(in srgb, var(--missive-green-color) 16%, transparent)",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: 6,
          }}
        >
          <span style={{ ...S.green, fontSize: 12 }}>
            New booking found:{" "}
            {new Intl.DateTimeFormat("en-US", {
              timeZone: ET,
              weekday: "short",
              hour: "numeric",
              minute: "2-digit",
            }).format(new Date(item.suggestion.demoDate))}
          </span>
          <button
            style={{ ...S.btn, ...S.green }}
            onClick={() =>
              void onAction(item.itemId!, {
                rebooked: true,
                rebookedFor: item.suggestion!.demoDate,
              })
            }
          >
            Mark Rebooked
          </button>
        </div>
      )}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 4, marginTop: 6 }}>
        {telHref(item.prospectPhone) ? (
          <a
            href={telHref(item.prospectPhone)!}
            style={{ ...S.btn, textDecoration: "none", display: "inline-flex", alignItems: "center" }}
          >
            📞 {fmtPhone(item.prospectPhone)}
          </a>
        ) : (
          <span style={S.muted}>No phone on file</span>
        )}
        {(item.conversationId || item.groupId) && (
          <button
            style={S.btn}
            onClick={async () => {
              if (item.conversationId) missiveNavigate(item.conversationId);
              else if (item.groupId) {
                const conv = await onFindChat(item.groupId);
                if (conv) missiveNavigate(conv);
              }
            }}
          >
            💬 {item.conversationId ? "Group" : "Find chat"}
          </button>
        )}
        {item.itemId && (
          <button
            style={{ ...S.btn, ...S.green }}
            onClick={() => void onAction(item.itemId!, { rebooked: true })}
          >
            ✓ Rebooked
          </button>
        )}
      </div>
      <CallPills card={item} onAction={onAction} />
      <Notes card={item} onAction={onAction} />
    </div>
  );
}

// ─── Main coordinator ────────────────────────────────────────────────────────

interface ThreadMatch {
  matched: boolean;
  groupId?: string | null;
  prospect?: {
    bookingId: string;
    name: string;
    email: string | null;
    phone: string | null;
    listingAddress: string | null;
    demoDate: string;
    demoDateEt: string;
    demoStatus: string | null;
    closerName: string | null;
  } | null;
  item?: {
    id: string;
    kind: string;
    confirmStatus: string;
    callAttempts: number;
  } | null;
  lastOutbound?: { status: string; failureReason: string | null; at: string } | null;
  conversationId?: string;
  emails?: string[];
  phones?: string[];
}

function Coordinator({ api, onExpired }: { api: Api; onExpired: () => void }) {
  const [tab, setTab] = useState<"confirms" | "today" | "reschedules">("confirms");
  const [day, setDay] = useState<string | null>(null); // null = Next Demo Day
  const [confirms, setConfirms] = useState<DemosPayload | null>(null);
  const [today, setToday] = useState<DemosPayload | null>(null);
  const [resched, setResched] = useState<ReschedulePayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => new Date());
  const [thread, setThread] = useState<ThreadMatch | null>(null);
  const [search, setSearch] = useState("");
  const [closerFilter, setCloserFilter] = useState<CloserFilter>(
    () => (localStorage.getItem("mdc_closer") as CloserFilter) || "All"
  );
  const [statusFilter, setStatusFilter] = useState<StatusFilter>(
    () => (localStorage.getItem("mdc_status") as StatusFilter) || "needs_call"
  );
  const [addOpen, setAddOpen] = useState(false);
  const [addQuery, setAddQuery] = useState("");
  const [addResults, setAddResults] = useState<
    Array<{ bookingId: string; prospectName: string; demoDate: string; closerName: string | null }>
  >([]);

  useEffect(() => localStorage.setItem("mdc_closer", closerFilter), [closerFilter]);
  useEffect(() => localStorage.setItem("mdc_status", statusFilter), [statusFilter]);

  const loadConfirms = useCallback(async () => {
    try {
      const payload = await api<DemosPayload>(
        `/api/missive-sidebar/demos?day=${day ?? "next"}`
      );
      setConfirms(payload);
      setError(null);
    } catch (e) {
      setError(e instanceof ApiError ? e.code : "load_failed");
    }
  }, [api, day]);

  const loadToday = useCallback(async () => {
    try {
      setToday(await api<DemosPayload>("/api/missive-sidebar/demos?day=today"));
    } catch (e) {
      setError(e instanceof ApiError ? e.code : "load_failed");
    }
  }, [api]);

  const loadResched = useCallback(async () => {
    try {
      setResched(await api<ReschedulePayload>("/api/missive-sidebar/reschedules"));
    } catch (e) {
      setError(e instanceof ApiError ? e.code : "load_failed");
    }
  }, [api]);

  const loadAll = useCallback(() => {
    void loadConfirms();
    void loadToday();
    void loadResched();
  }, [loadConfirms, loadToday, loadResched]);

  // Initial + day change
  useEffect(() => {
    void loadConfirms();
  }, [loadConfirms]);
  useEffect(() => {
    void loadToday();
    void loadResched();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Polling: confirms/today 60s; reschedules 20s while active. +focus refresh.
  useEffect(() => {
    const demos = setInterval(() => {
      void loadConfirms();
      void loadToday();
    }, 60_000);
    const clock = setInterval(() => setNow(new Date()), 60_000);
    const onFocus = () => loadAll();
    window.addEventListener("focus", onFocus);
    return () => {
      clearInterval(demos);
      clearInterval(clock);
      window.removeEventListener("focus", onFocus);
    };
  }, [loadConfirms, loadToday, loadAll]);
  useEffect(() => {
    if (tab !== "reschedules") return;
    void loadResched();
    const t = setInterval(() => void loadResched(), 20_000);
    return () => clearInterval(t);
  }, [tab, loadResched]);

  // Current Thread Match via Missive JS.
  useEffect(() => {
    const M = missive();
    if (!M?.on) return;
    const handler = async (ids: string[]) => {
      try {
        if (!Array.isArray(ids) || ids.length !== 1) {
          setThread(null);
          return;
        }
        const conversations = await M.fetchConversations(ids);
        const conv = conversations?.[0];
        const emails: string[] = (M.getEmailAddresses?.(conversations) || [])
          .map((e: { address?: string } | string) =>
            typeof e === "string" ? e : e.address || ""
          )
          .filter(
            (e: string) =>
              e && !e.endsWith("@grsfd.co") && !e.endsWith("@grassfed.tech")
          );
        const phones: string[] = (M.getPhoneNumbers?.(conversations) || []).filter(Boolean);
        const params = new URLSearchParams({ conversationId: ids[0] });
        if (emails.length) params.set("emails", emails.join(","));
        if (phones.length) params.set("phones", phones.join(","));
        const match = await api<ThreadMatch>(`/api/missive-sidebar/thread-match?${params}`);
        setThread({ ...match, conversationId: ids[0], emails, phones });
        void conv;
      } catch {
        setThread(null);
      }
    };
    M.on("change:conversations", handler, { retroactive: true });
  }, [api]);

  const patchItem = useCallback(
    async (itemId: string, body: Record<string, unknown>) => {
      try {
        await api(`/api/missive-sidebar/items/${itemId}`, {
          method: "PATCH",
          body: JSON.stringify(body),
        });
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) onExpired();
      }
      loadAll();
    },
    [api, loadAll, onExpired]
  );

  const findChat = useCallback(
    async (groupId: string): Promise<string | null> => {
      try {
        const r = await api<{ found: boolean; conversationId?: string }>(
          "/api/missive-sidebar/find-chat",
          { method: "POST", body: JSON.stringify({ groupId }) }
        );
        if (r.found && r.conversationId) {
          loadAll();
          return r.conversationId;
        }
      } catch {
        // surfaced by button state only
      }
      return null;
    },
    [api, loadAll]
  );

  const noShowToReschedule = useCallback(
    async (card: SidebarDemoCard) => {
      await api("/api/missive-sidebar/reschedules/add", {
        method: "POST",
        body: JSON.stringify({
          bookingId: card.bookingId,
          sourceKey: card.sourceKey,
          reason: "no_show",
          source: "manual",
        }),
      });
      loadAll();
      setTab("reschedules");
    },
    [api, loadAll]
  );

  const addFromThread = useCallback(async () => {
    if (!thread) return;
    await api("/api/missive-sidebar/reschedules/add", {
      method: "POST",
      body: JSON.stringify({
        missiveConversationId: thread.conversationId,
        email: thread.emails?.[0],
        phone: thread.phones?.[0],
        bookingId: thread.prospect?.bookingId,
        source: thread.groupId ? "text" : "email",
        reason: "manual",
      }),
    });
    loadAll();
    setTab("reschedules");
  }, [api, thread, loadAll]);

  // Manual-add search (reschedules tab)
  useEffect(() => {
    if (!addOpen || addQuery.trim().length < 2) {
      setAddResults([]);
      return;
    }
    const t = setTimeout(async () => {
      try {
        const r = await api<{ results: typeof addResults }>(
          `/api/missive-sidebar/search?q=${encodeURIComponent(addQuery.trim())}`
        );
        setAddResults(r.results || []);
      } catch {
        setAddResults([]);
      }
    }, 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [addOpen, addQuery]);

  if (error === "migration_pending") {
    return (
      <div className="missive-sidebar" style={S.page}>
        <div style={S.card}>
          <b>Setup not finished</b>
          <div style={S.muted}>Database migration pending — ask an admin to apply it.</div>
        </div>
      </div>
    );
  }

  const active = tab === "confirms" ? confirms : tab === "today" ? today : null;
  const fetchedLabel = active?.fetchedAt ? fmtTime(active.fetchedAt, ET) : null;

  // Confirms sections
  const filtered =
    confirms?.items.filter((c) => matchesFilters(c, closerFilter, statusFilter, search)) ?? [];
  const needsCall = filtered
    .filter(
      (c) =>
        c.confirmStatus !== "confirmed" &&
        c.confirmStatus !== "cancelled" &&
        c.demoStatus !== "cancelled" &&
        c.callAttempts < 3
    )
    .sort(sortNeedsCall);
  const exhausted = filtered
    .filter((c) => c.confirmStatus !== "confirmed" && c.confirmStatus !== "cancelled" && c.callAttempts >= 3)
    .sort((a, b) => (a.demoDate || "").localeCompare(b.demoDate || ""));
  const confirmedCards = (confirms?.items ?? []).filter(
    (c) => c.confirmStatus === "confirmed" && matchesFilters(c, closerFilter, "all", search)
  );
  const cancelledCards = (confirms?.items ?? []).filter(
    (c) =>
      (c.confirmStatus === "cancelled" ||
        c.confirmStatus === "reschedule_requested" ||
        c.demoStatus === "cancelled") &&
      matchesFilters(c, closerFilter, "all", search)
  );

  const todayCards = (today?.items ?? [])
    .filter((c) => matchesFilters(c, closerFilter, statusFilter, search))
    .sort((a, b) => (a.demoDate || "").localeCompare(b.demoDate || ""));

  return (
    <div className="missive-sidebar" style={S.page}>
      {/* ── Pinned Current Thread Match ── */}
      {thread && (
        <div style={{ ...S.card, borderColor: "var(--missive-blue-color)" }}>
          {thread.matched && thread.prospect ? (
            <>
              <div style={{ display: "flex", justifyContent: "space-between", gap: 6 }}>
                <b style={{ overflowWrap: "anywhere" }}>{thread.prospect.name}</b>
                <span style={{ whiteSpace: "nowrap" }}>
                  {fmtTime(thread.prospect.demoDate, ET)} ET
                </span>
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 4, marginTop: 4 }}>
                <Badge tone="muted">{thread.prospect.closerName || "Unassigned · Shared"}</Badge>
                {thread.item && (
                  <>
                    <Badge tone={thread.item.confirmStatus === "confirmed" ? "green" : "muted"}>
                      {thread.item.confirmStatus}
                    </Badge>
                    <Badge tone="muted">{thread.item.callAttempts}/3 calls</Badge>
                  </>
                )}
              </div>
              {thread.prospect.listingAddress && (
                <div style={{ fontWeight: 600, marginTop: 4, overflowWrap: "anywhere" }}>
                  {thread.prospect.listingAddress}
                </div>
              )}
              {thread.lastOutbound?.status === "failed" && (
                <div
                  style={{
                    marginTop: 4,
                    padding: "4px 6px",
                    borderRadius: 6,
                    background: "color-mix(in srgb, var(--missive-red-color) 16%, transparent)",
                    ...S.red,
                    fontSize: 12,
                    fontWeight: 600,
                  }}
                >
                  Last reply NOT sent
                  {thread.lastOutbound.failureReason
                    ? ` · ${thread.lastOutbound.failureReason}`
                    : ""}
                </div>
              )}
              {thread.lastOutbound?.status === "dry_run" && (
                <div style={{ ...S.muted, marginTop: 4 }}>Dry-run mode</div>
              )}
              <div style={{ display: "flex", flexWrap: "wrap", gap: 4, marginTop: 6 }}>
                {thread.item && thread.item.callAttempts < 3 && (
                  <button
                    style={S.btn}
                    onClick={() =>
                      void patchItem(thread.item!.id, { action: "logCall", outcome: "no_answer" })
                    }
                  >
                    + Call {thread.item.callAttempts + 1}
                  </button>
                )}
                {thread.item && (
                  <button
                    style={{ ...S.btn, ...S.green }}
                    onClick={() => void patchItem(thread.item!.id, { confirmStatus: "confirmed" })}
                  >
                    ✅ Confirmed
                  </button>
                )}
                <button style={{ ...S.btn, ...S.amber }} onClick={() => void addFromThread()}>
                  📅 Move to Reschedules
                </button>
              </div>
            </>
          ) : (
            <>
              <div style={S.muted}>No upcoming demo found for this thread</div>
              <button style={{ ...S.btn, marginTop: 6 }} onClick={() => void addFromThread()}>
                + Add to Reschedules manually
              </button>
            </>
          )}
        </div>
      )}

      {/* ── Tabs ── */}
      <div style={{ display: "flex", gap: 4, marginBottom: 8 }}>
        {(
          [
            ["confirms", `Confirms · ${confirms?.stats.total ?? "…"}`],
            ["today", `Today · ${today?.stats.total ?? "…"}`],
            ["reschedules", `Resched · ${resched?.open.length ?? "…"}`],
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            style={{
              ...S.btn,
              flex: 1,
              fontWeight: tab === key ? 700 : 400,
              background: tab === key ? "var(--missive-light-blue-color)" : "var(--missive-light-active-color)",
            }}
            onClick={() => setTab(key)}
          >
            {label}
          </button>
        ))}
      </div>

      {error && error !== "migration_pending" && (
        <div style={{ ...S.card, ...S.amber }}>
          Problem loading ({error}).{" "}
          <button style={S.btn} onClick={loadAll}>
            Retry
          </button>
        </div>
      )}

      {/* ── Confirms ── */}
      {tab === "confirms" && confirms && (
        <>
          <div style={{ display: "flex", alignItems: "center", gap: 4, marginBottom: 4 }}>
            <button
              style={{ ...S.btn, minWidth: 32 }}
              onClick={() => setDay(shiftYmdLocal(confirms.day, -1))}
            >
              ‹
            </button>
            <div style={{ flex: 1, textAlign: "center" }}>
              <b>
                {confirms.mode === "next" ? "Next Demo Day · " : ""}
                {dayHeading(confirms.day)}
              </b>{" "}
              <span style={S.muted}>· Call each 3x</span>
              {confirms.skippedDays.length > 0 && (
                <div style={S.muted}>No demos {confirms.skippedDays.join("–")}</div>
              )}
            </div>
            <button
              style={{ ...S.btn, minWidth: 32 }}
              onClick={() => setDay(shiftYmdLocal(confirms.day, 1))}
            >
              ›
            </button>
            <input
              type="date"
              value={confirms.day}
              onChange={(e) => e.target.value && setDay(e.target.value)}
              style={{ ...S.btn, ...S.input, width: 36, padding: 2, minHeight: 32 }}
              aria-label="Pick date"
            />
          </div>

          <PassHeader data={confirms} now={now} />

          {/* Search + filters */}
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search name, phone, email, address…"
            style={{
              ...S.input,
              marginBottom: 4,
            }}
          />
          <div style={{ display: "flex", flexWrap: "wrap", gap: 4, marginBottom: 6 }}>
            {(["All", "Colin", "Matthew", "Shared"] as CloserFilter[]).map((c) => (
              <button
                key={c}
                style={{
                  ...S.btn,
                  minHeight: 26,
                  padding: "2px 8px",
                  fontWeight: closerFilter === c ? 700 : 400,
                }}
                onClick={() => setCloserFilter(c)}
              >
                {c}
              </button>
            ))}
            <span style={{ width: 6 }} />
            {(
              [
                ["needs_call", "Needs call"],
                ["confirmed", "Confirmed"],
                ["all", "All"],
              ] as [StatusFilter, string][]
            ).map(([key, label]) => (
              <button
                key={key}
                style={{
                  ...S.btn,
                  minHeight: 26,
                  padding: "2px 8px",
                  fontWeight: statusFilter === key ? 700 : 400,
                }}
                onClick={() => setStatusFilter(key)}
              >
                {label}
              </button>
            ))}
            {(closerFilter !== "All" || statusFilter !== "needs_call" || search) && (
              <button
                style={{ ...S.btn, minHeight: 26, padding: "2px 8px", opacity: 0.7 }}
                onClick={() => {
                  setCloserFilter("All");
                  setStatusFilter("needs_call");
                  setSearch("");
                }}
              >
                Clear
              </button>
            )}
          </div>

          {confirms.liveSyncError && (
            <div style={{ ...S.card, ...S.amber, fontSize: 12 }}>
              Calendar sync issue — showing saved list
              {fetchedLabel ? ` (updated ${fetchedLabel} ET)` : ""}
            </div>
          )}

          {statusFilter !== "confirmed" && (
            <>
              {needsCall.map((c) => (
                <DemoCard
                  key={c.sourceKey}
                  card={c}
                  mode="confirms"
                  now={now}
                  onAction={patchItem}
                  onFindChat={findChat}
                />
              ))}
              {needsCall.length === 0 && (
                <div style={{ ...S.muted, padding: 8 }}>Nothing needs a call 🎉</div>
              )}
              <Section title="Reached 3 calls, not confirmed" count={exhausted.length}>
                {exhausted.map((c) => (
                  <DemoCard
                    key={c.sourceKey}
                    card={c}
                    mode="confirms"
                    now={now}
                    onAction={patchItem}
                    onFindChat={findChat}
                  />
                ))}
              </Section>
            </>
          )}
          <Section title="✅ Confirmed" count={confirmedCards.length} collapsed={statusFilter !== "confirmed"}>
            {confirmedCards.map((c) => (
              <DemoCard
                key={c.sourceKey}
                card={c}
                mode="confirms"
                now={now}
                onAction={patchItem}
                onFindChat={findChat}
              />
            ))}
          </Section>
          <Section title="📅 Reschedule / ❌ Canceled" count={cancelledCards.length} collapsed>
            {cancelledCards.map((c) => (
              <DemoCard
                key={c.sourceKey}
                card={c}
                mode="confirms"
                now={now}
                onAction={patchItem}
                onFindChat={findChat}
              />
            ))}
          </Section>
        </>
      )}

      {/* ── Today ── */}
      {tab === "today" && today && (
        <>
          <div style={{ marginBottom: 6 }}>
            <b>Today · {dayHeading(today.day)}</b>{" "}
            <span style={S.muted}>
              {today.stats.confirmed}/{today.stats.total} confirmed
            </span>
          </div>
          {today.liveSyncError && (
            <div style={{ ...S.card, ...S.amber, fontSize: 12 }}>
              Calendar sync issue — showing saved list
            </div>
          )}
          {todayCards.map((c) => (
            <DemoCard
              key={c.sourceKey}
              card={c}
              mode="today"
              now={now}
              onAction={patchItem}
              onNoShow={noShowToReschedule}
              onFindChat={findChat}
            />
          ))}
          {todayCards.length === 0 && (
            <div style={{ ...S.muted, padding: 8 }}>No demos match.</div>
          )}
        </>
      )}

      {/* ── Reschedules ── */}
      {tab === "reschedules" && resched && (
        <>
          <div style={{ ...S.card, fontSize: 12 }}>
            <b>Today&apos;s Reschedules</b> · Clears at 12:00 AM ET (unbooked go back to setters in
            CRM)
            <div style={S.muted}>
              {resched.open.length} open · {resched.rebooked.length} rebooked
            </div>
          </div>
          <button style={{ ...S.btn, width: "100%", marginBottom: 6 }} onClick={() => setAddOpen(!addOpen)}>
            {addOpen ? "− Close" : "+ Add"}
          </button>
          {addOpen && (
            <div style={S.card}>
              <input
                value={addQuery}
                onChange={(e) => setAddQuery(e.target.value)}
                placeholder="Search demos (today → +7 days)…"
                style={S.input}
              />
              {addResults.map((r) => (
                <button
                  key={r.bookingId}
                  style={{ ...S.btn, display: "block", width: "100%", textAlign: "left", marginTop: 4 }}
                  onClick={async () => {
                    await api("/api/missive-sidebar/reschedules/add", {
                      method: "POST",
                      body: JSON.stringify({ bookingId: r.bookingId, source: "manual" }),
                    });
                    setAddOpen(false);
                    setAddQuery("");
                    loadAll();
                  }}
                >
                  {r.prospectName} —{" "}
                  {new Intl.DateTimeFormat("en-US", {
                    timeZone: ET,
                    weekday: "short",
                    hour: "numeric",
                    minute: "2-digit",
                  }).format(new Date(r.demoDate))}
                  {r.closerName ? ` · ${r.closerName}` : ""}
                </button>
              ))}
            </div>
          )}
          {resched.open.map((item) => (
            <RescheduleCard
              key={item.sourceKey}
              item={item}
              now={now}
              onAction={patchItem}
              onFindChat={findChat}
            />
          ))}
          {resched.open.length === 0 && (
            <div style={{ ...S.muted, padding: 8 }}>No open reschedules today.</div>
          )}
          <Section title="✓ Rebooked today" count={resched.rebooked.length} collapsed>
            {resched.rebooked.map((item) => (
              <div key={item.sourceKey} style={{ ...S.card, opacity: 0.7 }}>
                <div style={{ display: "flex", justifyContent: "space-between", gap: 6 }}>
                  <b style={{ overflowWrap: "anywhere" }}>{item.prospectName}</b>
                  {item.rebookedFor && (
                    <span style={S.muted}>
                      →{" "}
                      {new Intl.DateTimeFormat("en-US", {
                        timeZone: ET,
                        weekday: "short",
                        hour: "numeric",
                        minute: "2-digit",
                      }).format(new Date(item.rebookedFor))}
                    </span>
                  )}
                </div>
                {item.itemId && (
                  <button
                    style={{ ...S.btn, marginTop: 4 }}
                    onClick={() => void patchItem(item.itemId!, { rebooked: false })}
                  >
                    Undo
                  </button>
                )}
              </div>
            ))}
          </Section>
        </>
      )}

      {/* footer */}
      <div style={{ ...S.muted, textAlign: "center", marginTop: 8 }}>
        {fetchedLabel ? `Updated ${fetchedLabel} ET · ` : ""}
        <button style={{ ...S.btn, minHeight: 26, padding: "2px 8px" }} onClick={loadAll}>
          Refresh
        </button>
      </div>
    </div>
  );
}

// ─── Root ────────────────────────────────────────────────────────────────────

export function SidebarClient() {
  const [auth, reboot] = useSidebarAuth();
  const [expired, setExpired] = useState(false);

  const onExpired = useCallback(() => {
    sessionStorage.removeItem("missive_sidebar_jwt");
    setExpired(true);
  }, []);

  const api = useMemo(
    () => (auth.phase === "ready" ? makeApi(auth.jwt, onExpired) : null),
    [auth, onExpired]
  );

  if (expired) {
    return (
      <div className="missive-sidebar" style={{ ...S.page }}>
        <div style={S.card}>
          <b>Session expired</b>
          <div style={S.muted}>Reload the sidebar to sign back in.</div>
          <button
            style={{ ...S.btn, marginTop: 8 }}
            onClick={() => {
              setExpired(false);
              reboot();
            }}
          >
            Reload
          </button>
        </div>
      </div>
    );
  }
  if (auth.phase === "loading") {
    return (
      <div className="missive-sidebar" style={{ ...S.page, ...S.muted }}>
        Loading…
      </div>
    );
  }
  if (auth.phase === "denied" || !api) {
    return (
      <div className="missive-sidebar" style={S.page}>
        <div style={S.card}>
          <b>Not signed in</b>
          <div style={S.muted}>
            Open this page from the Missive integration (its URL carries the access token), or log
            into the dashboard first.
          </div>
          <button style={{ ...S.btn, marginTop: 8 }} onClick={reboot}>
            Retry
          </button>
        </div>
      </div>
    );
  }
  return <Coordinator api={api} onExpired={onExpired} />;
}
