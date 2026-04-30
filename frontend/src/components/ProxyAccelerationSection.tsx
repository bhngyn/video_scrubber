/**
 * Proxy-acceleration status panel for the Settings page.
 *
 * Mirrors VisionAccelerationSection but reads from the aggregate
 * /api/workers/status endpoint, since the proxy worker is one of three
 * worker kinds the WorkersBanner already tracks. Three states matter:
 *
 *   active  → host videotoolbox encoder is running, proxies are fast.
 *   required-inactive → user opted into the host path
 *     (PROXY_MAX_CONCURRENCY=0) but the worker is dead — proxies will
 *     block. Amber alert + start command.
 *   optional-inactive → default config; the in-container libx264 path is
 *     handling proxies. Neutral state with a how-to-enable disclosure.
 */
import { useState } from "react";
import {
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  AlertTriangle,
  Info,
  Play,
  RotateCw,
  Square,
} from "lucide-react";

import { useControlWorker, useWorkersStatus } from "@/lib/queries";
import { cn } from "@/lib/cn";

const INSTALL_CMD = "make install-proxy-launchd";

export function ProxyAccelerationSection() {
  const { data, isLoading } = useWorkersStatus();
  const proxy = data?.workers?.find((w) => w.kind === "host_proxy_worker");
  const [showHowTo, setShowHowTo] = useState(false);
  const [copied, setCopied] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const control = useControlWorker();

  const active = Boolean(proxy?.active);
  const optional = Boolean(proxy?.optional);

  const runAction = (action: "start" | "stop" | "restart") => {
    setActionError(null);
    control.mutate(
      { kind: "proxy_worker", action },
      {
        onError: (err) => {
          const msg =
            err instanceof Error ? err.message : "launchctl call failed";
          setActionError(msg);
        },
      },
    );
  };

  const pillClass = isLoading
    ? "bg-status-pending/40"
    : active
      ? "bg-status-ready"
      : optional
        ? "bg-status-pending/40"
        : "bg-amber-500";

  return (
    <section className="mb-8 border border-border rounded-md bg-panel p-4">
      <div className="flex items-baseline justify-between mb-3">
        <h2 className="text-sm font-medium uppercase tracking-wider text-ink-secondary">
          Proxy acceleration
        </h2>
        <span className="text-xs text-ink-tertiary">
          Hardware H.264 encode for proxy generation on Apple Silicon.
        </span>
      </div>

      <div className="flex items-start gap-3">
        <span
          className={cn("w-2.5 h-2.5 rounded-full mt-1.5 shrink-0", pillClass)}
          aria-hidden
        />
        <div className="flex-1 min-w-0">
          {isLoading ? (
            <p className="text-sm text-ink-tertiary">Checking…</p>
          ) : active ? (
            <ActiveDescription
              encoder={proxy?.encoder ?? null}
              host={proxy?.host ?? null}
              secondsSinceSeen={proxy?.seconds_since_seen ?? null}
            />
          ) : optional ? (
            <OptionalFallbackDescription />
          ) : (
            <RequiredInactiveDescription
              secondsSinceSeen={proxy?.seconds_since_seen ?? null}
            />
          )}
        </div>
        {!isLoading && (
          <ControlButtons
            active={active}
            pending={control.isPending}
            onAction={runAction}
          />
        )}
      </div>

      {actionError && (
        <p
          className="mt-2 text-prose-xs text-status-failed font-tabular"
          role="alert"
        >
          {actionError}
        </p>
      )}

      {!isLoading && !active && (
        <div className="mt-3 border-t border-border pt-3">
          <button
            type="button"
            onClick={() => setShowHowTo((s) => !s)}
            className="text-prose-xs text-ink-secondary hover:text-ink-primary inline-flex items-center gap-1"
          >
            {showHowTo ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            {optional ? "Enable host videotoolbox?" : "How do I start it?"}
          </button>
          {showHowTo && (
            <div className="mt-2 text-prose-xs text-ink-secondary space-y-2">
              {optional ? (
                <p>
                  On Apple Silicon, set{" "}
                  <code className="font-mono">PROXY_MAX_CONCURRENCY=0</code> in{" "}
                  <code className="font-mono">.env</code>, run{" "}
                  <code className="font-mono">docker compose up -d worker</code>{" "}
                  to disable the in-container proxy pool, then install the host
                  worker:
                </p>
              ) : (
                <p>
                  On Apple Silicon, run this in a terminal from the project root:
                </p>
              )}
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
                The script registers a launchd job that starts the host worker
                at login and restarts it on crash. Once the heartbeat lands,
                this badge will flip to{" "}
                <span className="text-status-ready font-medium">active</span>{" "}
                within a minute.
              </p>
              {optional && (
                <p className="text-ink-tertiary">
                  Without this, proxies still encode — just on the in-container
                  libx264 path, which is roughly 5–8× slower than videotoolbox
                  on Apple Silicon. Frame fidelity is identical either way.
                </p>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function ControlButtons({
  active,
  pending,
  onAction,
}: {
  active: boolean;
  pending: boolean;
  onAction: (a: "start" | "stop" | "restart") => void;
}) {
  // launchctl bootout (stop) sends SIGTERM, which the host worker handles
  // gracefully — it finishes the current job before exiting. Restart is
  // kickstart -k, same SIGTERM but launchd's KeepAlive=true brings it back.
  // Both are "safe-mid-encode"; nothing here force-kills.
  const btn =
    "inline-flex items-center gap-1 px-2 py-1 rounded border border-border " +
    "text-prose-xs text-ink-secondary hover:text-ink-primary hover:bg-bg-base " +
    "disabled:opacity-50 disabled:cursor-not-allowed";
  return (
    <div className="shrink-0 flex items-center gap-1.5">
      {active ? (
        <>
          <button
            type="button"
            onClick={() => onAction("restart")}
            disabled={pending}
            className={btn}
            title="Send SIGTERM; finishes current job, then launchd restarts."
          >
            <RotateCw size={12} />
            Restart
          </button>
          <button
            type="button"
            onClick={() => onAction("stop")}
            disabled={pending}
            className={btn}
            title="Send SIGTERM and prevent auto-restart. Finishes current job first."
          >
            <Square size={12} />
            Stop
          </button>
        </>
      ) : (
        <button
          type="button"
          onClick={() => onAction("start")}
          disabled={pending}
          className={btn}
          title="Bootstrap the launchd plist."
        >
          <Play size={12} />
          Start
        </button>
      )}
    </div>
  );
}

function ActiveDescription({
  encoder,
  host,
  secondsSinceSeen,
}: {
  encoder: string | null;
  host: string | null;
  secondsSinceSeen: number | null;
}) {
  return (
    <div className="space-y-1">
      <p className="text-sm">
        <span className="text-status-ready font-medium inline-flex items-center gap-1">
          <CheckCircle2 size={14} />
          Active
        </span>{" "}
        <span className="text-ink-tertiary">— host proxy worker is running.</span>
      </p>
      <p className="text-prose-xs text-ink-tertiary font-tabular">
        <span className="text-ink-secondary">{encoder ?? "videotoolbox"}</span>
        {host ? ` · ${host}` : ""}
        {secondsSinceSeen != null
          ? ` · last heartbeat ${secondsSinceSeen}s ago`
          : ""}
      </p>
    </div>
  );
}

function OptionalFallbackDescription() {
  return (
    <div className="space-y-1">
      <p className="text-sm">
        <span className="text-ink-secondary font-medium inline-flex items-center gap-1">
          <Info size={14} />
          Optional
        </span>{" "}
        <span className="text-ink-tertiary">
          — proxies are encoding via the in-container libx264 path.
        </span>
      </p>
      <p className="text-prose-xs text-ink-tertiary">
        Frame fidelity is identical to the hardware path; the host worker only
        affects encode speed.
      </p>
    </div>
  );
}

function RequiredInactiveDescription({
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
          — proxy encodes will block until the host worker is restarted.
        </span>
      </p>
      {secondsSinceSeen != null && secondsSinceSeen > 60 && (
        <p className="text-prose-xs text-ink-tertiary font-tabular">
          Last heartbeat {Math.round(secondsSinceSeen / 60)} min ago.
        </p>
      )}
    </div>
  );
}
