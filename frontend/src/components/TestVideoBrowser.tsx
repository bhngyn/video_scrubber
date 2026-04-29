import { useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronRight, Folder, FolderInput } from "lucide-react";

import { Button } from "@/components/Button";
import { useRegisterFromPath } from "@/lib/queries";
import { cn } from "@/lib/cn";
import type { TestVideoEntry } from "@/lib/types";

interface TestVideoBrowserProps {
  incidentId: string;
  entries: TestVideoEntry[];
  registeredFilenames: Set<string>;
}

interface FileNode {
  type: "file";
  entry: TestVideoEntry;
  alreadyAdded: boolean;
}

interface FolderNode {
  type: "folder";
  name: string;
  path: string;
  children: TreeNode[];
  fileCount: number;
  unaddedCount: number;
}

type TreeNode = FileNode | FolderNode;

function buildTree(
  entries: TestVideoEntry[],
  registeredFilenames: Set<string>
): FolderNode {
  const root: FolderNode = {
    type: "folder",
    name: "",
    path: "",
    children: [],
    fileCount: 0,
    unaddedCount: 0,
  };

  for (const entry of entries) {
    const parts = entry.relative_path.split("/").filter(Boolean);
    let cursor = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const segment = parts[i];
      const childPath = parts.slice(0, i + 1).join("/");
      let child = cursor.children.find(
        (c): c is FolderNode => c.type === "folder" && c.name === segment
      );
      if (!child) {
        child = {
          type: "folder",
          name: segment,
          path: childPath,
          children: [],
          fileCount: 0,
          unaddedCount: 0,
        };
        cursor.children.push(child);
      }
      cursor = child;
    }
    const alreadyAdded = registeredFilenames.has(entry.name);
    cursor.children.push({ type: "file", entry, alreadyAdded });
  }

  // Tally counts and sort: folders first, then files, both alphabetical.
  const finalize = (node: FolderNode): void => {
    let files = 0;
    let unadded = 0;
    for (const child of node.children) {
      if (child.type === "folder") {
        finalize(child);
        files += child.fileCount;
        unadded += child.unaddedCount;
      } else {
        files += 1;
        if (!child.alreadyAdded) unadded += 1;
      }
    }
    node.fileCount = files;
    node.unaddedCount = unadded;
    node.children.sort((a, b) => {
      if (a.type !== b.type) return a.type === "folder" ? -1 : 1;
      const an = a.type === "folder" ? a.name : a.entry.name;
      const bn = b.type === "folder" ? b.name : b.entry.name;
      return an.localeCompare(bn);
    });
  };
  finalize(root);
  return root;
}

function collectUnaddedPaths(node: TreeNode, out: string[]): void {
  if (node.type === "file") {
    if (!node.alreadyAdded) out.push(node.entry.relative_path);
  } else {
    for (const c of node.children) collectUnaddedPaths(c, out);
  }
}

const BULK_CONCURRENCY = 4;
// Cap rendered errors to keep the panel from janking on a folder with
// thousands of failures (e.g., a misconfigured TEST_VIDEOS_DIR).
const MAX_RENDERED_ERRORS = 100;

async function runBulk<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  let i = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      await worker(items[idx]);
    }
  });
  await Promise.all(runners);
}

export function TestVideoBrowser({
  incidentId,
  entries,
  registeredFilenames,
}: TestVideoBrowserProps) {
  const qc = useQueryClient();
  const registerFromPath = useRegisterFromPath(incidentId);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkRunning, setBulkRunning] = useState(false);
  const [progress, setProgress] = useState({ done: 0, total: 0, failed: 0 });
  const [errors, setErrors] = useState<{ path: string; message: string }[]>([]);

  const root = useMemo(
    () => buildTree(entries, registeredFilenames),
    [entries, registeredFilenames]
  );

  const allUnadded = useMemo(() => {
    const out: string[] = [];
    collectUnaddedPaths(root, out);
    return out;
  }, [root]);

  const selectedCount = selected.size;
  const allSelected =
    allUnadded.length > 0 && allUnadded.every((p) => selected.has(p));

  function toggleOne(path: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }

  function setManyChecked(paths: string[], checked: boolean) {
    setSelected((prev) => {
      const next = new Set(prev);
      for (const p of paths) {
        if (checked) next.add(p);
        else next.delete(p);
      }
      return next;
    });
  }

  function selectAllUnadded() {
    setSelected(new Set(allUnadded));
  }

  function clearSelection() {
    setSelected(new Set());
  }

  async function registerSelected() {
    const paths = Array.from(selected);
    if (paths.length === 0) return;
    setBulkRunning(true);
    setProgress({ done: 0, total: paths.length, failed: 0 });
    setErrors([]);
    const newErrors: { path: string; message: string }[] = [];

    await runBulk(paths, BULK_CONCURRENCY, async (path) => {
      try {
        await registerFromPath.mutateAsync(path);
        setProgress((p) => ({ ...p, done: p.done + 1 }));
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        newErrors.push({ path, message });
        setProgress((p) => ({ ...p, done: p.done + 1, failed: p.failed + 1 }));
      }
    });

    setErrors(newErrors);
    setSelected(new Set());
    setBulkRunning(false);
    // Single invalidation at the end avoids N refetches during the batch.
    qc.invalidateQueries({ queryKey: ["incident", incidentId, "videos"] });
    qc.invalidateQueries({ queryKey: ["incidents"] });
  }

  return (
    <div className="border border-border rounded-md bg-panel p-3">
      <div className="flex items-center gap-2 mb-2">
        <FolderInput size={14} className="text-ink-secondary" />
        <h3 className="text-sm font-medium">From /test-videos</h3>
        <span className="text-xs text-ink-tertiary">
          dev: hardlink, no copy
        </span>
        <span className="text-xs text-ink-tertiary ml-auto">
          {root.fileCount} file{root.fileCount === 1 ? "" : "s"} · {allUnadded.length} unadded
        </span>
      </div>

      <div className="flex items-center gap-2 mb-2 pb-2 border-b border-border">
        <Button
          size="sm"
          variant="ghost"
          disabled={bulkRunning || allUnadded.length === 0}
          onClick={() => (allSelected ? clearSelection() : selectAllUnadded())}
        >
          {allSelected ? "Clear selection" : "Select all unadded"}
        </Button>
        <span className="text-xs text-ink-tertiary font-mono">
          Selected: {selectedCount}
        </span>
        <div className="ml-auto flex items-center gap-2">
          {bulkRunning && (
            <span className="text-xs text-ink-secondary font-mono">
              Registering {progress.done}/{progress.total}
              {progress.failed > 0 ? ` · ${progress.failed} failed` : ""}
            </span>
          )}
          <Button
            size="sm"
            variant="primary"
            disabled={bulkRunning || selectedCount === 0}
            onClick={() => void registerSelected()}
          >
            {bulkRunning
              ? "Registering…"
              : `Register selected${selectedCount > 0 ? ` (${selectedCount})` : ""}`}
          </Button>
        </div>
      </div>

      <ul className="space-y-0.5">
        {root.children.map((child, i) => (
          <TreeRow
            key={treeKey(child, i)}
            node={child}
            depth={0}
            selected={selected}
            bulkRunning={bulkRunning}
            onToggleFile={toggleOne}
            onToggleFolder={setManyChecked}
            onRegisterOne={(path) => registerFromPath.mutate(path)}
            registerPending={registerFromPath.isPending && !bulkRunning}
          />
        ))}
      </ul>

      {errors.length > 0 && (
        <div className="mt-3 border border-status-failed/30 bg-status-failed/5 rounded p-2 text-xs">
          <div className="text-status-failed font-medium mb-1">
            {errors.length} registration{errors.length === 1 ? "" : "s"} failed
          </div>
          <ul className="space-y-0.5">
            {errors.slice(0, MAX_RENDERED_ERRORS).map((e) => (
              <li key={e.path} className="font-mono text-ink-secondary">
                <span className="text-status-failed">{e.path}</span>: {e.message}
              </li>
            ))}
          </ul>
          {errors.length > MAX_RENDERED_ERRORS && (
            <div className="mt-1 text-ink-tertiary">
              … and {errors.length - MAX_RENDERED_ERRORS} more
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function treeKey(node: TreeNode, i: number): string {
  if (node.type === "folder") return `f:${node.path || `__root_${i}`}`;
  return `v:${node.entry.relative_path}`;
}

interface TreeRowProps {
  node: TreeNode;
  depth: number;
  selected: Set<string>;
  bulkRunning: boolean;
  onToggleFile: (path: string) => void;
  onToggleFolder: (paths: string[], checked: boolean) => void;
  onRegisterOne: (path: string) => void;
  registerPending: boolean;
}

function TreeRow(props: TreeRowProps) {
  const { node, depth } = props;
  if (node.type === "folder") return <FolderRow {...props} node={node} />;
  return <FileRow {...props} node={node} depth={depth} />;
}

function FolderRow({
  node,
  depth,
  selected,
  bulkRunning,
  onToggleFile,
  onToggleFolder,
  onRegisterOne,
  registerPending,
}: TreeRowProps & { node: FolderNode }) {
  const [expanded, setExpanded] = useState(depth === 0);

  const unaddedPaths = useMemo(() => {
    const out: string[] = [];
    collectUnaddedPaths(node, out);
    return out;
  }, [node]);

  const allFolderSelected =
    unaddedPaths.length > 0 && unaddedPaths.every((p) => selected.has(p));
  const someFolderSelected = unaddedPaths.some((p) => selected.has(p));

  return (
    <li>
      <div
        className="flex items-center gap-2 py-1 hover:bg-card/40 rounded px-1"
        style={{ paddingLeft: depth * 16 + 4 }}
      >
        <button
          className="text-ink-tertiary hover:text-ink-secondary"
          onClick={() => setExpanded((e) => !e)}
          title={expanded ? "Collapse" : "Expand"}
        >
          {expanded ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
        </button>
        <input
          type="checkbox"
          className="accent-accent"
          checked={allFolderSelected}
          ref={(el) => {
            if (el) el.indeterminate = !allFolderSelected && someFolderSelected;
          }}
          disabled={bulkRunning || unaddedPaths.length === 0}
          onChange={(e) => onToggleFolder(unaddedPaths, e.target.checked)}
          title={
            unaddedPaths.length === 0
              ? "All files in this folder already added"
              : `Select ${unaddedPaths.length} unadded file${unaddedPaths.length === 1 ? "" : "s"}`
          }
        />
        <Folder size={12} className="text-ink-tertiary" />
        <span className="text-sm font-medium">{node.name}</span>
        <span className="text-xs text-ink-tertiary font-mono">
          {node.fileCount}
          {node.unaddedCount < node.fileCount
            ? ` (${node.fileCount - node.unaddedCount} added)`
            : ""}
        </span>
      </div>
      {expanded && (
        <ul className="space-y-0.5">
          {node.children.map((child, i) => (
            <TreeRow
              key={treeKey(child, i)}
              node={child}
              depth={depth + 1}
              selected={selected}
              bulkRunning={bulkRunning}
              onToggleFile={onToggleFile}
              onToggleFolder={onToggleFolder}
              onRegisterOne={onRegisterOne}
              registerPending={registerPending}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

function FileRow({
  node,
  depth,
  selected,
  bulkRunning,
  onToggleFile,
  onRegisterOne,
  registerPending,
}: TreeRowProps & { node: FileNode }) {
  const path = node.entry.relative_path;
  const isSelected = selected.has(path);
  return (
    <li>
      <div
        className={cn(
          "flex items-center gap-2 py-0.5 hover:bg-card/40 rounded px-1",
          node.alreadyAdded && "opacity-60"
        )}
        style={{ paddingLeft: depth * 16 + 22 }}
      >
        <input
          type="checkbox"
          className="accent-accent"
          checked={isSelected}
          disabled={node.alreadyAdded || bulkRunning}
          onChange={() => onToggleFile(path)}
          title={node.alreadyAdded ? "Already added" : "Select"}
        />
        <span
          className="font-mono text-xs text-ink-secondary truncate flex-1"
          title={node.entry.relative_path}
        >
          {node.entry.name}
        </span>
        <span className="text-xs text-ink-tertiary font-mono shrink-0">
          {(node.entry.size_bytes / 1e6).toFixed(1)} MB
        </span>
        <Button
          size="sm"
          variant={node.alreadyAdded ? "ghost" : "secondary"}
          disabled={node.alreadyAdded || bulkRunning || registerPending}
          onClick={() => onRegisterOne(path)}
        >
          {node.alreadyAdded ? "Added" : "Register"}
        </Button>
      </div>
    </li>
  );
}
