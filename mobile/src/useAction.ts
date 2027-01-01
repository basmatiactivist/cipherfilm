import { useCallback, useRef, useState } from "react";
import { t } from "./i18n";
import { errText } from "./errText";

/** Runs one async action at a time and keeps its error message for the screen. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const running = useRef(false);
  const run = useCallback(async (f: () => Promise<unknown>) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await f();
    } catch (e) {
      setError(errText(e, t("Something went wrong.")));
    } finally {
      running.current = false;
      setBusy(false);
    }
  }, []);
  return { busy, error, run, setError };
}

export interface ProgressBusy { label: string; progress: number; copies?: boolean }

/** The grid's and the viewer's longer tasks (share, save, move, trash): one at a time behind a progress dialog (busy),
 *  their result or error as a note. copies: the task makes copies that leave the app (Share, Save), so the wait says
 *  once that those aren't encrypted. */
export function useProgressRun(setNote: (n: { text: string }) => void) {
  const [busy, setBusy] = useState<ProgressBusy | null>(null);
  const run = async (label: string, f: (p: (done: number, total: number) => void) => Promise<string | void>, copies?: boolean) => {
    setBusy({ label, progress: 0, copies });
    try {
      const msg = await f((d, tot) => setBusy({ label, progress: tot ? d / tot : 0, copies }));
      if (msg) setNote({ text: msg });
    } catch (e) {
      setNote({ text: errText(e) });
    } finally {
      setBusy(null);
    }
  };
  return { busy, run };
}
