"use client";

// JS error boundary for the Missive iframe — a crash shows a Retry card
// instead of a blank 320px strip.

export default function MissiveSidebarError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <div style={{ padding: 16, fontSize: 13 }}>
      <div style={{ fontWeight: 600, marginBottom: 6 }}>Something broke</div>
      <div style={{ opacity: 0.7, marginBottom: 12, wordBreak: "break-word" }}>
        {error?.message || "Unexpected error"}
      </div>
      <button
        onClick={() => reset()}
        style={{
          minHeight: 32,
          padding: "6px 14px",
          borderRadius: 6,
          border: "1px solid rgba(128,128,128,0.4)",
          cursor: "pointer",
        }}
      >
        Retry
      </button>
    </div>
  );
}
