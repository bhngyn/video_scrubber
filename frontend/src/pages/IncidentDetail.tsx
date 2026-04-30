import { useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { ChevronLeft, Download, Trash2 } from "lucide-react";

import { AppShell } from "@/components/AppShell";
import { Button } from "@/components/Button";
import { Field, TextArea, TextInput } from "@/components/Field";
import { Modal } from "@/components/Modal";
import { AutosaveIndicator } from "@/components/AutosaveIndicator";
import { IngestPanel } from "@/components/IngestPanel";
import { SyncGroupsSection } from "@/components/SyncGroupsSection";
import { AssembliesSection } from "@/components/assembly/AssembliesSection";
import { useAutosave } from "@/hooks/useAutosave";
import {
  useDeleteIncident,
  useIncident,
  useUpdateIncident,
} from "@/lib/queries";
import { shortDate } from "@/lib/format";

export default function IncidentDetail() {
  const { id = "" } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { data: incident, isLoading, isError, error } = useIncident(id);
  const update = useUpdateIncident(id);
  const del = useDeleteIncident();

  const [name, setName] = useState("");
  const [caseNumber, setCaseNumber] = useState("");
  const [investigator, setInvestigator] = useState("");
  const [notes, setNotes] = useState("");
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  // Sync local state once the server payload arrives.
  useEffect(() => {
    if (!incident) return;
    setName(incident.name);
    setCaseNumber(incident.case_number);
    setInvestigator(incident.investigator);
    setNotes(incident.notes);
  }, [incident?.id]);

  const nameSave = useAutosave({
    value: name,
    initial: incident?.name ?? "",
    save: async (v) => v.trim() && update.mutateAsync({ name: v.trim() }),
  });
  const caseSave = useAutosave({
    value: caseNumber,
    initial: incident?.case_number ?? "",
    save: (v) => update.mutateAsync({ case_number: v }),
  });
  const investigatorSave = useAutosave({
    value: investigator,
    initial: incident?.investigator ?? "",
    save: (v) => update.mutateAsync({ investigator: v }),
  });
  const notesSave = useAutosave({
    value: notes,
    initial: incident?.notes ?? "",
    save: (v) => update.mutateAsync({ notes: v }),
  });

  // The aggregate save state for the toolbar — most-recent state wins.
  const saveStates = [nameSave, caseSave, investigatorSave, notesSave];
  const aggregate =
    saveStates.find((s) => s.state === "error")?.state ??
    saveStates.find((s) => s.state === "saving")?.state ??
    saveStates.find((s) => s.state === "saved")?.state ??
    "idle";
  const aggregateError = saveStates.find((s) => s.state === "error")?.error;

  if (isLoading) {
    return (
      <AppShell>
        <div className="max-w-4xl w-full mx-auto px-6 py-8 text-sm text-ink-tertiary">
          Loading…
        </div>
      </AppShell>
    );
  }

  if (isError || !incident) {
    return (
      <AppShell>
        <div className="max-w-4xl w-full mx-auto px-6 py-8">
          <Link to="/" className="text-sm text-ink-secondary hover:text-ink-primary inline-flex items-center gap-1 mb-3">
            <ChevronLeft size={14} /> Incidents
          </Link>
          <div className="rounded-md border border-status-failed/40 bg-status-failed/10 p-4 text-sm text-status-failed">
            {error instanceof Error ? error.message : "Incident not found"}
          </div>
        </div>
      </AppShell>
    );
  }

  return (
    <AppShell rightSlot={<AutosaveIndicator state={aggregate} errorMessage={aggregateError} />}>
      <div className="max-w-4xl w-full mx-auto px-6 py-8">
        <Link
          to="/"
          className="text-sm text-ink-secondary hover:text-ink-primary inline-flex items-center gap-1 mb-3"
        >
          <ChevronLeft size={14} /> Incidents
        </Link>

        <header className="mb-6">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Untitled incident"
            className="w-full bg-transparent text-2xl font-semibold focus:outline-none border-b border-transparent focus:border-border pb-1 -ml-px"
          />
          <div className="mt-3 grid grid-cols-2 gap-4 max-w-2xl">
            <Field label="Case #">
              <TextInput
                value={caseNumber}
                onChange={(e) => setCaseNumber(e.target.value)}
                className="font-mono"
              />
            </Field>
            <Field label="Investigator">
              <TextInput
                value={investigator}
                onChange={(e) => setInvestigator(e.target.value)}
              />
            </Field>
          </div>
          <p className="text-xs text-ink-tertiary mt-2 font-mono">
            id <span className="text-ink-secondary">{incident.id}</span>
            {"  ·  "}
            created <span className="text-ink-secondary">{shortDate(incident.created_at)}</span>
          </p>
        </header>

        <section className="mb-6">
          <Field label="Notes" hint="Background, links, observations. Saved on each pause.">
            <TextArea
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              rows={6}
              placeholder="Anything worth remembering."
            />
          </Field>
        </section>

        <section className="mb-6">
          <IngestPanel incidentId={incident.id} />
        </section>

        <section className="mb-6">
          <SyncGroupsSection incidentId={incident.id} />
        </section>

        <section className="mb-6">
          <AssembliesSection incidentId={incident.id} />
        </section>

        <footer className="flex items-center justify-between pt-4 border-t border-border">
          <Button variant="danger" size="sm" onClick={() => setConfirmingDelete(true)}>
            <Trash2 size={12} /> Delete incident
          </Button>
          <a
            href={`/api/incidents/${incident.id}/export.xml`}
            download
            className="inline-flex items-center gap-1.5 h-9 px-3.5 rounded-md text-sm font-medium bg-accent text-page hover:bg-accent/90"
          >
            <Download size={14} />
            Export Premiere XML
          </a>
        </footer>

        <Modal
          open={confirmingDelete}
          onOpenChange={setConfirmingDelete}
          title="Delete this incident?"
          description="This permanently removes the incident, its videos, markers, and derived assets. Originals on disk are not touched."
        >
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="ghost" onClick={() => setConfirmingDelete(false)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              disabled={del.isPending}
              onClick={async () => {
                await del.mutateAsync(id);
                navigate("/");
              }}
            >
              {del.isPending ? "Deleting…" : "Delete"}
            </Button>
          </div>
        </Modal>
      </div>
    </AppShell>
  );
}
