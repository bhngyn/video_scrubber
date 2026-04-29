import { useState } from "react";
import { Link } from "react-router-dom";
import { Plus, FolderOpen } from "lucide-react";

import { AppShell } from "@/components/AppShell";
import { Button } from "@/components/Button";
import { Modal } from "@/components/Modal";
import { Field, TextArea, TextInput } from "@/components/Field";
import { useIncidents, useCreateIncident } from "@/lib/queries";
import { relativeTime } from "@/lib/format";

export default function IncidentsList() {
  const { data: incidents, isLoading } = useIncidents();

  return (
    <AppShell rightSlot={<NewIncidentButton />}>
      <div className="max-w-5xl w-full mx-auto px-6 py-8">
        <h1 className="text-2xl font-semibold mb-1">Incidents</h1>
        <p className="text-sm text-ink-secondary mb-6">
          Each incident holds source videos, markers, and exports.
        </p>

        {isLoading && (
          <div className="text-sm text-ink-tertiary">Loading…</div>
        )}

        {incidents && incidents.length === 0 && (
          <div className="border border-dashed border-border rounded-lg p-12 text-center">
            <FolderOpen className="mx-auto text-ink-tertiary mb-3" size={28} />
            <h3 className="text-base font-medium mb-1">No incidents yet</h3>
            <p className="text-sm text-ink-secondary mb-4">
              Create one to start ingesting video.
            </p>
            <NewIncidentButton variant="primary" />
          </div>
        )}

        {incidents && incidents.length > 0 && (
          <div className="border border-border rounded-md overflow-hidden bg-panel">
            <table className="w-full text-sm">
              <thead className="bg-card text-ink-secondary">
                <tr className="text-left">
                  <th className="font-medium uppercase tracking-wider text-xs px-4 py-2">
                    Case #
                  </th>
                  <th className="font-medium uppercase tracking-wider text-xs px-4 py-2">
                    Name
                  </th>
                  <th className="font-medium uppercase tracking-wider text-xs px-4 py-2">
                    Investigator
                  </th>
                  <th className="font-medium uppercase tracking-wider text-xs px-4 py-2">
                    Videos
                  </th>
                  <th className="font-medium uppercase tracking-wider text-xs px-4 py-2">
                    Created
                  </th>
                </tr>
              </thead>
              <tbody>
                {incidents.map((inc) => (
                  <tr
                    key={inc.id}
                    className="border-t border-border hover:bg-card/50 transition-colors"
                  >
                    <td className="px-4 py-2.5 font-mono text-ink-secondary">
                      {inc.case_number || <span className="text-ink-tertiary">—</span>}
                    </td>
                    <td className="px-4 py-2.5">
                      <Link
                        to={`/incidents/${inc.id}`}
                        className="font-medium text-ink-primary hover:text-accent transition-colors"
                      >
                        {inc.name}
                      </Link>
                    </td>
                    <td className="px-4 py-2.5 text-ink-secondary">
                      {inc.investigator || <span className="text-ink-tertiary">—</span>}
                    </td>
                    <td className="px-4 py-2.5 font-mono text-ink-secondary">
                      {inc.video_count}
                    </td>
                    <td className="px-4 py-2.5 text-ink-secondary">
                      {relativeTime(inc.created_at)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </AppShell>
  );
}

function NewIncidentButton({ variant = "primary" as const }: { variant?: "primary" | "secondary" }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant={variant} onClick={() => setOpen(true)}>
        <Plus size={14} />
        New Incident
      </Button>
      <NewIncidentModal open={open} onOpenChange={setOpen} />
    </>
  );
}

function NewIncidentModal({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
}) {
  const [name, setName] = useState("");
  const [caseNumber, setCaseNumber] = useState("");
  const [investigator, setInvestigator] = useState("");
  const [notes, setNotes] = useState("");
  const create = useCreateIncident({
    onSuccess: () => {
      setName("");
      setCaseNumber("");
      setInvestigator("");
      setNotes("");
      onOpenChange(false);
    },
  });

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    create.mutate({ name, case_number: caseNumber, investigator, notes });
  }

  return (
    <Modal
      open={open}
      onOpenChange={onOpenChange}
      title="New incident"
      description="A container for related videos, markers, and exports."
    >
      <form onSubmit={submit} className="space-y-3">
        <Field label="Name">
          <TextInput
            autoFocus
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Burkina Faso, October 2022"
            required
          />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="Case #">
            <TextInput
              value={caseNumber}
              onChange={(e) => setCaseNumber(e.target.value)}
              placeholder="optional"
              className="font-mono"
            />
          </Field>
          <Field label="Investigator">
            <TextInput
              value={investigator}
              onChange={(e) => setInvestigator(e.target.value)}
              placeholder="optional"
            />
          </Field>
        </div>
        <Field label="Notes" hint="Markdown OK; saved on every keystroke later.">
          <TextArea
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            rows={3}
            placeholder="Background, links, anything worth recording."
          />
        </Field>
        {create.isError && (
          <div className="text-xs text-status-failed">
            {(create.error as Error).message}
          </div>
        )}
        <div className="flex justify-end gap-2 pt-2">
          <Button variant="ghost" type="button" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button variant="primary" type="submit" disabled={!name.trim() || create.isPending}>
            {create.isPending ? "Creating…" : "Create"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
