"use client";

// Standalone Solomon confirms page. Auth is the #auth= fragment, exchanged
// once and kept in localStorage so reload/bookmark of the copied link works.
// Reads and writes the same DemoCoordinatorItem rows as Mia's sidebar.

import { useCallback, useEffect, useRef, useState } from "react";
import type { SidebarDemoCard } from "@/lib/demo-coordinator/sidebar-data";
import type { CallOutcome } from "@/lib/demo-coordinator/call-log";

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
  today: { day: string; items: SidebarDemoCard[] };
  next: { day: string; items: SidebarDemoCard[] };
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
    const storedToken = frag || localStorage.getItem(TOKEN_KEY);
    if (storedToken) {
      try {
        const res = await fetch("/api/solomon-confirms/session", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ auth: storedToken }),
        });
        if (res.status === 403) {
          setPhase("off");
          return;
        }
        if (res.ok) {
          const body = (await res.json()) as { jwt: string };
          localStorage.setItem(JWT_KEY, body.jwt);
          setJwt(body.jwt);
          setPhase("ready");
          return;
        }
      } catch {
        // fall through
      }
    }
    const cached = localStorage.getItem(JWT_KEY);
    if (cached) {
      setJwt(cached);
      setPhase("ready");
      return;
    }
    setPhase("denied");
  }, []);

  useEffect(() => {
    void boot();
  }, [boot]);

  const load = useCallback(async () => {
    if (!jwt) return;
    try {
      const res = await fetch("/api/solomon-confirms/demos", {
        headers: { Authorization: `Bearer ${jwt}` },
      });
      if (res.status === 401) {
        localStorage.removeItem(JWT_KEY);
        setPhase("denied");
        return;
      }
      if (res.status === 403) {
        setPhase("off");
        return;
      }
      if (!res.ok) {
        setError("Could not load your confirms.");
        return;
      }
      setData((await res.json()) as Payload);
      setError(null);
    } catch {
      setError("Could not load your confirms.");
    }
  }, [jwt]);

  useEffect(() => {
    if (phase !== "ready") return;
    void load();
    const poll = setInterval(() => void load(), 20_000);
    const onFocus = () => void load();
    const onVis = () => {
      if (document.visibilityState === "visible") void load();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearInterval(poll);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [phase, load]);

  const patch = useCallback(
    async (itemId: string, body: Record<string, unknown>) => {
      if (!jwt) return;
      const res = await fetch(`/api/solomon-confirms/items/${itemId}`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${jwt}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (res.status === 409) {
        setError("This demo was updated in the other view. Reloaded the latest.");
      }
      await load();
    },
    [jwt, load]
  );

  if (phase === "loading") return <Shell>Loading…</Shell>;
  if (phase === "off") return <Shell>This confirms link is turned off.</Shell>;
  if (phase === "denied" || !jwt) {
    return <Shell>This private link is missing or no longer valid. Ask Colin for a new one.</Shell>;
  }

  return (
    <div style={page}>
      <h1 style={{ fontSize: 20, margin: "0 0 4px" }}>Your confirmation calls</h1>
      <p style={muted}>Today and the next demo day. This list stays in sync with the coordinator sidebar.</p>
      {error && <div style={banner}>{error}</div>}
      <Section title={`Today · ${data ? dayHeading(data.today.day) : "…"}`} items={data?.today.items ?? []} onPatch={patch} />
      <Section title={`Next demo day · ${data ? dayHeading(data.next.day) : "…"}`} items={data?.next.items ?? []} onPatch={patch} />
    </div>
  );
}

function Shell({ children }: { children: React.ReactNode }) {
  return <div style={page}>{children}</div>;
}

function Section({
  title,
  items,
  onPatch,
}: {
  title: string;
  items: SidebarDemoCard[];
  onPatch: (itemId: string, body: Record<string, unknown>) => Promise<void>;
}) {
  return (
    <section style={{ marginTop: 16 }}>
      <h2 style={{ fontSize: 15, margin: "0 0 8px" }}>{title}</h2>
      {items.length === 0 && <div style={muted}>None right now.</div>}
      {items.map((card) => (
        <DemoRow key={card.sourceKey} card={card} onPatch={onPatch} />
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
