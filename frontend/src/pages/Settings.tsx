import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ChevronLeft, ChevronDown, ChevronUp, Plus, Trash2 } from "lucide-react";

import { AppShell } from "@/components/AppShell";
import { Button } from "@/components/Button";
import { CategoryGlyph } from "@/components/CategoryGlyph";
import { Field, TextInput } from "@/components/Field";
import { IconPicker } from "@/components/IconPicker";
import { Modal } from "@/components/Modal";
import { VisionAccelerationSection } from "@/components/VisionAccelerationSection";
import { ApiError } from "@/lib/api";
import { cn } from "@/lib/cn";
import {
  useCreateMarkerCategory,
  useDeleteMarkerCategory,
  useMarkerCategories,
  useNukeAllProxies,
  useProxyStorageStats,
  useUpdateMarkerCategory,
} from "@/lib/queries";
import type { MarkerCategoryRead } from "@/lib/types";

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
            Customise the marker palette your investigators pick from.
          </p>
        </header>

        <VisionAccelerationSection />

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

      <div className="border border-border rounded-md bg-panel p-4 flex items-center gap-4">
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
