import { useRef, useState } from "react";
import { FileVideo, FolderInput, Upload } from "lucide-react";

import { Button } from "@/components/Button";
import {
  useIncidentVideos,
  useRegisterFromPath,
  useTestVideos,
  useUploadVideo,
} from "@/lib/queries";
import { cn } from "@/lib/cn";
import { VideoRow } from "@/components/VideoRow";

interface IngestPanelProps {
  incidentId: string;
}

export function IngestPanel({ incidentId }: IngestPanelProps) {
  const { data: videos = [], isLoading } = useIncidentVideos(incidentId, { pollMs: 1500 });
  const { data: testVideos = [] } = useTestVideos(incidentId);
  const upload = useUploadVideo(incidentId);
  const registerFromPath = useRegisterFromPath(incidentId);
  const [dragHover, setDragHover] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Filter out test videos that already correspond to a registered video in
  // this incident (matching by filename — imperfect, but useful here).
  const registeredFilenames = new Set(videos.map((v) => v.original_filename));

  async function handleFiles(files: FileList | null) {
    if (!files) return;
    for (const file of Array.from(files)) {
      try {
        await upload.mutateAsync(file);
      } catch (e) {
        console.error("upload failed", e);
      }
    }
  }

  return (
    <div className="space-y-4">
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragHover(true);
        }}
        onDragLeave={() => setDragHover(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragHover(false);
          void handleFiles(e.dataTransfer.files);
        }}
        className={cn(
          "border border-dashed rounded-md p-6 transition-colors",
          dragHover
            ? "border-accent bg-accent/5"
            : "border-border bg-panel/50"
        )}
      >
        <div className="flex items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <Upload className="text-ink-tertiary" size={20} />
            <div>
              <div className="text-sm font-medium">
                Drop video files here, or click Browse
              </div>
              <div className="text-xs text-ink-tertiary">
                Originals are hashed before any other processing. Never modified.
              </div>
            </div>
          </div>
          <input
            ref={fileInputRef}
            type="file"
            accept="video/*,.mkv,.mts,.m4v"
            multiple
            className="hidden"
            onChange={(e) => {
              void handleFiles(e.target.files);
              e.target.value = "";
            }}
          />
          <Button
            variant="secondary"
            onClick={() => fileInputRef.current?.click()}
            disabled={upload.isPending}
          >
            <FileVideo size={14} />
            Browse
          </Button>
        </div>
        {upload.isPending && (
          <div className="mt-3 text-xs text-ink-secondary">
            Uploading… (browser → backend → originals/)
          </div>
        )}
        {upload.isError && (
          <div className="mt-2 text-xs text-status-failed">
            {(upload.error as Error).message}
          </div>
        )}
      </div>

      {testVideos.length > 0 && (
        <div className="border border-border rounded-md bg-panel p-3">
          <div className="flex items-center gap-2 mb-2">
            <FolderInput size={14} className="text-ink-secondary" />
            <h3 className="text-sm font-medium">From /test-videos</h3>
            <span className="text-xs text-ink-tertiary">
              dev: hardlink, no copy
            </span>
          </div>
          <ul className="space-y-1">
            {testVideos.map((tv) => {
              const alreadyAdded = registeredFilenames.has(tv.name);
              return (
                <li
                  key={tv.relative_path}
                  className="flex items-center justify-between gap-2 text-sm py-0.5"
                >
                  <span
                    className="font-mono text-xs text-ink-secondary truncate"
                    title={tv.relative_path}
                  >
                    {tv.relative_path}
                  </span>
                  <div className="flex items-center gap-3 shrink-0">
                    <span className="text-xs text-ink-tertiary font-mono">
                      {(tv.size_bytes / 1e6).toFixed(1)} MB
                    </span>
                    <Button
                      size="sm"
                      variant={alreadyAdded ? "ghost" : "secondary"}
                      disabled={alreadyAdded || registerFromPath.isPending}
                      onClick={() => registerFromPath.mutate(tv.relative_path)}
                    >
                      {alreadyAdded ? "Added" : "Register"}
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}

      <div>
        <h2 className="text-sm font-medium uppercase tracking-wider text-ink-secondary mb-2">
          Videos in this incident
        </h2>
        {isLoading && <div className="text-sm text-ink-tertiary">Loading…</div>}
        {!isLoading && videos.length === 0 && (
          <div className="text-sm text-ink-tertiary border border-dashed border-border rounded-md p-6 text-center">
            None yet.
          </div>
        )}
        <div className="space-y-2">
          {videos.map((v) => (
            <VideoRow key={v.id} video={v} incidentId={incidentId} />
          ))}
        </div>
      </div>
    </div>
  );
}
