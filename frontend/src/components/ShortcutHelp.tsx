/**
 * Modal listing every keyboard shortcut in the video review surface,
 * organized by group. Triggered by ``?`` (Shift+/). The same content also
 * lives as a single source of truth used by the timeline status strip.
 *
 * Closes the discoverability gap that CLAUDE.md called out as deferred.
 */
import { Modal } from "./Modal";

interface ShortcutHelpProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

interface ShortcutGroup {
  title: string;
  shortcuts: Array<{ keys: string[]; label: string }>;
}

export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
  {
    title: "Transport",
    shortcuts: [
      { keys: ["Space"], label: "Play / pause" },
      { keys: ["J"], label: "Reverse / step back" },
      { keys: ["K"], label: "Pause" },
      { keys: ["L"], label: "Play forward (repeat = faster)" },
      { keys: [","], label: "Frame back" },
      { keys: ["."], label: "Frame forward" },
      { keys: ["←", "→"], label: "Step ±1 second" },
      { keys: ["Shift", "←", "→"], label: "Step ±10 seconds" },
    ],
  },
  {
    title: "Markers",
    shortcuts: [
      { keys: ["M"], label: "Drop point marker at playhead" },
      { keys: ["I"], label: "Set segment in-point" },
      { keys: ["O"], label: "Set segment out-point (creates segment)" },
      { keys: ["Esc"], label: "Cancel pending in / deselect marker" },
      { keys: ["Del"], label: "Delete selected marker" },
    ],
  },
  {
    title: "Navigation",
    shortcuts: [
      { keys: ["N"], label: "Jump to next marker" },
      { keys: ["P"], label: "Jump to previous marker" },
      { keys: ["]"], label: "Jump to next audio spike" },
      { keys: ["["], label: "Jump to previous audio spike" },
    ],
  },
  {
    title: "Search",
    shortcuts: [
      {
        keys: ["F"],
        label: "Search a region — drag a rectangle on the current frame",
      },
      {
        keys: ["Shift", "F"],
        label: "Find this frame across all incidents (phash + embedding)",
      },
    ],
  },
  {
    title: "Sync timeline",
    shortcuts: [
      { keys: ["click", "click"], label: "Click a marker on each lane to snap" },
      { keys: ["←", "→"], label: "Nudge selected lane ±1 frame" },
      { keys: ["Shift", "←", "→"], label: "Nudge ±10 frames" },
      { keys: ["Alt", "←", "→"], label: "Nudge ±1 second" },
      { keys: ["Esc"], label: "Cancel snap candidate" },
    ],
  },
  {
    title: "Assembly editor",
    shortcuts: [
      { keys: ["←", "→"], label: "Move selected clip ±1 frame" },
      { keys: ["Shift", "←", "→"], label: "±10 frames" },
      { keys: ["Alt", "←", "→"], label: "±1 second" },
      { keys: ["↑", "↓"], label: "Move clip to track above / below" },
      { keys: ["Del"], label: "Remove selected clip" },
      { keys: ["Esc"], label: "Deselect" },
    ],
  },
  {
    title: "Help",
    shortcuts: [
      { keys: ["?"], label: "Show this shortcut overlay" },
    ],
  },
] as const;

export function ShortcutHelp({ open, onOpenChange }: ShortcutHelpProps) {
  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="Keyboard shortcuts"
      description="Investigators triage faster from the keyboard. Esc closes."
      className="w-[640px]"
    >
      <div className="grid grid-cols-2 gap-x-6 gap-y-4">
        {SHORTCUT_GROUPS.map((group) => (
          <section key={group.title}>
            <h3 className="text-xs uppercase tracking-wider text-ink-tertiary mb-2">
              {group.title}
            </h3>
            <ul className="space-y-1.5">
              {group.shortcuts.map((sc, i) => (
                <li key={i} className="flex items-center gap-2 text-sm">
                  <span className="flex gap-1 shrink-0">
                    {sc.keys.map((k, j) => (
                      <kbd
                        key={j}
                        className="inline-flex items-center justify-center min-w-[22px] h-[22px] px-1.5 bg-card border border-border rounded text-[11px] font-mono"
                      >
                        {k}
                      </kbd>
                    ))}
                  </span>
                  <span className="text-ink-secondary">{sc.label}</span>
                </li>
              ))}
            </ul>
          </section>
        ))}
      </div>
    </Modal>
  );
}
