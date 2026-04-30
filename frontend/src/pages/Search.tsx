/**
 * Image-upload reverse search page.
 *
 * Drop an image (or paste from clipboard) → embed via the backend's
 * /api/visual-search/from-image → render hits across every incident.
 *
 * **No URL fetch.** Per CLAUDE.md hard rules, the app stays local;
 * users have to provide bytes (drop or paste). The encoder runs in
 * the backend container — see VisionAccelerationSection in Settings
 * for status.
 */
import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ChevronLeft, ImagePlus, X } from "lucide-react";

import { AppShell } from "@/components/AppShell";
import { Button } from "@/components/Button";
import { VisualSearchResults } from "@/components/VisualSearchResults";
import { useVisualSearchFromImage } from "@/lib/queries";
import { cn } from "@/lib/cn";


export default function SearchPage() {
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [pendingFile, setPendingFile] = useState<File | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const search = useVisualSearchFromImage();

  // Cleanup preview URL on file change / unmount.
  useEffect(() => {
    if (!previewUrl) return;
    return () => URL.revokeObjectURL(previewUrl);
  }, [previewUrl]);

  // Clipboard paste handler — works anywhere on the page.
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of Array.from(items)) {
        if (item.type.startsWith("image/")) {
          const file = item.getAsFile();
          if (file) {
            ingest(file);
            e.preventDefault();
            return;
          }
        }
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
    // ingest closes over setters that are stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function ingest(file: File) {
    if (!file.type.startsWith("image/")) {
      alert(`Not an image: ${file.type || "(unknown type)"}`);
      return;
    }
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setPendingFile(file);
    setPreviewUrl(URL.createObjectURL(file));
    search.reset();
  }

  function clear() {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setPreviewUrl(null);
    setPendingFile(null);
    search.reset();
  }

  function runSearch() {
    if (!pendingFile) return;
    search.mutate({ file: pendingFile });
  }

  function onDrop(e: React.DragEvent) {
    e.preventDefault();
    setIsDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) ingest(file);
  }

  return (
    <AppShell>
      <div className="max-w-4xl w-full mx-auto px-6 py-6 flex flex-col flex-1 min-h-0">
        <Link
          to="/"
          className="text-prose-sm text-ink-secondary hover:text-ink-primary inline-flex items-center gap-1 mb-3"
        >
          <ChevronLeft size={14} /> Incidents
        </Link>

        <header className="mb-4">
          <h1 className="text-2xl font-semibold">Search by image</h1>
          <p className="text-prose-sm text-ink-tertiary mt-1">
            Drop or paste a still — find visually similar frames across every
            incident in your library. Uses the same encoder that the vision
            ingest job ran on each video, so embeddings are comparable.
          </p>
        </header>

        {!pendingFile ? (
          <div
            onDragEnter={() => setIsDragging(true)}
            onDragLeave={() => setIsDragging(false)}
            onDragOver={(e) => e.preventDefault()}
            onDrop={onDrop}
            className={cn(
              "border-2 border-dashed rounded-lg p-10 text-center transition-colors",
              "bg-bg-base text-ink-secondary cursor-pointer",
              isDragging
                ? "border-accent bg-accent/5 text-accent"
                : "border-border hover:border-ink-tertiary",
            )}
            onClick={() => document.getElementById("file-input")?.click()}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                document.getElementById("file-input")?.click();
              }
            }}
          >
            <ImagePlus size={36} className="mx-auto mb-3 opacity-60" />
            <p className="text-prose-sm font-medium">
              Drop an image, paste from clipboard, or click to browse
            </p>
            <p className="text-prose-xs text-ink-tertiary mt-2">
              JPEG, PNG, WebP. Stays local — never uploaded outside this stack.
            </p>
            <input
              id="file-input"
              type="file"
              accept="image/*"
              className="sr-only"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) ingest(file);
                e.target.value = "";
              }}
            />
          </div>
        ) : (
          <div className="flex gap-4 mb-4">
            <div className="shrink-0 ring-1 ring-border rounded overflow-hidden bg-bg-base relative">
              {previewUrl && (
                <img
                  src={previewUrl}
                  alt="Query"
                  className="max-h-64 max-w-[320px] object-contain"
                />
              )}
              <button
                type="button"
                onClick={clear}
                aria-label="Clear query image"
                className="absolute top-1 right-1 bg-black/60 text-white rounded p-0.5 hover:bg-black/80"
              >
                <X size={12} />
              </button>
            </div>
            <div className="flex flex-col justify-between flex-1 min-w-0">
              <div>
                <div className="text-prose-sm font-medium truncate">
                  {pendingFile.name}
                </div>
                <div className="text-prose-xs text-ink-tertiary font-tabular">
                  {Math.round(pendingFile.size / 1024).toLocaleString()} KB ·{" "}
                  {pendingFile.type || "image"}
                </div>
              </div>
              <div className="flex gap-2">
                <Button
                  variant="primary"
                  onClick={runSearch}
                  disabled={search.isPending}
                >
                  {search.isPending ? "Searching…" : "Search"}
                </Button>
                <Button variant="ghost" onClick={clear}>
                  Replace image
                </Button>
              </div>
            </div>
          </div>
        )}

        <div className="flex-1 min-h-0 overflow-y-auto border border-border rounded-md bg-page mt-2">
          <VisualSearchResults
            results={search.data}
            isLoading={search.isPending}
            error={search.error instanceof Error ? search.error : null}
            emptyHint="Try lowering the similarity threshold (defaults to 0.50) or run vision ingest on more videos."
          />
        </div>
      </div>
    </AppShell>
  );
}
