"use client";

// Pointer-based row reordering for the 320px Missive iframe. HTML5 drag-and-drop
// is unreliable inside iframes; pointer capture keeps the gesture on the grip
// handle so Call / Open Chat / expand stay clickable.

import {
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";

export function DragGrip({
  onPointerDown,
}: {
  onPointerDown: (e: ReactPointerEvent<HTMLButtonElement>) => void;
}) {
  return (
    <button
      type="button"
      className="missive-drag-grip"
      title="Drag to reorder"
      aria-label="Drag to reorder"
      onPointerDown={onPointerDown}
      onClick={(e) => e.stopPropagation()}
      style={{
        flex: "0 0 16px",
        width: 16,
        minHeight: 28,
        padding: 0,
        border: "none",
        background: "transparent",
        color: "var(--missive-text-color-d)",
        cursor: "grab",
        fontSize: 12,
        lineHeight: "28px",
        touchAction: "none",
      }}
    >
      ⋮⋮
    </button>
  );
}

export function SortableList<T extends { sourceKey: string }>({
  items,
  onReorder,
  renderItem,
}: {
  items: T[];
  onReorder: (fromKey: string, toKey: string) => void;
  renderItem: (item: T, grip: ReactNode, dragging: boolean) => ReactNode;
}) {
  const [dragKey, setDragKey] = useState<string | null>(null);
  const [overKey, setOverKey] = useState<string | null>(null);
  const dragKeyRef = useRef<string | null>(null);
  const overKeyRef = useRef<string | null>(null);
  const onReorderRef = useRef(onReorder);
  onReorderRef.current = onReorder;

  const keyFromPoint = (x: number, y: number): string | null => {
    const el = document.elementFromPoint(x, y);
    const row = el?.closest("[data-sort-key]") as HTMLElement | null;
    return row?.dataset.sortKey ?? null;
  };

  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      if (!dragKeyRef.current) return;
      const next = keyFromPoint(e.clientX, e.clientY);
      if (next) {
        overKeyRef.current = next;
        setOverKey(next);
      }
    };
    const onUp = (e: PointerEvent) => {
      const from = dragKeyRef.current;
      if (!from) return;
      const to = keyFromPoint(e.clientX, e.clientY) || overKeyRef.current;
      dragKeyRef.current = null;
      overKeyRef.current = null;
      setDragKey(null);
      setOverKey(null);
      if (from && to && from !== to) onReorderRef.current(from, to);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
    };
  }, []);

  const startDrag = (key: string, e: ReactPointerEvent<HTMLButtonElement>) => {
    e.preventDefault();
    e.stopPropagation();
    dragKeyRef.current = key;
    overKeyRef.current = key;
    setDragKey(key);
    setOverKey(key);
  };

  return (
    <div>
      {items.map((item) => {
        const dragging = dragKey === item.sourceKey;
        const over = overKey === item.sourceKey && dragKey && dragKey !== item.sourceKey;
        const grip = <DragGrip onPointerDown={(e) => startDrag(item.sourceKey, e)} />;
        return (
          <div
            key={item.sourceKey}
            data-sort-key={item.sourceKey}
            style={{
              opacity: dragging ? 0.55 : 1,
              outline: over ? "1px solid var(--missive-blue-color)" : undefined,
              transition: "opacity 120ms ease, outline-color 120ms ease",
            }}
          >
            {renderItem(item, grip, dragging)}
          </div>
        );
      })}
    </div>
  );
}
