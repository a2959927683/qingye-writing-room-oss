import { useRef, useState, type FormEvent, type ReactNode } from "react";
import type { ArchiveEntry } from "../../../shared/types";
import { Modal } from "../../components/Modal";
import { CheckIcon, ClockIcon, CloseIcon, RefreshIcon, WarningIcon } from "../../components/icons";
import { useToast } from "../../context/Toast";
import { api, jsonBody } from "../../lib/api";
import { formatDateTime } from "../../lib/format";
import { forkLineFromArchive } from "../lines/lines-api";
import type { PrepareArchive } from "../../pages/chapter-autosave";
import "./archive-panel.css";

interface ManualArchiveResponse {
  lineId: string;
  archive: string;
  created: boolean;
  alreadyCurrent: boolean;
  archives: ArchiveEntry[];
}

interface RestoreArchiveResponse {
  archive: string;
  safetyArchive: string;
  message: string;
  archives: ArchiveEntry[];
}

export function ArchivePanel({
  bookId,
  archives,
  onArchivesUpdated,
  prepareArchive,
  onRestored,
  onForkedLine,
  onOpenCompare,
  insideDrawer = false,
  onCloseDrawer,
}: {
  bookId: string;
  archives: ArchiveEntry[];
  onArchivesUpdated: (next: ArchiveEntry[]) => void;
  prepareArchive: PrepareArchive;
  onRestored: () => Promise<void> | void;
  onForkedLine?: (lineId: string) => Promise<void> | void;
  onOpenCompare?: () => void;
  insideDrawer?: boolean;
  onCloseDrawer?: () => void;
}): ReactNode {
  const [name, setName] = useState("");
  const [creating, setCreating] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [confirmTarget, setConfirmTarget] = useState<ArchiveEntry | null>(null);
  const [forkTarget, setForkTarget] = useState<ArchiveEntry | null>(null);
  const [forkName, setForkName] = useState("");
  const [forking, setForking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busyRef = useRef(false);
  const { showToast } = useToast();

  async function handleCreate(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busyRef.current) return;
    if (!name.trim()) {
      setError("请填写一个存档点名称");
      return;
    }
    busyRef.current = true;
    setCreating(true);
    setError(null);
    try {
      const prepared = await prepareArchive();
      const res = await api<ManualArchiveResponse>(`/api/books/${bookId}/archives`, {
        method: "POST",
        body: jsonBody({ ...prepared.params, name: name.trim() }),
      });
      if (prepared.isCurrent()) {
        onArchivesUpdated(res.archives);
        if (res.lineId !== prepared.params.targetLineId) await onForkedLine?.(res.lineId);
      }
      if (res.alreadyCurrent) {
        showToast("当前内容与上次相同手动存档一致，已保留现有存档点", "info");
      } else {
        setName("");
        showToast("手动存档点已保存", "success");
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "保存手动存档点失败，请重试");
    } finally {
      setCreating(false);
      busyRef.current = false;
    }
  }

  async function handleConfirmRestore(): Promise<void> {
    if (!confirmTarget || busyRef.current) return;
    busyRef.current = true;
    setRestoring(true);
    setError(null);
    try {
      const prepared = await prepareArchive();
      const res = await api<RestoreArchiveResponse>(
        `/api/books/${bookId}/archives/${confirmTarget.hash}/restore`,
        { method: "POST", body: jsonBody(prepared.params) },
      );
      setConfirmTarget(null);
      if (prepared.isCurrent()) {
        onArchivesUpdated(res.archives);
        await onRestored();
      }
      showToast("已恢复整本书，并自动留存“恢复前”快照", "success");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "恢复整书失败，请重试");
    } finally {
      setRestoring(false);
      busyRef.current = false;
    }
  }

  async function handleConfirmFork(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!forkTarget || busyRef.current) return;
    const clean = forkName.trim();
    if (!clean) {
      setError("请给新剧情线起个名字");
      return;
    }
    busyRef.current = true;
    setForking(true);
    setError(null);
    try {
      const prepared = await prepareArchive();
      const res = await forkLineFromArchive(bookId, forkTarget.hash, clean);
      setForkTarget(null);
      setForkName("");
      showToast(`已从存档分出新剧情线「${res.line.name}」`, "success");
      if (prepared.isCurrent()) await onForkedLine?.(res.line.id);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "从存档分线失败，请重试");
    } finally {
      setForking(false);
      busyRef.current = false;
    }
  }

  return (
    <div className="archive-panel">
      <div className="chapter-rail-head">
        <span className="rail-title">存档记录</span>
        <span className="rail-count">{archives.length} 条</span>
        {onOpenCompare ? (
          <button
            type="button"
            className="btn btn-sm btn-quiet"
            onClick={onOpenCompare}
          >
            版本对比
          </button>
        ) : null}
        {insideDrawer && onCloseDrawer ? (
          <div className="rail-head-actions">
            <button
              type="button"
              className="btn btn-icon btn-sm btn-quiet"
              onClick={onCloseDrawer}
              aria-label="关闭存档记录"
            >
              <CloseIcon size="lg" />
            </button>
          </div>
        ) : null}
      </div>
      <div className={insideDrawer ? "rail-body stack-sm" : "chapter-rail-scroll stack-sm"}>
        <form className="archive-create-form" onSubmit={(event) => void handleCreate(event)}>
          <label className="field">
            <span className="label">新建命名手动存档</span>
            <div className="archive-create-row">
              <input
                className="input"
                value={name}
                maxLength={60}
                onChange={(event) => {
                  setName(event.target.value);
                  if (error) setError(null);
                }}
                placeholder="例如：第一版完稿、改写前"
                disabled={creating || restoring}
              />
              <button type="submit" className="btn btn-sm btn-primary" disabled={creating || restoring}>
                <CheckIcon size="sm" />
                {creating ? "保存中…" : "保存存档点"}
              </button>
            </div>
          </label>
          {error ? (
            <div className="alert alert-error" role="alert">
              <WarningIcon size="sm" className="alert-icon" />
              <span>{error}</span>
            </div>
          ) : null}
        </form>

        {archives.length === 0 ? (
          <div className="rail-empty">
            <ClockIcon size="lg" />
            <span>每次建书、采纳或手动保存后，这里会记一条。</span>
          </div>
        ) : (
          <ol className="archive-list">
            {archives.map((entry) => {
              const isManual = entry.isManual ?? entry.message.startsWith("手动存档：");
              return (
                <li className="archive-item" key={entry.hash}>
                  <div className="archive-item-head">
                    <div className="archive-item-meta">
                      <span className={`chip chip-tight${isManual ? " chip-success" : ""}`}>
                        {isManual ? "手动" : "自动"}
                      </span>
                      <span className="archive-time">{formatDateTime(entry.at)}</span>
                      <span className="archive-hash">{entry.hash.slice(0, 7)}</span>
                    </div>
                    <div className="row">
                      <button
                        type="button"
                        className="btn btn-sm btn-quiet archive-fork-btn"
                        onClick={() => {
                          setError(null);
                          setForkName(`分支 · ${entry.hash.slice(0, 7)}`);
                          setForkTarget(entry);
                        }}
                        disabled={creating || restoring || forking}
                      >
                        分出新线
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm btn-outline archive-restore-btn"
                        onClick={() => setConfirmTarget(entry)}
                        disabled={creating || restoring || forking}
                      >
                        <RefreshIcon size="sm" />
                        恢复
                      </button>
                    </div>
                  </div>
                  <span className="archive-message">{entry.message}</span>
                </li>
              );
            })}
          </ol>
        )}
      </div>
      <div className="rail-foot">
        <span className="hint">可以按时间和原因回看每次存档：什么时候存的、为什么存。</span>
      </div>

      <Modal
        open={confirmTarget !== null}
        title="确认恢复整本书？"
        onClose={() => { if (!restoring) setConfirmTarget(null); }}
      >
        <div className="stack">
          <p>
            即将把整本书（设置、框架、资料卡、正文与记忆本）恢复到存档「{confirmTarget?.message}」（
            <code>{confirmTarget?.hash.slice(0, 7)}</code>）。
          </p>
          <p className="hint">
            系统会先自动提交一条“恢复前”安全快照。恢复后如不满意，随时可以在存档记录里恢复回“恢复前”那条。
          </p>
          <div className="modal-actions">
            <button
              type="button"
              className="btn btn-quiet"
              onClick={() => setConfirmTarget(null)}
              disabled={restoring}
            >
              取消
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void handleConfirmRestore()}
              disabled={restoring}
            >
              <RefreshIcon size="md" />
              {restoring ? "正在恢复…" : "先留快照并恢复"}
            </button>
          </div>
        </div>
      </Modal>
      <Modal
        open={forkTarget !== null}
        title="从此存档分出新线"
        onClose={() => { if (!forking) setForkTarget(null); }}
      >
        <form className="stack" onSubmit={(event) => void handleConfirmFork(event)}>
          <p>
            将从存档「{forkTarget?.message}」（<code>{forkTarget?.hash.slice(0, 7)}</code>）建立一条独立剧情线，完整携带当时的正文、资料、框架、伏笔与记忆。
          </p>
          <label className="field">
            <span className="label">新剧情线名称</span>
            <input
              className="input"
              value={forkName}
              maxLength={80}
              onChange={(event) => setForkName(event.target.value)}
              placeholder="例如：分支二 · 另一结局"
              disabled={forking}
            />
          </label>
          <div className="modal-actions">
            <button
              type="button"
              className="btn btn-quiet"
              onClick={() => setForkTarget(null)}
              disabled={forking}
            >
              取消
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={forking || !forkName.trim()}
            >
              {forking ? "正在创建…" : "从此存档分出新线"}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
