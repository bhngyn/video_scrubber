/**
 * Sync-groups list + creation modal, shown on the incident detail page.
 *
 * Per the plan, the user will validate the sync feature later with
 * purpose-built test data — this section ships the mechanics: pick 2+ videos,
 * name the group, navigate to the sync review page.
 */
import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { Layers, Plus, Trash2 } from "lucide-react";

import { Button } from "@/components/Button";
import { Modal } from "@/components/Modal";
import { Field, TextInput } from "@/components/Field";
import {
  useCreateSyncGroup,
  useDeleteSyncGroup,
  useIncidentVideos,
  useSyncGroups,
} from "@/lib/queries";
import { truncate } from "@/lib/format";

interface Props {
  incidentId: string;
}

export function SyncGroupsSection({ incidentId }: Props) {
  const [open, setOpen] = useState(false);
  const { data: groups = [] } = useSyncGroups(incidentId);
  const del = useDeleteSyncGroup(incidentId);
  const { data: videos = [] } = useIncidentVideos(incidentId);
  const videoMap = useMemo(
    () => new Map(videos.map((v) => [v.id, v])),
    [videos]
  );

  return (
    <section>
      <div className="flex items-center justify-between mb-2">
        <h2 className="text-sm font-medium uppercase tracking-wider text-ink-secondary">
          Sync groups
        </h2>
        <Button size="sm" variant="secondary" onClick={() => setOpen(true)}>
          <Plus size={12} />
          New sync group
        </Button>
      </div>

      {groups.length === 0 ? (
        <div className="text-xs text-ink-tertiary border border-dashed border-border rounded p-3">
          No sync groups yet. Group two or more videos that should play
          together (e.g. body cam + CCTV of the same event).
        </div>
      ) : (
        <ul className="space-y-2">
          {groups.map((g) => (
            <li
              key={g.id}
              className="border border-border rounded bg-panel p-3 flex items-center gap-3"
            >
              <Layers size={16} className="text-ink-secondary shrink-0" />
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2">
                  <span className="font-medium">{g.name || "Untitled group"}</span>
                  <span className="text-xs text-ink-tertiary">
                    {g.members.length} videos
                  </span>
                </div>
                <div className="text-xs text-ink-tertiary truncate">
                  {g.members
                    .map((m) => {
                      const v = videoMap.get(m.video_id);
                      return v ? truncate(v.original_filename, 30) : m.video_id.slice(0, 8);
                    })
                    .join("  ·  ")}
                </div>
              </div>
              <Link
                to={`/incidents/${incidentId}/sync-groups/${g.id}`}
                className="text-xs text-accent hover:text-accent-dim"
              >
                Open
              </Link>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => del.mutate(g.id)}
                title="Delete group (videos are not removed)"
              >
                <Trash2 size={12} />
              </Button>
            </li>
          ))}
        </ul>
      )}

      <NewSyncGroupModal
        incidentId={incidentId}
        open={open}
        onOpenChange={setOpen}
      />
    </section>
  );
}

function NewSyncGroupModal({
  incidentId,
  open,
  onOpenChange,
}: {
  incidentId: string;
  open: boolean;
  onOpenChange: (b: boolean) => void;
}) {
  const { data: videos = [] } = useIncidentVideos(incidentId);
  const create = useCreateSyncGroup(incidentId);
  const [name, setName] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set());

  function toggle(id: string) {
    const next = new Set(picked);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setPicked(next);
  }

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (picked.size < 2) return;
    create.mutate(
      {
        name,
        members: Array.from(picked).map((video_id) => ({
          video_id,
          offset_frames: 0,
        })),
      },
      {
        onSuccess: () => {
          setName("");
          setPicked(new Set());
          onOpenChange(false);
        },
      }
    );
  }

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="New sync group"
      description="Pick two or more videos. All start at offset 0; tune offsets in the sync view."
    >
      <form onSubmit={submit} className="space-y-3">
        <Field label="Name">
          <TextInput
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. body cam + dashcam"
          />
        </Field>

        <Field label={`Videos (${picked.size} selected)`}>
          <div className="border border-border rounded max-h-60 overflow-y-auto bg-panel">
            {videos.length === 0 && (
              <div className="p-3 text-xs text-ink-tertiary">
                No videos in this incident yet.
              </div>
            )}
            {videos.map((v) => (
              <label
                key={v.id}
                className="flex items-center gap-2 px-2.5 py-1.5 border-b border-border last:border-b-0 cursor-pointer hover:bg-card"
              >
                <input
                  type="checkbox"
                  checked={picked.has(v.id)}
                  onChange={() => toggle(v.id)}
                />
                <span className="font-mono text-xs text-ink-secondary truncate flex-1">
                  {truncate(v.original_filename, 60)}
                </span>
                <span className="text-xs text-ink-tertiary font-mono shrink-0">
                  {v.fps ?? "?"} fps
                </span>
              </label>
            ))}
          </div>
        </Field>

        <div className="flex justify-end gap-2 pt-2">
          <Button variant="ghost" type="button" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            variant="primary"
            type="submit"
            disabled={picked.size < 2 || create.isPending}
          >
            {create.isPending ? "Creating…" : "Create"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
