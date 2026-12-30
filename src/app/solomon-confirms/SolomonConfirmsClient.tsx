"use client";

// Standalone Solomon confirms page. Auth is the #auth= fragment, exchanged
// once and kept in localStorage so reload/bookmark of the copied link works.
// Reads and writes the same DemoCoordinatorItem rows as Mia's sidebar.

import { useCallback, useEffect, useRef, useState } from "react";
import type { SidebarDemoCard } from "@/lib/demo-coordinator/sidebar-data";
import type { CallOutcome } from "@/lib/demo-coordinator/call-log";
import {
  splitSolomonToday,
  splitSolomonTomorrow,
  updatedAgoLabel,
} from "@/lib/demo-coordinator/solomon-list";

const ET = "America/New_York";
const TOKEN_KEY = "solomon_confirms_link";
const JWT_KEY = "solomon_confirms_jwt";

const OUTCOMES: Array<{ id: CallOutcome; label: string }> = [
  { id: "confirmed", label: "Confirmed" },
  { id: "vm", label: "VM" },
  { id: "no_answer", label: "No answer" },
  { id: "call_back", label: "Call back" },
  { id: "reschedule", label: "Reschedule" },
  { id: "cancelled", label: "Canceled" },
  { id: "wrong_number", label: "Wrong #" },
];

interface Payload {
  today: { day: string; items: SidebarDemoCard[]; liveSyncError?: string | null };
  next: { day: string; items: SidebarDemoCard[]; liveSyncError?: string | null };
  fetchedAt?: string;
}

function fmtTime(iso: string | null): string {
  if (!iso) return "—";
  return new Intl.DateTimeFormat("en-US", {
    timeZone: ET,
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(iso));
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

export function SolomonConfirmsClient() {
  const [phase, setPhase] = useState<"loading" | "ready" | "denied" | "off">("loading");
  const [jwt, setJwt] = useState<string | null>(null);
  const [data, setData] = useState<Payload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadingList, setLoadingList] = useState(false);
  const [fetchedAt, setFetchedAt] = useState<number | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const jwtRef = useRef<string | null>(null);
  const renewing = useRef<Promise<string | null> | null>(null);

  const rememberJwt = useCallback((next: string | null) => {
    jwtRef.current = next;
    setJwt(next);
    if (next) localStorage.setItem(JWT_KEY, next);
    else localStorage.removeItem(JWT_KEY);
  }, []);

  const exchangeStoredToken = useCallback(async (): Promise<"ok" | "off" | "denied" | "retry"> => {
    const storedToken = localStorage.getItem(TOKEN_KEY);
    if (!storedToken) return "denied";
    try {
      const res = await fetch("/api/solomon-confirms/session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ auth: storedToken }),
        cache: "no-store",
      });
      if (res.status === 403) return "off";
      if (!res.ok) return res.status === 401 ? "denied" : "retry";
      const body = (await res.json()) as { jwt: string };
      rememberJwt(body.jwt);
      return "ok";
    } catch {
      return "retry";
    }
  }, [rememberJwt]);

  const renewSession = useCallback(async (): Promise<string | null> => {
    if (renewing.current) return renewing.current;
    renewing.current = (async () => {
      const result = await exchangeStoredToken();
      if (result === "off") {
        setPhase("off");
        return null;
      }
      if (result === "ok") return jwtRef.current;
      return null;
    })().finally(() => {
      renewing.current = null;
    });
    return renewing.current;
  }, [exchangeStoredToken]);

  const boot = useCallback(async () => {
    setPhase("loading");
    let frag: string | null = null;
    try {
      const hash = window.location.hash;
      if (hash.startsWith("#auth=")) frag = decodeURIComponent(hash.slice("#auth=".length));
      if (frag) {
        localStorage.setItem(TOKEN_KEY, frag);
        window.history.replaceState(null, "", "/solomon-confirms");
      }
    } catch {
      frag = null;
    }
    const result = await exchangeStoredToken();
    if (result === "off") {
      setPhase("off");
      return;
    }
    if (result === "ok") {
      setPhase("ready");
      return;
    }
    const cached = localStorage.getItem(JWT_KEY);
    if (cached && result === "retry") {
      rememberJwt(cached);
      setPhase("ready");
      return;
    }
    setPhase("denied");
  }, [exchangeStoredToken, rememberJwt]);

  useEffect(() => {
    void boot();
  }, [boot]);

  const load = useCallback(async () => {
    const token = jwtRef.current;
    if (!token) return;
    setLoadingList(true);
    try {
      const fetchDemos = (bearer: string) =>
        fetch("/api/solomon-confirms/demos", {
          headers: { Authorization: `Bearer ${bearer}` },
          cache: "no-store",
        });
      let res = await fetchDemos(token);
      if (res.status === 401) {
        const renewed = await renewSession();
        if (!renewed) {
          rememberJwt(null);
          setPhase("denied");
          return;
        }
        res = await fetchDemos(renewed);
      }
      if (res.status === 401) {
        rememberJwt(null);
        setPhase("denied");
        return;
      }
      if (res.status === 403) {
        setPhase("off");
        return;
      }
      if (!res.ok) {
        setError("Could not load your confirms. The list below may be out of date.");
        return;
      }
      const payload = (await res.json()) as Payload;
      setData(payload);
      setFetchedAt(Date.now());
      setError(null);
    } catch {
      setError("Could not load your confirms. The list below may be out of date.");
    } finally {
      setLoadingList(false);
    }
  }, [rememberJwt, renewSession]);

  useEffect(() => {
    if (phase !== "ready") return;
    void load();
    const poll = setInterval(() => void load(), 20_000);
    const tick = setInterval(() => setNowMs(Date.now()), 15_000);
    const onFocus = () => void load();
    const onVis = () => {
      if (document.visibilityState === "visible") void load();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearInterval(poll);
      clearInterval(tick);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [phase, load]);

  const patch = useCallback(
    async (itemId: string, body: Record<string, unknown>) => {
      const send = (bearer: string) =>
        fetch(`/api/solomon-confirms/items/${itemId}`, {
          method: "PATCH",
          headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json" },
          body: JSON.stringify(body),
          cache: "no-store",
        });
      const token = jwtRef.current;
      if (!token) return;
      let res = await send(token);
      if (res.status === 401) {
        const renewed = await renewSession();
        if (!renewed) {
          rememberJwt(null);
          setPhase("denied");
          return;
        }
        res = await send(renewed);
      }
      if (res.status === 409) {
        setError("This demo was updated in the other view. Reloaded the latest.");
      }
      await load();
    },
    [load, rememberJwt, renewSession]
  );

  if (phase === "loading") return <Shell>Loading your confirms…</Shell>;
  if (phase === "off") return <Shell>This confirms link is turned off.</Shell>;
  if (phase === "denied" || !jwt) {
    return <Shell>This private link is missing or no longer valid. Ask Colin for a new one.</Shell>;
  }

  const tomorrow = data ? splitSolomonTomorrow(data.next.items) : null;
  const today = data ? splitSolomonToday(data.today.items, new Date(nowMs)) : null;
  const syncError = data?.today.liveSyncError || data?.next.liveSyncError || null;
  const syncNote = !syncError
    ? null
    : syncError === "live_sync_slow"
      ? "Showing the saved list. Calendar refresh is slow, so tap Refresh in a moment."
      : "Showing the saved list. Calendar refresh failed, so tap Refresh in a moment.";

  return (
    <div style={page}>
      <h1 style={{ fontSize: 20, margin: "0 0 4px" }}>Your confirmation calls</h1>
      <p style={muted}>Next demo day first. This list stays in sync with the coordinator sidebar.</p>
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 10 }}>
        <span style={muted}>
          {loadingList && !data
            ? "Loading…"
            : fetchedAt
              ? updatedAgoLabel(fetchedAt, nowMs)
              : "Not updated yet"}
        </span>
        <button type="button" style={actionBtn} onClick={() => void load()} disabled={loadingList}>
          {loadingList ? "Refreshing…" : "Refresh"}
        </button>
      </div>
      {error && <div style={banner}>{error}</div>}
      {syncNote && !error && <div style={banner}>{syncNote}</div>}
      {!data && loadingList && <div style={{ ...muted, marginTop: 16 }}>Loading your confirms…</div>}
      {!data && !loadingList && error && (
        <div style={{ marginTop: 16 }}>
          <button type="button" style={actionBtn} onClick={() => void load()}>
            Try again
          </button>
        </div>
      )}
      {data && tomorrow && today && (
        <>
          <Section
            title={`Next demo day · ${dayHeading(data.next.day)}`}
            items={tomorrow.active}
            empty="No calls on the next demo day yet."
            onPatch={patch}
          />
          {tomorrow.cancelled.length > 0 && (
            <Collapsed title={`Cancelled on the next demo day · ${tomorrow.cancelled.length}`} items={tomorrow.cancelled} onPatch={patch} />
          )}
          <Section
            title={`Still today · ${dayHeading(data.today.day)}`}
            items={today.upcoming}
            empty="No more calls left today."
            onPatch={patch}
          />
          {today.earlier.length > 0 && (
            <Collapsed title={`Earlier today · ${today.earlier.length}`} items={today.earlier} onPatch={patch} />
          )}
          {today.cancelled.length > 0 && (
            <Collapsed title={`Cancelled today · ${today.cancelled.length}`} items={today.cancelled} onPatch={patch} />
          )}
        </>
      )}
    </div>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return <div style={page}>{children}</div>;
}

function Section({
  title,
  items,
  empty,
  onPatch,
}: {
  title: string;
  items: SidebarDemoCard[];
  empty: string;
  onPatch: (itemId: string, body: Record<string, unknown>) => Promise<void>;
}) {
  return (
    <section style={{ marginTop: 16 }}>
      <h2 style={{ fontSize: 15, margin: "0 0 8px" }}>{title}</h2>
      {items.length === 0 && <div style={muted}>{empty}</div>}
      {items.map((card) => (
        <DemoRow key={card.sourceKey} card={card} onPatch={onPatch} />
      ))}
    </section>
  );
}

function Collapsed({
  title,
  items,
  onPatch,
}: {
  title: string;
  items: SidebarDemoCard[];
  onPatch: (itemId: string, body: Record<string, unknown>) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  return (
    <section style={{ marginTop: 12 }}>
      <button type="button" onClick={() => setOpen(!open)} style={{ ...rowBtn, color: "#6b7280" }}>
        <span style={{ fontSize: 13 }}>{open ? "Hide" : "Show"} {title}</span>
      </button>
      {open &&
        items.map((card) => (
          <div key={card.sourceKey} style={{ opacity: 0.7 }}>
            <DemoRow card={card} onPatch={onPatch} />
          </div>
        ))}
    </section>
  );
}

function DemoRow({
  card,
  onPatch,
}: {
  card: SidebarDemoCard;
  onPatch: (itemId: string, body: Record<string, unknown>) => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const phone = fmtPhone(card.prospectPhone);
  const tel = telHref(card.prospectPhone);
  const confirmed = card.confirmStatus === "confirmed";
  return (
    <div style={{ ...cardStyle, opacity: confirmed ? 0.75 : 1 }}>
      <button type="button" onClick={() => setOpen(!open)} style={rowBtn}>
        <div style={{ flex: 1, minWidth: 0, textAlign: "left" }}>
          <div style={{ fontWeight: 700 }}>{card.prospectName}</div>
          <div style={muted}>
            {fmtTime(card.demoDate)} ET
            {card.closerName ? ` · ${card.closerName}` : ""}
            {confirmed ? " · confirmed" : ""}
          </div>
        </div>
        <span style={muted}>{card.callAttempts}/3</span>
      </button>
      {tel && (
        <a href={tel} style={actionBtn}>
          Call {phone}
        </a>
      )}
      {open && (
        <div style={{ marginTop: 8 }}>
          {card.listingAddress && <div style={{ fontWeight: 600, marginBottom: 6 }}>{card.listingAddress}</div>}
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {tel && phone && (
              <button
                type="button"
                style={actionBtn}
                onClick={() => void navigator.clipboard?.writeText(`+1${String(card.prospectPhone).replace(/\D/g, "").slice(-10)}`)}
              >
                Copy phone
              </button>
            )}
            {card.itemId && !confirmed && (
              <button
                type="button"
                style={{ ...actionBtn, color: "#15803d" }}
                onClick={() => void onPatch(card.itemId!, { confirmStatus: "confirmed", confirmSource: "sidebar" })}
              >
                Mark Confirmed
              </button>
            )}
            {card.itemId && confirmed && (
              <button
                type="button"
                style={actionBtn}
                onClick={() => void onPatch(card.itemId!, { confirmStatus: "pending", confirmSource: "sidebar" })}
              >
                Undo confirmed
              </button>
            )}
          </div>
          {card.itemId && card.callAttempts < 3 && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
              {OUTCOMES.map((o) => (
                <button
                  key={o.id}
                  type="button"
                  style={actionBtn}
                  onClick={() => void onPatch(card.itemId!, { action: "logCall", outcome: o.id })}
                >
                  {o.label}
                </button>
              ))}
            </div>
          )}
          {card.callLog.length > 0 && (
            <div style={{ ...muted, marginTop: 6 }}>
              {card.callLog.map((e) => `${e.n}. ${e.outcome}${e.by === "solomon" ? " · you" : ""}`).join(" · ")}
            </div>
          )}
          <Notes card={card} onPatch={onPatch} />
        </div>
      )}
    </div>
  );
}

function Notes({
  card,
  onPatch,
}: {
  card: SidebarDemoCard;
  onPatch: (itemId: string, body: Record<string, unknown>) => Promise<void>;
}) {
  const [value, setValue] = useState(card.notes ?? "");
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
    await onPatch(card.itemId, {
      notes: latest.current,
      expectedNotes: expected.current,
    });
    expected.current = latest.current;
    setDirty(false);
  }, [card.itemId, onPatch]);

  if (!card.itemId) return null;
  return (
    <textarea
      value={value}
      placeholder="Notes…"
      rows={2}
      style={{ ...input, marginTop: 8 }}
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
  );
}

const page: React.CSSProperties = {
  maxWidth: 560,
  margin: "0 auto",
  padding: "16px 14px 40px",
  fontFamily: "system-ui, sans-serif",
  fontSize: 15,
  lineHeight: 1.4,
  color: "#1f2933",
  background: "#f7f7f5",
  minHeight: "100vh",
};
const muted: React.CSSProperties = { color: "#6b7280", fontSize: 13 };
const banner: React.CSSProperties = {
  marginTop: 10,
  padding: 8,
  borderRadius: 8,
  background: "#fff7ed",
  color: "#9a3412",
  fontSize: 13,
};
const cardStyle: React.CSSProperties = {
  background: "#fff",
  border: "1px solid #e5e7eb",
  borderRadius: 10,
  padding: 10,
  marginBottom: 8,
};
const rowBtn: React.CSSProperties = {
  display: "flex",
  width: "100%",
  gap: 8,
  alignItems: "flex-start",
  background: "none",
  border: "none",
  padding: 0,
  cursor: "pointer",
};
const actionBtn: React.CSSProperties = {
  display: "inline-flex",
  alignItems: "center",
  minHeight: 40,
  padding: "6px 10px",
  borderRadius: 8,
  border: "1px solid #d1d5db",
  background: "#f9fafb",
  color: "#111827",
  textDecoration: "none",
  fontSize: 14,
  cursor: "pointer",
};
const input: React.CSSProperties = {
  width: "100%",
  fontSize: 14,
  padding: 8,
  borderRadius: 8,
  border: "1px solid #d1d5db",
};
