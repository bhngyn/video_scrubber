import { useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import {
  Check,
  ChevronLeft,
  ChevronDown,
  ChevronUp,
  Copy,
  HardDrive,
  Plus,
  RefreshCw,
  Trash2,
  TriangleAlert,
} from "lucide-react";

import { AppShell } from "@/components/AppShell";
import { Button } from "@/components/Button";
import { CategoryGlyph } from "@/components/CategoryGlyph";
import { Field, TextInput } from "@/components/Field";
import { IconPicker } from "@/components/IconPicker";
import { Modal } from "@/components/Modal";
import { ProxyAccelerationSection } from "@/components/ProxyAccelerationSection";
import { VisionAccelerationSection } from "@/components/VisionAccelerationSection";
import { ApiError } from "@/lib/api";
import { cn } from "@/lib/cn";
import {
  useCreateMarkerCategory,
  useDeleteMarkerCategory,
  useMarkerCategories,
  useNukeAllProxies,
  useProxyDataRoot,
  useProxyStorageStats,
  useUpdateMarkerCategory,
  useUpdateProxyDataRoot,
} from "@/lib/queries";
import type { MarkerCategoryRead, ProxyDataRootInfo } from "@/lib/types";

const NEW_DEFAULT_COLOR = "#46a758";

export default function Settings() {
  const { data: categories = [], isLoading, isError, error } = useMarkerCategories();

  return (
    <AppShell>
      <div className="max-w-3xl w-full mx-auto px-6 py-8">
        <Link
          to="/"
          className="text-sm text-ink-secondary hover:text-ink-primary inline-flex items-center gap-1 mb-3"
        >
          <ChevronLeft size={14} /> Incidents
        </Link>

        <header className="mb-6">
          <h1 className="text-2xl font-semibold">Settings</h1>
          <p className="text-sm text-ink-tertiary mt-1">
            Worker liveness, proxy storage, and the marker palette your
            investigators pick from.
          </p>
        </header>

        <VisionAccelerationSection />

        <ProxyAccelerationSection />

        <StorageSection />

        <section>
          <div className="flex items-baseline justify-between mb-3">
            <h2 className="text-sm font-medium uppercase tracking-wider text-ink-secondary">
              Marker categories
            </h2>
            <span className="text-xs text-ink-tertiary">
              Editing a colour updates every existing marker that uses it.
            </span>
          </div>

          {isLoading && (
            <div className="text-sm text-ink-tertiary py-4">Loading…</div>
          )}
          {isError && (
            <div className="rounded-md border border-status-failed/40 bg-status-failed/10 p-4 text-sm text-status-failed">
              {error instanceof Error ? error.message : "Failed to load categories"}
            </div>
          )}

          {!isLoading && !isError && (
            <>
              <ul className="divide-y divide-border border border-border rounded-md bg-panel">
                {categories.map((c, idx) => (
                  <CategoryRow
                    key={c.id}
                    category={c}
                    canMoveUp={idx > 0}
                    canMoveDown={idx < categories.length - 1}
                    neighborAbove={idx > 0 ? categories[idx - 1] : null}
                    neighborBelow={
                      idx < categories.length - 1 ? categories[idx + 1] : null
                    }
                  />
                ))}
                {categories.length === 0 && (
                  <li className="px-3 py-4 text-sm text-ink-tertiary">
                    No categories yet. Add one below.
                  </li>
                )}
              </ul>

              <NewCategoryForm
                nextSortOrder={
                  categories.length > 0
                    ? Math.max(...categories.map((c) => c.sort_order)) + 1
                    : 0
                }
              />
            </>
          )}
        </section>
      </div>
    </AppShell>
  );
}

interface RowProps {
  category: MarkerCategoryRead;
  canMoveUp: boolean;
  canMoveDown: boolean;
  neighborAbove: MarkerCategoryRead | null;
  neighborBelow: MarkerCategoryRead | null;
}

function CategoryRow({
  category,
  canMoveUp,
  canMoveDown,
  neighborAbove,
  neighborBelow,
}: RowProps) {
  const update = useUpdateMarkerCategory();
  const del = useDeleteMarkerCategory();

  const [label, setLabel] = useState(category.label);
  const [color, setColor] = useState(category.color);
  const [icon, setIcon] = useState<string | null>(category.icon);
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const [iconOpen, setIconOpen] = useState(false);
  const [deleteError, setDeleteError] = useState<{
    marker_count: number;
  } | null>(null);

  // Sync local state if the server value changes (e.g. another tab edited it).
  useEffect(() => {
    setLabel(category.label);
    setColor(category.color);
    setIcon(category.icon);
  }, [category.id, category.label, category.color, category.icon]);

  const commitLabel = () => {
    const trimmed = label.trim();
    if (!trimmed || trimmed === category.label) {
      setLabel(category.label);
      return;
    }
    update.mutate({ id: category.id, patch: { label: trimmed } });
  };

  const commitColor = (next: string) => {
    setColor(next);
    if (next !== category.color) {
      update.mutate({ id: category.id, patch: { color: next } });
    }
  };

  const commitIcon = (next: string | null) => {
    setIcon(next);
    update.mutate({ id: category.id, patch: { icon: next } });
  };

  const swap = (other: MarkerCategoryRead) => {
    // Two patches; swap sort_order values.
    update.mutate({
      id: category.id,
      patch: { sort_order: other.sort_order },
    });
    update.mutate({
      id: other.id,
      patch: { sort_order: category.sort_order },
    });
  };

  const onDelete = async () => {
    try {
      await del.mutateAsync(category.id);
      setConfirmingDelete(false);
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) {
        const detail = (e.body as { detail?: { marker_count?: number } })?.detail;
        setDeleteError({ marker_count: detail?.marker_count ?? 0 });
      } else {
        throw e;
      }
    }
  };

  return (
    <li className="px-3 py-2 flex items-center gap-3">
      <label
        className="relative inline-flex h-7 w-7 shrink-0 rounded-full border border-border cursor-pointer overflow-hidden"
        style={{ background: color }}
        title="Change colour"
      >
        <input
          type="color"
          value={color}
          onChange={(e) => commitColor(e.target.value)}
          className="absolute inset-0 opacity-0 cursor-pointer"
          aria-label={`${category.label} colour`}
        />
      </label>

      <button
        type="button"
        onClick={() => setIconOpen((v) => !v)}
        title={icon ? `Icon: ${icon}` : "Add an icon"}
        aria-label={icon ? `Icon ${icon}` : "Add icon"}
        className={cn(
          "shrink-0 inline-flex items-center justify-center h-7 w-7 rounded-md transition-colors",
          icon
            ? "border border-transparent"
            : "border border-dashed border-border text-ink-tertiary hover:text-ink-primary hover:border-ink-tertiary",
        )}
      >
        {icon ? (
          <CategoryGlyph color={color} icon={icon} size="md" />
        ) : (
          <Plus size={14} />
        )}
      </button>

      <div className="flex-1 min-w-0">
        <TextInput
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          onBlur={commitLabel}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.currentTarget.blur();
            }
          }}
          aria-label="Category label"
        />
        <div className="text-[10px] font-mono text-ink-tertiary mt-0.5">
          slug <span className="text-ink-secondary">{category.slug}</span>
        </div>
      </div>

      <div className="shrink-0 flex items-center gap-0.5">
        <Button
          variant="ghost"
          size="sm"
          disabled={!canMoveUp || !neighborAbove}
          onClick={() => neighborAbove && swap(neighborAbove)}
          title="Move up"
          className="px-1.5"
        >
          <ChevronUp size={14} />
        </Button>
        <Button
          variant="ghost"
          size="sm"
          disabled={!canMoveDown || !neighborBelow}
          onClick={() => neighborBelow && swap(neighborBelow)}
          title="Move down"
          className="px-1.5"
        >
          <ChevronDown size={14} />
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => {
            setDeleteError(null);
            setConfirmingDelete(true);
          }}
          title="Delete"
          className="px-1.5 text-status-failed hover:text-status-failed"
        >
          <Trash2 size={14} />
        </Button>
      </div>

      <Modal
        open={iconOpen}
        onOpenChange={setIconOpen}
        title={`Icon for "${category.label}"`}
        description="Pick a glyph that pairs with the category color in marker lists."
      >
        <IconPicker
          value={icon}
          color={color}
          onChange={(next) => {
            commitIcon(next);
            setIconOpen(false);
          }}
        />
      </Modal>

      <Modal
        open={confirmingDelete}
        onOpenChange={(open) => {
          setConfirmingDelete(open);
          if (!open) setDeleteError(null);
        }}
        title={`Delete "${category.label}"?`}
        description={
          deleteError
            ? `${deleteError.marker_count} ${
                deleteError.marker_count === 1 ? "marker uses" : "markers use"
              } this category — reassign or delete those markers first.`
            : "This removes it from the picker. New markers won't be able to use it."
        }
      >
        <div className="flex justify-end gap-2 pt-2">
          <Button variant="ghost" onClick={() => setConfirmingDelete(false)}>
            {deleteError ? "Close" : "Cancel"}
          </Button>
          {!deleteError && (
            <Button
              variant="danger"
              disabled={del.isPending}
              onClick={onDelete}
            >
              {del.isPending ? "Deleting…" : "Delete"}
            </Button>
          )}
        </div>
      </Modal>
    </li>
  );
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function StorageSection() {
  const { data: stats } = useProxyStorageStats();
  const nuke = useNukeAllProxies();
  const [confirming, setConfirming] = useState(false);
  const [lastResult, setLastResult] = useState<{ files: number; bytes: number } | null>(null);

  const present = stats?.proxies_present ?? 0;
  const bytes = stats?.proxy_bytes_total ?? 0;
  const totalVideos = stats?.videos ?? 0;

  const onConfirm = async () => {
    const result = await nuke.mutateAsync();
    setLastResult({ files: result.files_removed, bytes: result.bytes_reclaimed });
    setConfirming(false);
  };

  return (
    <section className="mb-8">
      <div className="flex items-baseline justify-between mb-3">
        <h2 className="text-sm font-medium uppercase tracking-wider text-ink-secondary">
          Storage
        </h2>
        <span className="text-xs text-ink-tertiary">
          Originals and markers are never affected.
        </span>
      </div>

      <ProxyLocationPanel />

      <div className="border border-border rounded-md bg-panel p-4 flex items-center gap-4 mt-3">
        <div className="flex-1 text-sm">
          <div className="font-mono text-ink-primary">
            {present} / {totalVideos} videos have a proxy · {formatBytes(bytes)}
          </div>
          {lastResult && (
            <div className="text-xs text-status-ready mt-1">
              Reclaimed {formatBytes(lastResult.bytes)} from {lastResult.files} file
              {lastResult.files === 1 ? "" : "s"}.
            </div>
          )}
        </div>
        <Button
          variant="danger"
          onClick={() => {
            setLastResult(null);
            setConfirming(true);
          }}
          disabled={present === 0 || nuke.isPending}
        >
          {nuke.isPending ? "Nuking…" : "Nuke all proxies"}
        </Button>
      </div>

      <Modal
        open={confirming}
        onOpenChange={setConfirming}
        title="Nuke all proxies?"
        description={
          present === 0
            ? "There are no proxy files to remove."
            : `Deletes ${present} proxy file${present === 1 ? "" : "s"} (${formatBytes(bytes)}). Originals, markers, waveforms, and thumbnails are untouched. To play a video again, click "Regenerate proxy" on its review page.`
        }
      >
        <div className="flex justify-end gap-2 pt-2">
          <Button variant="ghost" onClick={() => setConfirming(false)}>
            Cancel
          </Button>
          <Button variant="danger" disabled={nuke.isPending} onClick={onConfirm}>
            {nuke.isPending ? "Nuking…" : "Nuke"}
          </Button>
        </div>
      </Modal>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Proxy storage location — lets the user point proxies at an external drive
// so the laptop SSD doesn't fill up. Docker bind mounts are static so a
// `docker compose up -d` is unavoidable; the modal walks the user through it.
// ---------------------------------------------------------------------------

function ProxyLocationPanel() {
  const { data, isLoading } = useProxyDataRoot();
  const [editing, setEditing] = useState(false);

  return (
    <div className="border border-border rounded-md bg-panel p-4">
      <div className="flex items-start gap-4">
        <HardDrive size={18} className="text-ink-tertiary mt-0.5 shrink-0" />
        <div className="flex-1 min-w-0">
          <div className="text-xs uppercase tracking-wider text-ink-secondary mb-1">
            Proxy storage location
          </div>
          {isLoading || !data ? (
            <div className="text-sm text-ink-tertiary">Loading…</div>
          ) : (
            <ProxyLocationSummary info={data} />
          )}
        </div>
        <Button
          variant="secondary"
          size="sm"
          onClick={() => setEditing(true)}
          disabled={isLoading}
        >
          Change location…
        </Button>
      </div>

      <ChangeProxyLocationModal
        open={editing}
        onOpenChange={setEditing}
        current={data?.configured_path ?? null}
      />
    </div>
  );
}

function ProxyLocationSummary({ info }: { info: ProxyDataRootInfo }) {
  const configured = info.configured_path;
  // ``info.mount`` is always present at runtime; the optional chain is
  // defense-in-depth for partially-mocked tests and very early renders.
  const mount = info.mount;
  const free = mount?.free_bytes;
  const total = mount?.total_bytes;
  const healthy = mount?.mount_appears_healthy ?? false;
  const mountError = mount?.error;

  // ``configured_path`` is ``string | null`` by spec, but tolerate a
  // missing-or-malformed payload during transient API states.
  const hasExternalConfig =
    typeof configured === "string" && configured.trim() !== "";

  return (
    <div className="text-sm">
      <div className="font-mono text-ink-primary break-all">
        {hasExternalConfig
          ? configured
          : "Default — proxies live next to your other data"}
      </div>
      <div className="mt-1 flex items-center gap-2 text-xs">
        {healthy ? (
          <span className="inline-flex items-center gap-1 text-status-ready">
            <Check size={12} /> Mount healthy
          </span>
        ) : (
          <span className="inline-flex items-center gap-1 text-status-failed">
            <TriangleAlert size={12} /> Mount unhealthy
            {mountError ? ` — ${mountError}` : ""}
          </span>
        )}
        {free !== undefined && total !== undefined && (
          <span className="text-ink-tertiary">
            · {formatBytes(free)} free of {formatBytes(total)}
          </span>
        )}
      </div>
    </div>
  );
}

const PROXY_PATH_PATTERN = /^[A-Za-z0-9 _\-./()]+$/;

function ChangeProxyLocationModal({
  open,
  onOpenChange,
  current,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  current: string | null;
}) {
  const update = useUpdateProxyDataRoot();
  const { data: liveInfo, refetch } = useProxyDataRoot({
    refetchInterval: open ? 2_000 : false,
  });

  // Two phases: enter a path → restart instructions. Reset whenever the
  // modal is opened so re-opening doesn't strand the user on the restart
  // pane after they've already restarted.
  const [phase, setPhase] = useState<"input" | "restart">("input");
  const [input, setInput] = useState(current ?? "");
  const [savedPath, setSavedPath] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (open) {
      setPhase("input");
      setInput(current ?? "");
      setSavedPath(null);
      setCopied(false);
      // Drop any stale error/success state from a previous open of this
      // modal so the user starts each session with a clean slate.
      update.reset();
    }
    // We deliberately omit `update` from deps: including it would cause an
    // infinite loop because reset() changes the mutation object reference.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, current]);

  const trimmed = input.trim();
  const willClear = trimmed === "";
  const localError = useMemo(() => {
    if (willClear) return null;
    if (!trimmed.startsWith("/")) {
      return "Path must be absolute (start with '/').";
    }
    if (!PROXY_PATH_PATTERN.test(trimmed)) {
      return "Use only letters, digits, spaces, dots, dashes, underscores, parentheses, and forward slashes.";
    }
    return null;
  }, [trimmed, willClear]);

  const onSave = async () => {
    try {
      const result = await update.mutateAsync({
        path: willClear ? null : trimmed,
      });
      setSavedPath(result.configured_path);
      setPhase("restart");
    } catch (e) {
      // mutation surfaces the error via update.error below
    }
  };

  // Detect that the restart actually applied: the in-container mount
  // health probe should report healthy AND (if we set a path) the
  // configured path should match what we wrote.
  const restartApplied =
    phase === "restart" &&
    liveInfo !== undefined &&
    liveInfo.mount.mount_appears_healthy &&
    (savedPath === null || liveInfo.configured_path === savedPath);

  const copyCommand = async () => {
    try {
      await navigator.clipboard.writeText("docker compose up -d");
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title={
        phase === "input"
          ? "Change proxy storage location"
          : restartApplied
            ? "All set"
            : "Restart required"
      }
      description={
        phase === "input"
          ? "Pick a host folder where the worker should write proxy.mp4 files. Use this to off-load proxies onto an external drive and keep your laptop SSD free."
          : restartApplied
            ? "The new mount is healthy. New proxies will be written to the location you picked."
            : "The setting was saved, but Docker bind mounts only re-bind on container start. Restart, then click below to confirm."
      }
    >
      {phase === "input" ? (
        <div className="space-y-3">
          <Field
            label="Host path"
            hint={
              willClear
                ? "Empty → revert to the default (proxies live next to your other data)."
                : "Example: /Volumes/Evidence/proxies"
            }
            error={localError ?? undefined}
          >
            <TextInput
              autoFocus
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="/Volumes/Evidence/proxies"
              spellCheck={false}
              autoCorrect="off"
              autoCapitalize="off"
            />
          </Field>

          <DriveGuidance />

          <details className="text-xs text-ink-tertiary group">
            <summary className="cursor-pointer hover:text-ink-secondary select-none">
              What happens to my existing proxies?
            </summary>
            <p className="mt-1.5 leading-relaxed">
              The worker performs a one-shot migration on its next startup:
              any existing proxy.mp4 under the old root is moved to the new
              one (copy-verify-delete, safe across drives). If the move
              fails for any file, the original stays put and is logged.
              You can also use “Nuke all proxies” at any time and let the
              app regenerate on demand.
            </p>
          </details>

          {update.isError && (
            <div className="rounded-md border border-status-failed/40 bg-status-failed/10 p-2.5 text-xs text-status-failed">
              {update.error instanceof Error
                ? update.error.message
                : "Failed to save."}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-1">
            <Button variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              disabled={
                update.isPending ||
                localError !== null ||
                (willClear && (current ?? "") === "")
              }
              onClick={onSave}
            >
              {update.isPending ? "Saving…" : "Save"}
            </Button>
          </div>
        </div>
      ) : (
        <div className="space-y-3">
          <div className="text-sm text-ink-secondary">
            Saved as{" "}
            <span className="font-mono text-ink-primary">
              {savedPath ?? "(default)"}
            </span>
            .
          </div>

          {!restartApplied && (
            <>
              <ol className="text-sm text-ink-secondary leading-relaxed space-y-1.5 pl-4 list-decimal">
                <li>
                  Make sure the drive is mounted in Finder (the path above
                  should resolve on disk).
                </li>
                <li>
                  In a Terminal at the project folder, run:
                  <div className="mt-1.5 flex items-center gap-2 rounded bg-page border border-border px-2 py-1.5 font-mono text-xs">
                    <code className="flex-1 text-ink-primary">
                      docker compose up -d
                    </code>
                    <button
                      type="button"
                      onClick={copyCommand}
                      className="text-ink-tertiary hover:text-ink-primary inline-flex items-center gap-1"
                      aria-label="Copy command"
                    >
                      {copied ? <Check size={12} /> : <Copy size={12} />}
                      {copied ? "Copied" : "Copy"}
                    </button>
                  </div>
                </li>
                <li>Click below to confirm the new mount is live.</li>
              </ol>

              <div className="rounded-md border border-marker-amber/40 bg-marker-amber/10 p-2.5 text-xs text-ink-secondary">
                <strong className="text-ink-primary">Heads up:</strong>{" "}
                if the drive is unplugged when you restart, the bind mount
                falls back to an empty directory and proxies will land back
                on your laptop SSD. Keep the drive plugged in.
              </div>
            </>
          )}

          {restartApplied && (
            <div className="rounded-md border border-status-ready/40 bg-status-ready/10 p-3 text-sm">
              <div className="inline-flex items-center gap-1.5 text-status-ready font-medium">
                <Check size={14} /> Mount healthy
              </div>
              <div className="mt-1 text-xs text-ink-secondary">
                {liveInfo?.mount.free_bytes !== undefined &&
                liveInfo?.mount.total_bytes !== undefined
                  ? `${formatBytes(liveInfo.mount.free_bytes)} free of ${formatBytes(liveInfo.mount.total_bytes)} on the new drive.`
                  : "The worker is now writing proxies to the new location."}
              </div>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-1">
            {restartApplied ? (
              <Button variant="primary" onClick={() => onOpenChange(false)}>
                Done
              </Button>
            ) : (
              <>
                <Button variant="ghost" onClick={() => onOpenChange(false)}>
                  Close
                </Button>
                <Button
                  variant="primary"
                  onClick={() => refetch()}
                  className="inline-flex items-center gap-1.5"
                >
                  <RefreshCw size={12} /> I’ve restarted
                </Button>
              </>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}

function DriveGuidance() {
  return (
    <div className="rounded-md border border-border bg-page p-3 text-xs text-ink-secondary leading-relaxed">
      <div className="text-ink-primary font-medium mb-1">
        Recommended drives
      </div>
      <ul className="space-y-0.5 list-disc pl-4">
        <li>
          <strong className="text-ink-primary">USB-C / Thunderbolt SSD</strong>{" "}
          — indistinguishable from internal for playback and scrubbing.
        </li>
        <li>
          <strong className="text-ink-primary">USB 3 spinning HDD</strong>{" "}
          — fine for sustained playback; rapid frame-stepping may feel laggy.
        </li>
        <li>
          <strong className="text-ink-primary">Avoid</strong> USB 2.0,
          network shares (SMB / NFS), and iCloud Drive — too slow / variable.
        </li>
      </ul>
    </div>
  );
}

function NewCategoryForm({ nextSortOrder }: { nextSortOrder: number }) {
  const create = useCreateMarkerCategory();
  const [open, setOpen] = useState(false);
  const [label, setLabel] = useState("");
  const [color, setColor] = useState(NEW_DEFAULT_COLOR);
  const [icon, setIcon] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const reset = () => {
    setLabel("");
    setColor(NEW_DEFAULT_COLOR);
    setIcon(null);
    setOpen(false);
  };

  const submit = async () => {
    const trimmed = label.trim();
    if (!trimmed) return;
    setSubmitting(true);
    try {
      await create.mutateAsync({
        label: trimmed,
        color,
        icon,
        sort_order: nextSortOrder,
      });
      reset();
    } finally {
      setSubmitting(false);
    }
  };

  if (!open) {
    return (
      <div className="mt-3">
        <Button onClick={() => setOpen(true)} variant="secondary" size="sm">
          <Plus size={12} /> Add category
        </Button>
      </div>
    );
  }

  return (
    <div className="mt-3 border border-border rounded-md bg-panel p-3">
      <div className="flex items-end gap-3">
        <Field label="Colour" className="shrink-0">
          <label
            className="relative inline-flex h-9 w-9 rounded border border-border cursor-pointer overflow-hidden"
            style={{ background: color }}
          >
            <input
              type="color"
              value={color}
              onChange={(e) => setColor(e.target.value)}
              className="absolute inset-0 opacity-0 cursor-pointer"
              aria-label="New category colour"
            />
          </label>
        </Field>
        <Field label="Label" className="flex-1">
          <TextInput
            autoFocus
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") submit();
              if (e.key === "Escape") reset();
            }}
            placeholder="Suspect, Vehicle, Weapon…"
          />
        </Field>
      </div>
      <div className="mt-3">
        <Field label="Icon" hint="Optional. Adds shape alongside the color in marker lists.">
          <IconPicker value={icon} color={color} onChange={setIcon} />
        </Field>
      </div>
      <div className="flex justify-end gap-2 mt-3">
        <Button variant="ghost" size="sm" onClick={reset}>
          Cancel
        </Button>
        <Button
          variant="primary"
          size="sm"
          onClick={submit}
          disabled={!label.trim() || submitting}
        >
          {submitting ? "Adding…" : "Add"}
        </Button>
      </div>
    </div>
  );
}
