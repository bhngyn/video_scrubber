import { useEffect, useRef, useState } from "react";
import type { SaveState } from "@/components/AutosaveIndicator";

interface AutosaveOptions<T> {
  value: T;
  initial: T;
  delayMs?: number;
  isEqual?: (a: T, b: T) => boolean;
  save: (value: T) => Promise<unknown>;
}

const defaultEqual = <T,>(a: T, b: T) => a === b;

/**
 * Debounced autosave with a SaveState the UI can render. Resets the timer when
 * `value` changes; commits when the user pauses for `delayMs`.
 *
 * Discard policy: while a save is in flight, the latest value is captured and
 * a follow-up save is enqueued so the user can keep typing without losing edits.
 */
export function useAutosave<T>({
  value,
  initial,
  delayMs = 800,
  isEqual = defaultEqual,
  save,
}: AutosaveOptions<T>) {
  const [state, setState] = useState<SaveState>("idle");
  const [error, setError] = useState<string | undefined>();
  const inFlightRef = useRef(false);
  const pendingRef = useRef<T | null>(null);
  const lastSavedRef = useRef<T>(initial);

  useEffect(() => {
    lastSavedRef.current = initial;
  }, [initial]);

  useEffect(() => {
    if (isEqual(value, lastSavedRef.current)) {
      return;
    }
    const handle = setTimeout(() => {
      void runSave(value);
    }, delayMs);
    return () => clearTimeout(handle);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value, delayMs]);

  async function runSave(v: T) {
    if (inFlightRef.current) {
      pendingRef.current = v;
      return;
    }
    inFlightRef.current = true;
    setState("saving");
    setError(undefined);
    try {
      await save(v);
      lastSavedRef.current = v;
      // If a newer value came in during the save, run again.
      if (pendingRef.current !== null && !isEqual(pendingRef.current, v)) {
        const next = pendingRef.current;
        pendingRef.current = null;
        inFlightRef.current = false;
        await runSave(next);
        return;
      }
      pendingRef.current = null;
      setState("saved");
    } catch (e) {
      setState("error");
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      inFlightRef.current = false;
    }
  }

  return { state, error };
}
