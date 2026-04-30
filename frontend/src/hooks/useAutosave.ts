import { useEffect, useRef, useState } from "react";
import type { SaveState } from "@/components/AutosaveIndicator";

interface AutosaveOptions<T> {
  value: T;
  initial: T;
  delayMs?: number;
  isEqual?: (a: T, b: T) => boolean;
  save: (value: T) => Promise<unknown>;
  /**
   * When true, an unmount with a pending (un-debounced) edit fires the save
   * immediately rather than dropping it. Use for inspectors that get
   * remounted on selection swap (e.g. MarkerInspector keyed on marker.id) —
   * without this, switching markers fast loses the in-flight draft.
   *
   * Default false to preserve existing call sites that don't expect a save
   * to fire on every unmount (e.g. full-page navs that abandon edits).
   */
  flushOnUnmount?: boolean;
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
  flushOnUnmount = false,
}: AutosaveOptions<T>) {
  const [state, setState] = useState<SaveState>("idle");
  const [error, setError] = useState<string | undefined>();
  const inFlightRef = useRef(false);
  const pendingRef = useRef<T | null>(null);
  const lastSavedRef = useRef<T>(initial);
  const valueRef = useRef<T>(value);
  const isEqualRef = useRef(isEqual);
  const saveRef = useRef(save);
  valueRef.current = value;
  isEqualRef.current = isEqual;
  saveRef.current = save;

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

  // Flush on unmount: if the component is being torn down and there's a
  // pending edit that hasn't been saved, fire the save once before going
  // away. Async — we don't block unmount, but the mutation is in flight by
  // the time React drops the component.
  useEffect(() => {
    if (!flushOnUnmount) return;
    return () => {
      const v = valueRef.current;
      if (!isEqualRef.current(v, lastSavedRef.current)) {
        void saveRef.current(v);
      }
    };
  }, [flushOnUnmount]);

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
