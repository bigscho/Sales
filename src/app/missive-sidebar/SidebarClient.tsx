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
import {
  hasCustomOrder,
  mergeCustomOrder,
  orderStorageKey,
  parseSavedOrder,
  reorderKeys,
  type SidebarOrderTab,
} from "@/lib/demo-coordinator/list-order";
import { SortableList } from "./SortableList";
import {
  collapsedChatStatus,
  formatConfirmStatus,
  formatRescheduleReason,
  OPEN_CHAT_TIMEOUT_MS,
  openChatFailureMessage,
  openChatReasonMessage,
  linkedMissiveThreadCount,
  sendblueCoverageLabel,
  shouldApplyThreadMatch,
  sidebarFetchSignal,
} from "@/lib/demo-coordinator/sidebar-labels";
import {
  missiveEmailComposeOptions,
  prospectEmailAddress,
  prospectMailtoUrl,
} from "@/lib/demo-coordinator/missive-compose";
import {
  missiveViewerIsSolomon,
  SOLOMON_EXPERIMENT,
} from "@/lib/demo-coordinator/solomon-experiment";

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
  return async function api<T>(
    path: string,
    init?: RequestInit,
    timeoutMs?: number
  ): Promise<T> {
    const signal = sidebarFetchSignal(timeoutMs, init?.signal);
    const res = await fetch(path, {
      ...init,
      ...(signal ? { signal } : {}),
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

function missiveOpenConversation(conversationId: string) {
  const M = missive();
  if (M?.openConversation) M.openConversation(conversationId);
  else if (M?.navigate) M.navigate({ conversationId });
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
  row: {
    borderBottom: "1px solid var(--missive-light-border-color)",
    background: "var(--missive-conversation-list-background-color)",
  },
  iconBtn: {
    minHeight: 28,
    minWidth: 28,
    padding: "0 6px",
    borderRadius: 6,
    border: "1px solid var(--missive-light-border-color)",
    background: "var(--missive-light-active-color)",
    cursor: "pointer",
    fontSize: 12,
    color: "var(--missive-text-color-a)",
    lineHeight: "26px",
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
            {e.by === "solomon" ? " · SG" : ""}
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
  const [dirty, setDirty] = useState(false);
  const focused = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latest = useRef(value);
  latest.current = value;
  const expected = useRef(card.notes ?? "");

  useEffect(() => {
    if (dirty || focused.current) return;
    setValue(card.notes ?? "");
    expected.current = card.notes ?? "";
  }, [card.notes, dirty]);

  const save = useCallback(async () => {
    if (!card.itemId) return;
    if ((expected.current ?? "") === latest.current) {
      setDirty(false);
      return;
    }
    await onAction(card.itemId, { notes: latest.current, expectedNotes: expected.current });
    expected.current = latest.current;
    setDirty(false);
    setSaved(true);
    setTimeout(() => setSaved(false), 1500);
  }, [card.itemId, onAction]);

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
        onFocus={() => {
          focused.current = true;
        }}
        onChange={(e) => {
          setValue(e.target.value);
          setDirty(true);
          if (timer.current) clearTimeout(timer.current);
          timer.current = setTimeout(() => void save(), 800);
        }}
        onBlur={() => {
          focused.current = false;
          void save();
        }}
      />
      {saved && (
        <span style={{ ...S.green, position: "absolute", right: 6, top: 4, fontSize: 11 }}>
          Saved ✓
        </span>
      )}
    </div>
  );
}

// ─── Compact demo row + drill-down (Confirms + Today) ────────────────────────

function inviteHint(status: string | null): string | null {
  if (status === "accepted") return "Calendar invite accepted";
  if (status === "declined") return "Calendar invite declined";
  if (status === "tentative") return "Calendar invite tentative";
  return null;
}

function DemoCard({
  card,
  mode,
  now,
  onAction,
  onNoShow,
  onOpenChat,
  dragHandle,
  resetKey,
  loggedBy,
}: {
  card: SidebarDemoCard;
  mode: "confirms" | "today";
  now: Date;
  onAction: (itemId: string, body: Record<string, unknown>) => Promise<void>;
  onNoShow?: (card: SidebarDemoCard) => Promise<void>;
  onOpenChat: (card: SidebarDemoCard) => Promise<{ conversationId: string | null; message: string | null }>;
  dragHandle?: React.ReactNode;
  resetKey?: string | null;
  loggedBy?: string;
}) {
  const act = (itemId: string, body: Record<string, unknown>) =>
    onAction(itemId, loggedBy ? { ...body, loggedBy } : body);
  const [expanded, setExpanded] = useState(false);
  const [chatBusy, setChatBusy] = useState(false);
  const [chatMsg, setChatMsg] = useState<string | null>(null);
  useEffect(() => {
    setExpanded(false);
    setChatMsg(null);
    setChatBusy(false);
  }, [resetKey]);
  const time = demoTimeLabel(card);
  const phoneDisplay = fmtPhone(card.prospectPhone);
  const tel = telHref(card.prospectPhone);
  const confirmed = card.confirmStatus === "confirmed";
  const hint = inviteHint(card.inviteStatus);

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
    setChatBusy(true);
    setChatMsg(null);
    try {
      if (card.conversationId) {
        missiveOpenConversation(card.conversationId);
        return;
      }
      const result = await onOpenChat(card);
      if (result.conversationId) missiveOpenConversation(result.conversationId);
      else {
        const message = result.message || openChatReasonMessage("no_sendblue_group");
        setChatMsg(message);
        setExpanded(true);
      }
    } catch (err) {
      setChatMsg(openChatFailureMessage(err));
      setExpanded(true);
    } finally {
      setChatBusy(false);
    }
  };

  const prospectEmail = prospectEmailAddress(card.prospectEmail);
  const email = () => {
    const options = missiveEmailComposeOptions({
      email: card.prospectEmail,
      name: card.prospectName,
    });
    if (!options) return;
    const M = missive();
    if (M?.compose) {
      M.compose(options);
      return;
    }
    const mailto = prospectMailtoUrl(card.prospectEmail);
    if (mailto) missiveOpenUrl(mailto);
  };

  return (
    <div
      style={{
        ...S.row,
        ...(confirmed ? { opacity: 0.78 } : {}),
        ...(card.callAttempts >= 3 && !confirmed ? { opacity: 0.62 } : {}),
        ...(card.solomonOwned
          ? { borderLeft: "3px solid var(--missive-orange-color)", background: "var(--missive-light-orange-color)" }
          : {}),
      }}
    >
      <div
        className="missive-demo-row"
        onClick={() => setExpanded(!expanded)}
        style={{
          display: "flex",
          alignItems: "flex-start",
          gap: 6,
          minHeight: 40,
          padding: "6px 4px",
          cursor: "pointer",
        }}
      >
        {dragHandle}
        <div style={{ flex: 1, minWidth: 0 }}>
          <div
            style={{
              fontWeight: 600,
              overflowWrap: "anywhere",
            }}
            title={card.prospectName}
          >
            {card.unread && (
              <span
                title="New inbound text"
                style={{
                  display: "inline-block",
                  width: 7,
                  height: 7,
                  borderRadius: 4,
                  background: "var(--missive-blue-color)",
                  marginRight: 4,
                }}
              />
            )}
            {card.prospectName}
          </div>
          <div style={{ ...S.muted, fontSize: 11, marginTop: 2 }}>
            {card.demoDate ? fmtTime(card.demoDate, ET) : "—"}
            {card.closerName ? ` · ${card.closerName}` : card.calendarLabel ? ` · ${card.calendarLabel}` : ""}
          </div>
        </div>
        <span
          title={`${card.callAttempts} of 3 calls`}
          style={{
            ...S.muted,
            fontVariantNumeric: "tabular-nums",
            fontSize: 11,
            flex: "0 0 auto",
          }}
        >
          {card.callAttempts}/3
        </span>
        {card.solomonOwned && (
          <span title="Solomon confirms this demo" style={{ ...S.amber, fontSize: 10, fontWeight: 700, flex: "0 0 auto" }}>
            SG
          </span>
        )}
        {confirmed && (
          <span title="Confirmed" style={{ ...S.green, fontSize: 13, flex: "0 0 auto" }}>
            ✓
          </span>
        )}
        {tel && (
          <a
            href={tel}
            title="Call"
            onClick={(e) => e.stopPropagation()}
            style={{ ...S.iconBtn, textDecoration: "none", display: "inline-flex", alignItems: "center" }}
          >
            📞
          </a>
        )}
        <button
          title="Open Chat"
          style={S.iconBtn}
          disabled={chatBusy}
          onClick={(e) => {
            e.stopPropagation();
            void openChat();
          }}
        >
          {chatBusy ? "…" : "💬"}
        </button>
        <button
          title={expanded ? "Collapse" : "Expand"}
          style={S.iconBtn}
          onClick={(e) => {
            e.stopPropagation();
            setExpanded(!expanded);
          }}
        >
          {expanded ? "▴" : "▾"}
        </button>
      </div>
      {collapsedChatStatus({ busy: chatBusy, message: chatMsg }) && (
        <div style={{ ...S.amber, padding: "0 6px 6px", fontSize: 12 }}>
          {collapsedChatStatus({ busy: chatBusy, message: chatMsg })}
        </div>
      )}

      {expanded && (
        <div style={{ padding: "0 6px 8px" }}>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 4, alignItems: "center" }}>
            <Badge tone="muted">
              {card.closerName || (card.calendarLabel ? "Unassigned · Shared" : "Unassigned")}
            </Badge>
            {card.solomonOwned && <Badge tone="amber">Solomon confirms · do not call</Badge>}
            {card.calendarLabel && !card.closerName && (
              <Badge tone="muted">{card.calendarLabel}</Badge>
            )}
            {urgency && <Badge tone={urgency.tone}>{urgency.label}</Badge>}
            {confirmed && <Badge tone="green">Confirmed</Badge>}
            {card.confirmStatus === "reschedule_requested" && <Badge tone="amber">Resched req.</Badge>}
            {card.confirmStatus === "cancelled" && <Badge tone="red">{formatConfirmStatus("cancelled")}</Badge>}
            {card.confirmStatus !== "confirmed" &&
              card.confirmStatus !== "cancelled" &&
              card.confirmStatus !== "pending" && (
                <Badge tone="muted">{formatConfirmStatus(card.confirmStatus)}</Badge>
              )}
            {hint && <Badge tone="muted">{hint}</Badge>}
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
          {time.local && <div style={{ ...S.muted, marginTop: 4 }}>Prospect local: {time.local}</div>}

          <div style={{ marginTop: 6 }}>
            {card.addressKind === "listing" && card.listingAddress ? (
              <div style={{ display: "flex", gap: 4, alignItems: "baseline", minWidth: 0 }}>
                <div style={{ fontWeight: 600, overflowWrap: "anywhere" }}>{card.listingAddress}</div>
                <button
                  style={{ ...S.btn, minHeight: 26, padding: "0 6px" }}
                  onClick={() => missiveCopy(card.listingAddress!)}
                  title="Copy address"
                >
                  Copy
                </button>
              </div>
            ) : card.addressKind === "area_only" ? (
              <span style={S.muted}>Area only: {card.listingAddress || "—"}</span>
            ) : (
              <span style={S.muted}>No listing address submitted</span>
            )}
          </div>

          <div style={{ display: "flex", flexWrap: "wrap", gap: 4, marginTop: 6, alignItems: "center" }}>
            {phoneDisplay && tel ? (
              <>
                <a
                  href={tel}
                  style={{ ...S.btn, textDecoration: "none", display: "inline-flex", alignItems: "center" }}
                >
                  Call {phoneDisplay}
                </a>
                <button
                  style={{ ...S.btn, minHeight: 32, padding: "4px 8px" }}
                  onClick={() =>
                    missiveCopy(`+1${String(card.prospectPhone).replace(/\D/g, "").slice(-10)}`)
                  }
                  title="Copy phone"
                >
                  Copy phone
                </button>
              </>
            ) : (
              <span style={S.muted}>No phone on file</span>
            )}
            <button style={S.btn} disabled={chatBusy} onClick={() => void openChat()}>
              {chatBusy ? "Opening…" : "Open Chat"}
            </button>
            <button
              style={{ ...S.btn, ...(prospectEmail ? {} : { opacity: 0.45, cursor: "default" }) }}
              disabled={!prospectEmail}
              title={prospectEmail ? `Email ${prospectEmail}` : "No email on file"}
              onClick={email}
            >
              Email{card.closerName ? ` as ${card.closerName}` : ""}
            </button>
            {card.htmlLink && (
              <button style={S.btn} onClick={() => missiveOpenUrl(card.htmlLink!)}>
                Calendar
              </button>
            )}
            {card.itemId && !confirmed && (
              <button
                style={{ ...S.btn, ...S.green }}
                onClick={() =>
                  void act(card.itemId!, { confirmStatus: "confirmed", confirmSource: "sidebar" })
                }
                title={card.solomonOwned ? "Solomon called and confirmed this prospect" : "Mia called and confirmed this prospect"}
              >
                Mark Confirmed
              </button>
            )}
            {card.itemId && confirmed && (
              <button
                style={S.btn}
                onClick={() => void act(card.itemId!, { confirmStatus: "pending", confirmSource: "sidebar" })}
              >
                Undo confirmed
              </button>
            )}
            {mode === "today" && onNoShow && !confirmed && (
              <button style={{ ...S.btn, ...S.amber }} onClick={() => void onNoShow(card)}>
                No-Show → Reschedule
              </button>
            )}
          </div>
          <CallPills card={card} onAction={act} />
          <Notes card={card} onAction={act} />
        </div>
      )}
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
  onOpenChat,
  dragHandle,
  resetKey,
}: {
  item: ReschedulePayload["open"][number];
  now: Date;
  onAction: (itemId: string, body: Record<string, unknown>) => Promise<void>;
  onOpenChat: (card: SidebarDemoCard) => Promise<{ conversationId: string | null; message: string | null }>;
  dragHandle?: React.ReactNode;
  resetKey?: string | null;
}) {
  const [expanded, setExpanded] = useState(false);
  const [chatBusy, setChatBusy] = useState(false);
  const [chatMsg, setChatMsg] = useState<string | null>(null);
  useEffect(() => {
    setExpanded(false);
    setChatMsg(null);
    setChatBusy(false);
  }, [resetKey]);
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
  const tel = telHref(item.prospectPhone);
  const phoneDisplay = fmtPhone(item.prospectPhone);

  const openChat = async () => {
    setChatBusy(true);
    setChatMsg(null);
    try {
      if (item.conversationId) {
        missiveOpenConversation(item.conversationId);
        return;
      }
      const result = await onOpenChat(item);
      if (result.conversationId) missiveOpenConversation(result.conversationId);
      else {
        const message = result.message || openChatReasonMessage("no_sendblue_group");
        setChatMsg(message);
        setExpanded(true);
      }
    } catch (err) {
      setChatMsg(openChatFailureMessage(err));
      setExpanded(true);
    } finally {
      setChatBusy(false);
    }
  };

  return (
    <div style={S.row}>
      <div
        className="missive-demo-row"
        onClick={() => setExpanded(!expanded)}
        style={{
          display: "flex",
          alignItems: "flex-start",
          gap: 6,
          minHeight: 40,
          padding: "6px 4px",
          cursor: "pointer",
        }}
      >
        {dragHandle}
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontWeight: 600, overflowWrap: "anywhere" }}>{item.prospectName}</div>
          <div style={{ ...S.muted, fontSize: 11, marginTop: 2 }}>
            {item.demoDate ? fmtTime(item.demoDate, ET) : surfaced ? fmtTime(item.surfacedAt!, ET) : "—"}
            {item.closerName ? ` · ${item.closerName}` : ""}
          </div>
        </div>
        <span style={{ ...S.muted, fontSize: 11 }}>{item.callAttempts}/3</span>
        {tel && (
          <a
            href={tel}
            title="Call"
            onClick={(e) => e.stopPropagation()}
            style={{ ...S.iconBtn, textDecoration: "none", display: "inline-flex", alignItems: "center" }}
          >
            📞
          </a>
        )}
        <button
          title="Open Chat"
          style={S.iconBtn}
          disabled={chatBusy}
          onClick={(e) => {
            e.stopPropagation();
            void openChat();
          }}
        >
          {chatBusy ? "…" : "💬"}
        </button>
        <button
          title={expanded ? "Collapse" : "Expand"}
          style={S.iconBtn}
          onClick={(e) => {
            e.stopPropagation();
            setExpanded(!expanded);
          }}
        >
          {expanded ? "▴" : "▾"}
        </button>
      </div>
      {collapsedChatStatus({ busy: chatBusy, message: chatMsg }) && (
        <div style={{ ...S.amber, padding: "0 6px 6px", fontSize: 12 }}>
          {collapsedChatStatus({ busy: chatBusy, message: chatMsg })}
        </div>
      )}
      {expanded && (
        <div style={{ padding: "0 6px 8px" }}>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
            {item.sources.map((s) => (
              <Badge key={s} tone="muted">
                {sourceLabels[s] || s}
              </Badge>
            ))}
            {item.rescheduleReason && (
              <Badge tone="muted">{formatRescheduleReason(item.rescheduleReason)}</Badge>
            )}
            {stale && <Badge tone="amber">waiting {Math.floor(ageMin / 60)}h · 0 calls</Badge>}
            {item.demoDate && (
              <Badge tone="muted">
                was {time.et}
                {item.closerName ? ` · ${item.closerName}` : ""}
              </Badge>
            )}
            {item.closerName && <Badge tone="muted">{item.closerName}</Badge>}
          </div>
          {item.listingAddress && (
            <div style={{ display: "flex", gap: 4, alignItems: "baseline", marginTop: 6 }}>
              <div style={{ fontWeight: 600, overflowWrap: "anywhere" }}>{item.listingAddress}</div>
              <button
                style={{ ...S.btn, minHeight: 26, padding: "0 6px" }}
                onClick={() => missiveCopy(item.listingAddress!)}
              >
                Copy
              </button>
            </div>
          )}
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
            {phoneDisplay && tel ? (
              <>
                <a
                  href={tel}
                  style={{ ...S.btn, textDecoration: "none", display: "inline-flex", alignItems: "center" }}
                >
                  Call {phoneDisplay}
                </a>
                <button
                  style={S.btn}
                  onClick={() =>
                    missiveCopy(`+1${String(item.prospectPhone).replace(/\D/g, "").slice(-10)}`)
                  }
                >
                  Copy phone
                </button>
              </>
            ) : (
              <span style={S.muted}>No phone on file</span>
            )}
            <button style={S.btn} disabled={chatBusy} onClick={() => void openChat()}>
              {chatBusy ? "Opening…" : "Open Chat"}
            </button>
            {item.itemId && (
              <button
                style={{ ...S.btn, ...S.green }}
                onClick={() => void onAction(item.itemId!, { rebooked: true })}
              >
                Mark Rebooked
              </button>
            )}
          </div>
          <CallPills card={item} onAction={onAction} />
          <Notes card={item} onAction={onAction} />
        </div>
      )}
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
    setterName?: string | null;
    solomonOwned?: boolean;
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
  const [tab, setTab] = useState<"confirms" | "today" | "reschedules" | "solomon">("confirms");
  const [solomonViewer, setSolomonViewer] = useState(false);
  const [day, setDay] = useState<string | null>(null); // null = Next Demo Day
  const [confirms, setConfirms] = useState<DemosPayload | null>(null);
  const [solomonNext, setSolomonNext] = useState<DemosPayload | null>(null);
  const [today, setToday] = useState<DemosPayload | null>(null);
  const [resched, setResched] = useState<ReschedulePayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(() => new Date());
  const [thread, setThread] = useState<ThreadMatch | null>(null);
  const [threadLoading, setThreadLoading] = useState(false);
  const [threadDismissed, setThreadDismissed] = useState(false);
  const [conversationKey, setConversationKey] = useState<string | null>(null);
  const threadRequestId = useRef(0);
  const [search, setSearch] = useState("");
  const [closerFilter, setCloserFilter] = useState<CloserFilter>(
    () => (localStorage.getItem("mdc_closer") as CloserFilter) || "All"
  );
  const [statusFilter, setStatusFilter] = useState<StatusFilter>(
    () => (localStorage.getItem("mdc_status") as StatusFilter) || "needs_call"
  );
  const [orderTick, setOrderTick] = useState(0);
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

  const loadSolomonNext = useCallback(async () => {
    try {
      setSolomonNext(await api<DemosPayload>("/api/missive-sidebar/demos?day=solomon-next"));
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
    void loadSolomonNext();
    void loadResched();
  }, [loadConfirms, loadToday, loadSolomonNext, loadResched]);

  // Initial + day change
  useEffect(() => {
    void loadConfirms();
  }, [loadConfirms]);
  useEffect(() => {
    void loadToday();
    void loadSolomonNext();
    void loadResched();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Polling: confirms/today 60s; reschedules 20s while active. +focus refresh.
  useEffect(() => {
    const demos = setInterval(() => {
      void loadConfirms();
      void loadToday();
      void loadSolomonNext();
    }, 60_000);
    const clock = setInterval(() => setNow(new Date()), 60_000);
    const onFocus = () => loadAll();
    const onVis = () => {
      if (document.visibilityState === "visible") loadAll();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearInterval(demos);
      clearInterval(clock);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [loadConfirms, loadToday, loadSolomonNext, loadAll]);
  useEffect(() => {
    if (tab !== "reschedules") return;
    void loadResched();
    const t = setInterval(() => void loadResched(), 20_000);
    return () => clearInterval(t);
  }, [tab, loadResched]);

  // Optional: if Missive says the viewer is Solomon, open his tab first.
  useEffect(() => {
    const M = missive();
    if (!M?.fetchUsers) return;
    void M.fetchUsers()
      .then((users: Array<{ me?: boolean; email?: string; first_name?: string; last_name?: string; display_name?: string; name?: string }>) => {
        const me = Array.isArray(users) ? users.find((u) => u.me) : null;
        if (missiveViewerIsSolomon(me)) {
          setSolomonViewer(true);
          setTab("solomon");
        }
      })
      .catch(() => {
        // Name matching is a nicety; Mia's default Confirms tab stays put.
      });
  }, []);

  // Current Thread Match via Missive JS.
  useEffect(() => {
    const M = missive();
    if (!M?.on) return;
    const handler = async (ids: string[]) => {
      const requestId = ++threadRequestId.current;
      setConversationKey(Array.isArray(ids) && ids.length === 1 ? ids[0] : null);
      setThreadDismissed(false);
      setThreadLoading(true);
      try {
        if (!Array.isArray(ids) || ids.length !== 1) {
          if (shouldApplyThreadMatch(requestId, threadRequestId.current)) {
            setThread(null);
            setThreadLoading(false);
          }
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
        if (!shouldApplyThreadMatch(requestId, threadRequestId.current)) return;
        setThread({ ...match, conversationId: ids[0], emails, phones });
        setThreadLoading(false);
        void conv;
      } catch {
        if (!shouldApplyThreadMatch(requestId, threadRequestId.current)) return;
        setThread(null);
        setThreadLoading(false);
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

  const openChat = useCallback(
    async (
      card: SidebarDemoCard
    ): Promise<{ conversationId: string | null; message: string | null }> => {
      try {
        const r = await api<{
          found: boolean;
          conversationId?: string;
          reason?: string;
        }>("/api/missive-sidebar/open-chat", {
          method: "POST",
          body: JSON.stringify({
            groupId: card.groupId,
            bookingId: card.bookingId,
            prospectPhone: card.prospectPhone,
            sourceKey: card.sourceKey,
          }),
        }, OPEN_CHAT_TIMEOUT_MS);
        if (r.found && r.conversationId) {
          loadAll();
          return { conversationId: r.conversationId, message: null };
        }
        return { conversationId: null, message: openChatReasonMessage(r.reason) };
      } catch (err) {
        return { conversationId: null, message: openChatFailureMessage(err) };
      }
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

  const experimentOn = !!(confirms?.solomonExperiment || today?.solomonExperiment || solomonNext?.solomonExperiment);
  const miaConfirms = (confirms?.items ?? []).filter((c) => !experimentOn || !c.solomonOwned);
  const solomonConfirms = experimentOn ? (solomonNext?.items ?? []).filter((c) => c.solomonOwned) : [];
  const solomonToday = experimentOn ? (today?.items ?? []).filter((c) => c.solomonOwned) : [];
  const solomonTabCount = solomonConfirms.length + solomonToday.length;

  const active = tab === "solomon" ? solomonNext : tab === "confirms" ? confirms : tab === "today" ? today : null;
  const fetchedLabel = active?.fetchedAt ? fmtTime(active.fetchedAt, ET) : null;

  // Confirms sections
  const filtered =
    miaConfirms.filter((c) => matchesFilters(c, closerFilter, statusFilter, search));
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
  const confirmedCards = miaConfirms.filter(
    (c) => c.confirmStatus === "confirmed" && matchesFilters(c, closerFilter, "all", search)
  );
  const cancelledCards = miaConfirms.filter(
    (c) =>
      (c.confirmStatus === "cancelled" ||
        c.confirmStatus === "reschedule_requested" ||
        c.demoStatus === "cancelled") &&
      matchesFilters(c, closerFilter, "all", search)
  );

  const todayCards = (today?.items ?? [])
    .filter((c) => matchesFilters(c, closerFilter, statusFilter, search))
    .sort((a, b) => (a.demoDate || "").localeCompare(b.demoDate || ""));

  const readSavedOrder = (orderTab: SidebarOrderTab, ymd: string | undefined): string[] | null => {
    void orderTick;
    if (!ymd || typeof window === "undefined") return null;
    try {
      return parseSavedOrder(localStorage.getItem(orderStorageKey(orderTab, ymd)));
    } catch {
      return null;
    }
  };
  const writeSavedOrder = (orderTab: SidebarOrderTab, ymd: string, keys: string[] | null) => {
    try {
      const key = orderStorageKey(orderTab, ymd);
      if (!keys || keys.length === 0) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify(keys));
    } catch {
      // ignore quota / private mode
    }
    setOrderTick((n) => n + 1);
  };

  const confirmsSaved = readSavedOrder("confirms", confirms?.day);
  const todaySaved = readSavedOrder("today", today?.day);
  const reschedSaved = readSavedOrder("reschedules", resched?.day);
  const orderedNeedsCall = mergeCustomOrder(confirmsSaved, needsCall, needsCall);
  const orderedExhausted = mergeCustomOrder(confirmsSaved, exhausted, exhausted);
  const orderedConfirmed = mergeCustomOrder(confirmsSaved, confirmedCards, confirmedCards);
  const orderedCancelled = mergeCustomOrder(confirmsSaved, cancelledCards, cancelledCards);
  const orderedToday = mergeCustomOrder(todaySaved, todayCards, todayCards);
  const orderedResched = mergeCustomOrder(reschedSaved, resched?.open ?? [], resched?.open ?? []);

  const persistReorder = (
    orderTab: SidebarOrderTab,
    ymd: string,
    currentKeys: string[],
    fromKey: string,
    toKey: string
  ) => {
    writeSavedOrder(orderTab, ymd, reorderKeys(currentKeys, fromKey, toKey));
  };

  const confirmsPersistKeys = (() => {
    const displayed = [
      ...orderedNeedsCall,
      ...orderedExhausted,
      ...orderedConfirmed,
      ...orderedCancelled,
    ].map((c) => c.sourceKey);
    const seen = new Set(displayed);
    for (const item of miaConfirms) {
      if (!seen.has(item.sourceKey)) displayed.push(item.sourceKey);
    }
    return displayed;
  })();

  return (
    <div className="missive-sidebar" style={S.page}>
      {/* ── Pinned Current Thread Match ── */}
      {(threadLoading || (thread && !threadDismissed)) && (
        <div style={{ ...S.card, borderColor: "var(--missive-blue-color)" }}>
          <div style={{ display: "flex", justifyContent: "flex-end" }}>
            <button
              title="Dismiss"
              style={{ ...S.iconBtn, minHeight: 24, minWidth: 24, lineHeight: "22px" }}
              onClick={() => setThreadDismissed(true)}
            >
              ×
            </button>
          </div>
          {threadLoading && <div style={S.muted}>Matching this thread…</div>}
          {!threadLoading && thread?.matched && thread.prospect ? (
            <>
              <div style={{ display: "flex", justifyContent: "space-between", gap: 6 }}>
                <b style={{ overflowWrap: "anywhere" }}>{thread.prospect.name}</b>
                <span style={{ whiteSpace: "nowrap" }}>
                  {fmtTime(thread.prospect.demoDate, ET)} ET
                </span>
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 4, marginTop: 4 }}>
                <Badge tone="muted">{thread.prospect.closerName || "Unassigned · Shared"}</Badge>
                {thread.prospect.solomonOwned && (
                  <Badge tone="amber">Solomon confirms · do not call</Badge>
                )}
                {thread.item && (
                  <>
                    <Badge tone={thread.item.confirmStatus === "confirmed" ? "green" : "muted"}>
                      {formatConfirmStatus(thread.item.confirmStatus)}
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
                    onClick={() =>
                      void patchItem(thread.item!.id, {
                        confirmStatus: "confirmed",
                        confirmSource: "sidebar",
                      })
                    }
                  >
                    ✅ Confirmed
                  </button>
                )}
                <button style={{ ...S.btn, ...S.amber }} onClick={() => void addFromThread()}>
                  📅 Move to Reschedules
                </button>
              </div>
            </>
          ) : !threadLoading ? (
            <>
              <div style={S.muted}>No upcoming demo found for this thread</div>
              <button style={{ ...S.btn, marginTop: 6 }} onClick={() => void addFromThread()}>
                + Add to Reschedules manually
              </button>
            </>
          ) : null}
        </div>
      )}

      {/* ── Tabs ── */}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 4, marginBottom: 8 }}>
        {(
          [
            ["confirms", `Confirms · ${confirms?.stats.total ?? "…"}`],
            ["today", `Today · ${today?.stats.total ?? "…"}`],
            ["reschedules", `Resched · ${resched?.open.length ?? "…"}`],
            ...(experimentOn
              ? ([["solomon", `${SOLOMON_EXPERIMENT.tabLabel} · ${solomonTabCount}`]] as const)
              : []),
          ] as const
        ).map(([key, label]) => (
          <button
            key={key}
            style={{
              ...S.btn,
              flex: "1 1 22%",
              minWidth: 0,
              padding: "4px 3px",
              fontSize: 10,
              whiteSpace: "nowrap",
              fontWeight: tab === key ? 700 : 400,
              background:
                tab === key
                  ? key === "solomon"
                    ? "var(--missive-light-orange-color)"
                    : "var(--missive-light-blue-color)"
                  : key === "solomon"
                    ? "var(--missive-light-orange-color)"
                    : "var(--missive-light-active-color)",
              color: key === "solomon" ? "var(--missive-orange-color)" : "var(--missive-text-color-a)",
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
          <div style={{ display: "flex", flexWrap: "wrap", gap: 4, marginBottom: 4 }}>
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
                {c === "All" ? "All closers" : c}
              </button>
            ))}
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 4, marginBottom: 6 }}>
            {(
              [
                ["needs_call", "Needs call"],
                ["confirmed", "Confirmed"],
                ["all", "All statuses"],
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
          <div style={{ ...S.muted, fontSize: 11, marginBottom: 6 }}>
            {sendblueCoverageLabel(
              linkedMissiveThreadCount(miaConfirms),
              miaConfirms.length
            )}
          </div>

          {confirms.liveSyncError && (
            <div style={{ ...S.card, ...S.amber, fontSize: 12 }}>
              Calendar sync issue — showing saved list
              {fetchedLabel ? ` (updated ${fetchedLabel} ET)` : ""}
            </div>
          )}

          {hasCustomOrder(confirmsSaved) && confirms && (
            <button
              style={{ ...S.btn, minHeight: 24, padding: "1px 8px", fontSize: 11, marginBottom: 4 }}
              onClick={() => writeSavedOrder("confirms", confirms.day, null)}
            >
              Reset order
            </button>
          )}

          {statusFilter !== "confirmed" && (
            <>
              <SortableList
                items={orderedNeedsCall}
                onReorder={(from, to) =>
                  confirms &&
                  persistReorder("confirms", confirms.day, confirmsPersistKeys, from, to)
                }
                renderItem={(c, grip) => (
                  <DemoCard
                    card={c}
                    mode="confirms"
                    now={now}
                    onAction={patchItem}
                    onOpenChat={openChat}
                    dragHandle={grip}
                    resetKey={conversationKey}
                  />
                )}
              />
              {needsCall.length === 0 && (
                <div style={{ ...S.muted, padding: 8 }}>Nothing needs a call 🎉</div>
              )}
              <Section title="Reached 3 calls, not confirmed" count={exhausted.length}>
                <SortableList
                  items={orderedExhausted}
                  onReorder={(from, to) =>
                    confirms &&
                    persistReorder("confirms", confirms.day, confirmsPersistKeys, from, to)
                  }
                  renderItem={(c, grip) => (
                    <DemoCard
                      card={c}
                      mode="confirms"
                      now={now}
                      onAction={patchItem}
                      onOpenChat={openChat}
                      dragHandle={grip}
                      resetKey={conversationKey}
                    />
                  )}
                />
              </Section>
            </>
          )}
          <Section title="✅ Confirmed" count={confirmedCards.length} collapsed={statusFilter !== "confirmed"}>
            <SortableList
              items={orderedConfirmed}
              onReorder={(from, to) =>
                confirms &&
                persistReorder("confirms", confirms.day, confirmsPersistKeys, from, to)
              }
              renderItem={(c, grip) => (
                <DemoCard
                  card={c}
                  mode="confirms"
                  now={now}
                  onAction={patchItem}
                  onOpenChat={openChat}
                  dragHandle={grip}
                  resetKey={conversationKey}
                />
              )}
            />
          </Section>
          <Section title="📅 Reschedule / ❌ Canceled" count={cancelledCards.length} collapsed>
            <SortableList
              items={orderedCancelled}
              onReorder={(from, to) =>
                confirms &&
                persistReorder("confirms", confirms.day, confirmsPersistKeys, from, to)
              }
              renderItem={(c, grip) => (
                <DemoCard
                  card={c}
                  mode="confirms"
                  now={now}
                  onAction={patchItem}
                  onOpenChat={openChat}
                  dragHandle={grip}
                  resetKey={conversationKey}
                />
              )}
            />
          </Section>
        </>
      )}

      {/* ── Solomon experiment tab ── */}
      {tab === "solomon" && experimentOn && (
        <>
          <div
            style={{
              ...S.card,
              borderColor: "var(--missive-orange-color)",
              background: "var(--missive-light-orange-color)",
              fontSize: 12,
            }}
          >
            <b>Solomon&apos;s confirmation calls</b>
            <div style={S.muted}>
              {solomonViewer
                ? "Your demos for today and the next demo day. Log calls and mark confirmed here."
                : "Mia: do not call these. Solomon is confirming his own demos during this experiment."}
            </div>
            <CopySolomonLink api={api} />
          </div>
          <div style={{ marginBottom: 6 }}>
            <b>
              {solomonNext?.mode === "next" ? "Next Demo Day · " : ""}
              {solomonNext ? dayHeading(solomonNext.day) : "…"}
            </b>{" "}
            <span style={S.muted}>
              {solomonConfirms.length} confirm{solomonConfirms.length === 1 ? "" : "s"}
            </span>
          </div>
          {solomonConfirms.map((c) => (
            <DemoCard
              key={`confirms-${c.sourceKey}`}
              card={c}
              mode="confirms"
              now={now}
              onAction={patchItem}
              onOpenChat={openChat}
              resetKey={conversationKey}
              loggedBy="solomon"
            />
          ))}
          {solomonConfirms.length === 0 && (
            <div style={{ ...S.muted, padding: 8 }}>No Solomon confirms on this demo day.</div>
          )}
          <div style={{ margin: "10px 0 6px" }}>
            <b>Today · {today ? dayHeading(today.day) : "…"}</b>{" "}
            <span style={S.muted}>{solomonToday.length} demo{solomonToday.length === 1 ? "" : "s"}</span>
          </div>
          {solomonToday.map((c) => (
            <DemoCard
              key={`today-${c.sourceKey}`}
              card={c}
              mode="today"
              now={now}
              onAction={patchItem}
              onNoShow={noShowToReschedule}
              onOpenChat={openChat}
              resetKey={conversationKey}
              loggedBy="solomon"
            />
          ))}
          {solomonToday.length === 0 && (
            <div style={{ ...S.muted, padding: 8 }}>No Solomon demos today.</div>
          )}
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
          {hasCustomOrder(todaySaved) && today && (
            <button
              style={{ ...S.btn, minHeight: 24, padding: "1px 8px", fontSize: 11, marginBottom: 4 }}
              onClick={() => writeSavedOrder("today", today.day, null)}
            >
              Reset order
            </button>
          )}
          <SortableList
            items={orderedToday}
            onReorder={(from, to) =>
              today &&
              persistReorder(
                "today",
                today.day,
                mergeCustomOrder(todaySaved, today.items, today.items).map((c) => c.sourceKey),
                from,
                to
              )
            }
            renderItem={(c, grip) => (
              <DemoCard
                card={c}
                mode="today"
                now={now}
                onAction={patchItem}
                onNoShow={noShowToReschedule}
                onOpenChat={openChat}
                dragHandle={grip}
                resetKey={conversationKey}
              />
            )}
          />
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
          {hasCustomOrder(reschedSaved) && resched && (
            <button
              style={{ ...S.btn, minHeight: 24, padding: "1px 8px", fontSize: 11, marginBottom: 4 }}
              onClick={() => writeSavedOrder("reschedules", resched.day, null)}
            >
              Reset order
            </button>
          )}
          <SortableList
            items={orderedResched}
            onReorder={(from, to) =>
              resched &&
              persistReorder(
                "reschedules",
                resched.day,
                mergeCustomOrder(reschedSaved, resched.open, resched.open).map((c) => c.sourceKey),
                from,
                to
              )
            }
            renderItem={(item, grip) => (
              <RescheduleCard
                item={item}
                now={now}
                onAction={patchItem}
                onOpenChat={openChat}
                dragHandle={grip}
                resetKey={conversationKey}
              />
            )}
          />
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

function CopySolomonLink({ api }: { api: Api }) {
  const [msg, setMsg] = useState<string | null>(null);
  const [fallback, setFallback] = useState<string | null>(null);

  const copy = async () => {
    setMsg(null);
    setFallback(null);
    try {
      const data = await api<{ url: string }>("/api/missive-sidebar/solomon-link");
      const url = data.url;
      try {
        missiveCopy(url);
        setMsg("Copied Solomon's link.");
      } catch {
        setFallback(url);
      }
      try {
        await navigator.clipboard?.writeText(url);
      } catch {
        setFallback(url);
      }
      if (!navigator.clipboard) setFallback(url);
    } catch {
      setMsg("Could not get Solomon's link.");
    }
  };

  return (
    <div style={{ marginTop: 6 }}>
      <button style={S.btn} onClick={() => void copy()}>
        Copy Solomon&apos;s link
      </button>
      {msg && <div style={{ ...S.muted, marginTop: 4 }}>{msg}</div>}
      {fallback && (
        <input
          readOnly
          value={fallback}
          onFocus={(e) => e.currentTarget.select()}
          style={{ ...S.input, marginTop: 4 }}
          aria-label="Solomon's private confirms link"
        />
      )}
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
