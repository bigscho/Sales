"use client";

// JS error boundary for the Missive iframe — a crash shows a Retry card
// instead of a blank 320px strip. Colors come from Missive theme tokens so
// this card stays readable in both light and night mode.

export default function MissiveSidebarError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <div
      className="missive-sidebar"
      style={{
        padding: 16,
        fontSize: 13,
        color: "var(--missive-text-color-a)",
        background: "var(--missive-background-color)",
      }}
    >
      <div style={{ fontWeight: 600, marginBottom: 6 }}>Something broke</div>
      <div
        style={{
          color: "var(--missive-text-color-c)",
          marginBottom: 12,
          wordBreak: "break-word",
        }}
      >
        {error?.message || "Unexpected error"}
      </div>
      <button
        onClick={() => reset()}
        style={{
          minHeight: 32,
          padding: "6px 14px",
          borderRadius: 6,
          border: "1px solid var(--missive-light-border-color)",
          background: "var(--missive-light-active-color)",
          color: "var(--missive-text-color-a)",
          cursor: "pointer",
        }}
      >
        Retry
      </button>
    </div>
  );
}
