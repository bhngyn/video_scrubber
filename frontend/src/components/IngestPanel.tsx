import { useRef, useState } from "react";
import { FileVideo, Upload } from "lucide-react";

import { Button } from "@/components/Button";
import {
  useFlags,
  useIncidentJobsLive,
  useIncidentVideos,
  useTestVideos,
  useUploadVideo,
} from "@/lib/queries";
import { cn } from "@/lib/cn";
import { TestVideoBrowser } from "@/components/TestVideoBrowser";
import { VideoRow } from "@/components/VideoRow";

interface IngestPanelProps {
  incidentId: string;
}

export function IngestPanel({ incidentId }: IngestPanelProps) {
  const { data: videos = [], isLoading } = useIncidentVideos(incidentId, { pollMs: 1500 });
  const { data: flags } = useFlags();
  // The /test-videos endpoint already returns [] when DEV_INGEST_FROM_PATH=0,
  // but skip the request entirely when the flag is off so a hardened install
  // doesn't generate spurious traffic.
  const { data: testVideos = [] } = useTestVideos(
    flags?.dev_ingest_from_path ? incidentId : "",
  );
  const upload = useUploadVideo(incidentId);
  const [dragHover, setDragHover] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // One SSE per incident, multiplexed across every video. Replaces the
  // per-video useJobsLive that used to live in VideoRow and was hitting the
  // browser's ~6 EventSource cap once an incident had >5 videos.
  useIncidentJobsLive(incidentId);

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
            accept="video/*,.mp4,.mov,.m4v,.mkv,.webm,.avi,.mts"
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
            {(() => {
              const err = upload.error as Error;
              const msg = err.message;
              // Try to extract detail from JSON error response (e.g., {"detail":"File type not supported"})
              try {
                const jsonStart = msg.indexOf("{");
                if (jsonStart !== -1) {
                  const json = JSON.parse(msg.slice(jsonStart));
                  if (json.detail) return json.detail;
                }
              } catch {
                // Fall back to full message if JSON parsing fails
              }
              return msg;
            })()}
          </div>
        )}
      </div>

      {testVideos.length > 0 && (
        <TestVideoBrowser
          incidentId={incidentId}
          entries={testVideos}
          registeredFilenames={registeredFilenames}
        />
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
