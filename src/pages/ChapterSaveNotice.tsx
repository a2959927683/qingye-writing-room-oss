import { lazy, Suspense, useRef, useState, type ReactNode } from "react";
import type { ChapterContent } from "../../shared/types";
import { Modal } from "../components/Modal";
import { WarningIcon } from "../components/icons";
import type { OfflineIssueSnapshot } from "../lib/offline-store";
import { currentChapterForComparison } from "./chapter-autosave";

const ConflictMergeModal = lazy(async () => ({ default: (await import("../features/conflicts/ConflictMergeModal")).ConflictMergeModal }));

export function ChapterSaveNotice({ message, snapshot, conflict, retry, resolve }: {
  message: string;
  snapshot?: OfflineIssueSnapshot;
  conflict: boolean;
  retry: () => void;
  resolve: (
    snapshot: OfflineIssueSnapshot,
    current: ChapterContent,
    useLocal: boolean,
    mergedText?: string,
  ) => Promise<void>;
}): ReactNode {
  const [open, setOpen] = useState(false);
  const [current, setCurrent] = useState<ChapterContent | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const requestSeqRef = useRef(0);

  function closeModal(): void {
    requestSeqRef.current += 1;
    setBusy(false);
    setOpen(false);
  }

  async function compare() {
    if (!snapshot) return;
    const seq = ++requestSeqRef.current;
    setOpen(true);
    setError(null);
    setCurrent(null);
    if (!conflict) return;
    setBusy(true);
    try {
      const latest = await currentChapterForComparison(snapshot);
      if (requestSeqRef.current !== seq) return;
      setCurrent(latest);
    } catch (caught) {
      if (requestSeqRef.current !== seq) return;
      setError(caught instanceof Error ? caught.message : "服务器正文暂时读不了");
    } finally {
      if (requestSeqRef.current === seq) setBusy(false);
    }
  }

  async function confirmMerged(mergedText: string) {
    if (!snapshot || !current || busy) return;
    const seq = ++requestSeqRef.current;
    setBusy(true);
    setError(null);
    try {
      const isExactRemote = mergedText === current.text;
      const isExactLocal = mergedText === snapshot.text;
      await resolve(
        snapshot,
        current,
        isExactLocal,
        isExactRemote || isExactLocal ? undefined : mergedText,
      );
      if (requestSeqRef.current !== seq) return;
      setOpen(false);
    } catch (caught) {
      if (requestSeqRef.current !== seq) return;
      setError(caught instanceof Error ? caught.message : "合并结果没有保存，两份正文仍保留");
    } finally {
      if (requestSeqRef.current === seq) setBusy(false);
    }
  }

  return (
    <>
      <div className="conflict-banner" role="alert">
        <WarningIcon size="md" />
        <span>{message}</span>
        <span className="spacer" />
        {snapshot ? <button className="btn btn-sm btn-outline" type="button" onClick={() => void compare()}>
          {conflict ? "比较两份正文" : "查看本机暂存"}
        </button> : null}
        {!conflict ? <button className="btn btn-sm btn-outline" type="button" onClick={retry}>再存一次</button> : null}
      </div>
      {open && snapshot && conflict && current ? (
        <Suspense fallback={null}>
          <ConflictMergeModal
            open
            title="比较两份正文"
            localLabel="本机这版"
            remoteLabel="服务器这版"
            localText={snapshot.text}
            remoteText={current.text}
            busy={busy}
            error={error}
            onClose={closeModal}
            onConfirm={confirmMerged}
          />
        </Suspense>
      ) : open && snapshot ? (
        <Modal open title={conflict ? "读取服务器最新正文" : "本机暂存正文"} onClose={closeModal}>
          <div className="stack">
            <label className="field"><span className="label">本机这版</span><textarea className="textarea" rows={6} value={snapshot.text} readOnly /></label>
            {busy && !current ? <p role="status">正在读取服务器这版…</p> : null}
            {error ? <p role="alert" className="alert alert-error">{error}</p> : null}
          </div>
        </Modal>
      ) : null}
    </>
  );
}
