/**
 * Vision-acceleration status panel for the Settings page.
 *
 * The user is on Apple Silicon — vision inference runs ~5-10× faster on
 * MPS via the host worker than on the in-container CPU fallback. This
 * panel makes the difference visible: green dot when the host worker is
 * heart-beating, amber when it isn't, with the exact one-liner to enable
 * it tucked into a click-to-reveal block.
 *
 * No live commands run from the UI — the install touches the user's
 * shell (launchd, ~/.video-explorer/vision-venv) and is the operator's
 * call. Click-to-copy on the command keeps the friction low.
 */
import { useState } from "react";
import { CheckCircle2, ChevronDown, ChevronRight, Copy, AlertTriangle } from "lucide-react";

import { useVisionStatus } from "@/lib/queries";
import { cn } from "@/lib/cn";

const INSTALL_CMD = "make install-vision-worker";

export function VisionAccelerationSection() {
  const { data, isLoading } = useVisionStatus();
  const [showHowTo, setShowHowTo] = useState(false);
  const [copied, setCopied] = useState(false);

  const active = Boolean(data?.active);

  return (
    <section className="mb-8 border border-border rounded-md bg-panel p-4">
      <div className="flex items-baseline justify-between mb-3">
        <h2 className="text-sm font-medium uppercase tracking-wider text-ink-secondary">
          Vision acceleration
        </h2>
        <span className="text-xs text-ink-tertiary">
          Object detection + visual embedding for crop search and re-ID.
        </span>
      </div>

      <div className="flex items-start gap-3">
        <span
          className={cn(
            "w-2.5 h-2.5 rounded-full mt-1.5 shrink-0",
            isLoading
              ? "bg-status-pending/40"
              : active
                ? "bg-status-ready"
                : "bg-amber-500",
          )}
          aria-hidden
        />
        <div className="flex-1 min-w-0">
          {isLoading ? (
            <p className="text-sm text-ink-tertiary">Checking…</p>
          ) : active ? (
            <ActiveDescription
              encoder={data?.encoder ?? null}
              detector={data?.detector ?? null}
              device={data?.device ?? null}
              host={data?.host ?? null}
              pid={data?.pid ?? null}
              secondsSinceSeen={data?.seconds_since_seen ?? null}
            />
          ) : (
            <InactiveDescription
              secondsSinceSeen={data?.seconds_since_seen ?? null}
            />
          )}
        </div>
      </div>

      {!isLoading && !active && (
        <div className="mt-3 border-t border-border pt-3">
          <button
            type="button"
            onClick={() => setShowHowTo((s) => !s)}
            className="text-prose-xs text-ink-secondary hover:text-ink-primary inline-flex items-center gap-1"
          >
            {showHowTo ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            How do I enable it?
          </button>
          {showHowTo && (
            <div className="mt-2 text-prose-xs text-ink-secondary space-y-2">
              <p>
                On Apple Silicon, run this in a terminal from the project root:
              </p>
              <div className="flex items-center gap-2 bg-bg-base border border-border rounded px-2 py-1.5 font-mono text-xs">
                <code className="flex-1 select-all">{INSTALL_CMD}</code>
                <button
                  type="button"
                  onClick={async () => {
                    try {
                      await navigator.clipboard.writeText(INSTALL_CMD);
                      setCopied(true);
                      window.setTimeout(() => setCopied(false), 1500);
                    } catch {
                      /* clipboard unavailable — that's fine */
                    }
                  }}
                  className="text-ink-tertiary hover:text-ink-primary inline-flex items-center gap-1 text-[10px] uppercase tracking-wider"
                  aria-label="Copy command"
                >
                  <Copy size={10} />
                  {copied ? "copied" : "copy"}
                </button>
              </div>
              <p>
                The script provisions a Python venv at
                {" "}
                <code className="font-mono">~/.video-explorer/vision-venv</code>
                {" "}
                with the ML deps and pre-downloads the DINOv2 + YOLOv8
                weights so the first job doesn't pay the network cost.
                After it finishes, this badge will flip to{" "}
                <span className="text-status-ready font-medium">active</span>{" "}
                within a minute.
              </p>
              <p className="text-ink-tertiary">
                Without this, vision still works but runs CPU-only inside
                the worker container — roughly 5-10× slower. The user-
                facing features (People &amp; Things tab, crop search) work
                either way.
              </p>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function ActiveDescription({
  encoder,
  detector,
  device,
  host,
  pid,
  secondsSinceSeen,
}: {
  encoder: string | null;
  detector: string | null;
  device: string | null;
  host: string | null;
  pid: number | null;
  secondsSinceSeen: number | null;
}) {
  return (
    <div className="space-y-1">
      <p className="text-sm">
        <span className="text-status-ready font-medium inline-flex items-center gap-1">
          <CheckCircle2 size={14} />
          Active
        </span>{" "}
        <span className="text-ink-tertiary">— host vision worker is running.</span>
      </p>
      <p className="text-prose-xs text-ink-tertiary font-tabular">
        {encoder ?? "encoder?"} + {detector ?? "detector?"} on{" "}
        <span className="text-ink-secondary">{device ?? "device?"}</span>
        {host ? ` · ${host}` : ""}
        {pid != null ? ` (pid ${pid})` : ""}
        {secondsSinceSeen != null
          ? ` · last heartbeat ${secondsSinceSeen}s ago`
          : ""}
      </p>
    </div>
  );
}

function InactiveDescription({
  secondsSinceSeen,
}: {
  secondsSinceSeen: number | null;
}) {
  return (
    <div className="space-y-1">
      <p className="text-sm">
        <span className="text-amber-700 dark:text-amber-300 font-medium inline-flex items-center gap-1">
          <AlertTriangle size={14} />
          Inactive
        </span>{" "}
        <span className="text-ink-tertiary">
          — vision will run on CPU inside the worker container (~5-10× slower).
        </span>
      </p>
      {secondsSinceSeen != null && secondsSinceSeen > 60 && (
        <p className="text-prose-xs text-ink-tertiary font-tabular">
          Last heartbeat {Math.round(secondsSinceSeen / 60)} min ago — the
          host worker may have stopped.
        </p>
      )}
    </div>
  );
}
