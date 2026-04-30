/**
 * Workspace-header chip exposing the cosine similarity threshold (0.5–1.0
 * over DINOv2 frame embeddings) used by every scene-matching surface in
 * the workspace: master-timeline marks, Scenes list, suggested-scene banner,
 * inspectors, Mark mode's SceneMatchStrip, Compose's draft-from-scene.
 *
 * Lives in the header so it's reachable no matter which mode/tab the
 * investigator is on — primary control for "loose vs strict" scene matching.
 * Visibility is gated by the parent (`WorkspaceLayout`); the chip's *value*
 * stays global even when the chip is hidden.
 *
 * Local draft → 200 ms debounce before committing to the store, so a slider
 * drag from 0.5→1.0 doesn't fire 50 backend re-fetches.
 */
import { useEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";

import {
  MAX_THRESHOLD,
  MIN_THRESHOLD,
  useCaseBoardSelection,
} from "@/store/caseBoardSelection";
import { cn } from "@/lib/cn";

function thresholdLabel(value: number): string {
  if (value >= 0.95) return "tight";
  if (value >= 0.85) return "balanced";
  if (value >= 0.7) return "loose";
  return "very loose";
}

function formatSim(value: number): string {
  return value.toFixed(2);
}

export function ThresholdChip() {
  const value = useCaseBoardSelection((s) => s.threshold);
  const setStoreValue = useCaseBoardSelection((s) => s.setThreshold);

  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(value);
  useEffect(() => {
    setDraft(value);
  }, [value]);
  useEffect(() => {
    if (draft === value) return;
    const id = window.setTimeout(() => setStoreValue(draft), 200);
    return () => window.clearTimeout(id);
  }, [draft, value, setStoreValue]);

  const popoverRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!open) return;
    function onClick(e: MouseEvent) {
      if (!popoverRef.current) return;
      if (popoverRef.current.contains(e.target as Node)) return;
      setOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setOpen(false);
    }
    window.addEventListener("mousedown", onClick);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", onClick);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  return (
    <div className="relative" ref={popoverRef}>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className={cn(
          "inline-flex items-center gap-1.5 h-7 px-2.5 rounded",
          "text-prose-xs text-ink-secondary hover:text-ink-primary",
          "border border-border bg-card/40 hover:bg-card transition-colors",
        )}
        aria-label="Scene-match similarity threshold"
        aria-expanded={open}
      >
        <span className="uppercase tracking-wider text-[10px] text-ink-tertiary">
          scene match
        </span>
        <span className="font-tabular text-ink-primary">
          {thresholdLabel(value)}
        </span>
        <span className="font-tabular text-ink-tertiary">≥{formatSim(value)}</span>
        <ChevronDown size={11} className="text-ink-tertiary" />
      </button>
      {open && (
        <div
          className={cn(
            "absolute right-0 mt-1.5 w-72 z-30 rounded-md",
            "border border-border bg-panel shadow-lg p-3",
          )}
        >
          <div className="text-prose-xs text-ink-primary font-medium">
            Scene-match similarity
          </div>
          <p className="text-prose-xs text-ink-tertiary mt-1">
            How visually similar two shots need to be to count as the same
            scene. Loosen to surface more cross-camera matches; tighten to
            keep only the strongest.
          </p>
          <div className="mt-3 flex items-center gap-2">
            <span className="text-prose-xs text-ink-tertiary uppercase tracking-wider text-[10px]">
              loose
            </span>
            <input
              type="range"
              min={MIN_THRESHOLD}
              max={MAX_THRESHOLD}
              step={0.01}
              value={draft}
              onChange={(e) => setDraft(Number(e.target.value))}
              className="flex-1 accent-accent"
              aria-label="Scene-match similarity threshold"
            />
            <span className="text-prose-xs text-ink-tertiary uppercase tracking-wider text-[10px]">
              tight
            </span>
          </div>
          <div className="mt-1.5 flex items-baseline justify-between text-prose-xs">
            <span className="text-ink-tertiary">{thresholdLabel(draft)}</span>
            <span className="font-tabular text-ink-secondary">
              ≥{formatSim(draft)}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
