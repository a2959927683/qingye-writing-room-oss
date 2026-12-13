import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { textToParagraphs } from "../../../shared/text";
import type {
  ArchiveEntry,
  CompareChapterDiff,
  StoryLineSummary,
  VersionCompareResult,
  VersionDiffStatus,
} from "../../../shared/types";
import {
  ChapterIcon,
  ClockIcon,
  EyeIcon,
  FrameIcon,
  LoreIcon,
  RefreshIcon,
  WarningIcon,
} from "../../components/icons";
import { Modal } from "../../components/Modal";
import { ActionGuard } from "../../lib/action-guard";
import { api, errorMessage } from "../../lib/api";
import "./compare.css";

export interface VersionCompareModalProps {
  open: boolean;
  bookId: string;
  activeLineId: string;
  onClose: () => void;
}

type CompareMode = "lines" | "commits";

interface AlignedDiffRow {
  kind: "same" | "deleted" | "added" | "changed";
  left: string | null;
  right: string | null;
}

const STATUS_META: Record<VersionDiffStatus, { label: string; chipClass: string }> = {
  added: { label: "新增", chipClass: "chip-success" },
  deleted: { label: "删除", chipClass: "chip-danger" },
  modified: { label: "已改", chipClass: "chip-warning" },
  unchanged: { label: "未变", chipClass: "chip-muted" },
};

function alignParagraphDiff(leftText: string, rightText: string): AlignedDiffRow[] {
  const left = textToParagraphs(leftText);
  const right = textToParagraphs(rightText);

  let prefix = 0;
  while (prefix < left.length && prefix < right.length && left[prefix] === right[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < left.length - prefix &&
    suffix < right.length - prefix &&
    left[left.length - 1 - suffix] === right[right.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const rows: AlignedDiffRow[] = [];
  for (let i = 0; i < prefix; i += 1) {
    rows.push({ kind: "same", left: left[i]!, right: right[i]! });
  }

  const midLeft = left.slice(prefix, left.length - suffix);
  const midRight = right.slice(prefix, right.length - suffix);

  type Op = { kind: "same" | "delete" | "insert"; text: string };
  const ops: Op[] = [];

  if ((midLeft.length + 1) * (midRight.length + 1) <= 160_000) {
    const width = midRight.length + 1;
    const dp = new Uint32Array((midLeft.length + 1) * width);
    for (let i = midLeft.length - 1; i >= 0; i -= 1) {
      for (let j = midRight.length - 1; j >= 0; j -= 1) {
        const idx = i * width + j;
        dp[idx] =
          midLeft[i] === midRight[j]
            ? 1 + dp[idx + width + 1]!
            : Math.max(dp[idx + width]!, dp[idx + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < midLeft.length || j < midRight.length) {
      if (i < midLeft.length && j < midRight.length && midLeft[i] === midRight[j]) {
        ops.push({ kind: "same", text: midLeft[i]! });
        i += 1;
        j += 1;
      } else if (
        i < midLeft.length &&
        (j === midRight.length || dp[(i + 1) * width + j]! >= dp[i * width + j + 1]!)
      ) {
        ops.push({ kind: "delete", text: midLeft[i]! });
        i += 1;
      } else {
        ops.push({ kind: "insert", text: midRight[j]! });
        j += 1;
      }
    }
  } else {
    for (const text of midLeft) ops.push({ kind: "delete", text });
    for (const text of midRight) ops.push({ kind: "insert", text });
  }

  let cursor = 0;
  while (cursor < ops.length) {
    const op = ops[cursor]!;
    if (op.kind === "same") {
      rows.push({ kind: "same", left: op.text, right: op.text });
      cursor += 1;
      continue;
    }
    const deleted: string[] = [];
    const inserted: string[] = [];
    while (cursor < ops.length && ops[cursor]!.kind !== "same") {
      const cur = ops[cursor]!;
      if (cur.kind === "delete") deleted.push(cur.text);
      else inserted.push(cur.text);
      cursor += 1;
    }
    const pairCount = Math.max(deleted.length, inserted.length);
    for (let k = 0; k < pairCount; k += 1) {
      const l = deleted[k] ?? null;
      const r = inserted[k] ?? null;
      const kind: AlignedDiffRow["kind"] =
        l !== null && r !== null ? "changed" : l !== null ? "deleted" : "added";
      rows.push({ kind, left: l, right: r });
    }
  }

  for (let i = left.length - suffix; i < left.length; i += 1) {
    rows.push({ kind: "same", left: left[i]!, right: left[i]! });
  }
  return rows;
}

function formatArchiveOption(entry: ArchiveEntry): string {
  const shortHash = entry.hash.slice(0, 7);
  const label = entry.message?.trim() || "自动存档";
  return `${shortHash} · ${label}`;
}

export function VersionCompareModal({
  open,
  bookId,
  activeLineId,
  onClose,
}: VersionCompareModalProps): ReactNode {
  const [mode, setMode] = useState<CompareMode>("lines");
  const [lines, setLines] = useState<StoryLineSummary[]>([]);
  const [archives, setArchives] = useState<ArchiveEntry[]>([]);
  const [leftLineId, setLeftLineId] = useState("");
  const [rightLineId, setRightLineId] = useState("");
  const [leftCommit, setLeftCommit] = useState("");
  const [rightCommit, setRightCommit] = useState("");
  const [loadingSources, setLoadingSources] = useState(false);
  const [comparing, setComparing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<VersionCompareResult | null>(null);
  const [selectedChapterId, setSelectedChapterId] = useState<string | null>(null);

  const guardRef = useRef<ActionGuard | null>(null);
  if (!guardRef.current) {
    guardRef.current = new ActionGuard();
  }

  useEffect(() => {
    const guard = guardRef.current!;
    if (!open) {
      guard.invalidate("compare-load");
      guard.invalidate("compare-run");
      setComparing(false);
      setLoadingSources(false);
      setError(null);
      return;
    }

    let cancelled = false;
    setLoadingSources(true);
    setError(null);
    setResult(null);
    setSelectedChapterId(null);

    Promise.all([
      api<{ lines: StoryLineSummary[] }>(`/api/books/${encodeURIComponent(bookId)}/lines`),
      api<{ archives: ArchiveEntry[] }>(`/api/books/${encodeURIComponent(bookId)}/archives`),
    ])
      .then(([linesRes, archivesRes]) => {
        if (cancelled) return;
        const nextLines = linesRes.lines ?? [];
        const nextArchives = archivesRes.archives ?? [];
        setLines(nextLines);
        setArchives(nextArchives);

        const defaultLeftLine =
          nextLines.find((line) => line.id === activeLineId)?.id ?? nextLines[0]?.id ?? "";
        const defaultRightLine =
          nextLines.find((line) => line.id !== defaultLeftLine)?.id ?? defaultLeftLine;
        setLeftLineId(defaultLeftLine);
        setRightLineId(defaultRightLine);

        const defaultRightCommit = nextArchives[0]?.hash ?? "";
        const defaultLeftCommit = nextArchives[1]?.hash ?? defaultRightCommit;
        setLeftCommit(defaultLeftCommit);
        setRightCommit(defaultRightCommit);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(errorMessage(err, "加载剧情线和历史存档失败"));
      })
      .finally(() => {
        if (!cancelled) setLoadingSources(false);
      });

    return () => {
      cancelled = true;
      guard.invalidate("compare-run");
    };
  }, [open, bookId, activeLineId]);

  const leftRef = mode === "lines" ? (leftLineId ? `line:${leftLineId}` : "") : (leftCommit ? `commit:${leftCommit}` : "");
  const rightRef = mode === "lines" ? (rightLineId ? `line:${rightLineId}` : "") : (rightCommit ? `commit:${rightCommit}` : "");

  async function runCompare(customLeft?: string, customRight?: string): Promise<void> {
    const lRef = customLeft ?? leftRef;
    const rRef = customRight ?? rightRef;
    if (!lRef || !rRef) {
      setError(mode === "lines" ? "请先选择要对比的两条剧情线" : "请先选择要对比的两个历史存档");
      return;
    }
    const guard = guardRef.current!;
    const round = guard.begin({ scope: "compare-run", objectId: "compare" });
    if (!round) return;

    setComparing(true);
    setError(null);
    try {
      const params = new URLSearchParams({ left: lRef, right: rRef });
      const data = await api<VersionCompareResult>(
        `/api/books/${encodeURIComponent(bookId)}/compare?${params.toString()}`,
      );
      if (!guard.isCurrent(round)) return;
      setResult(data);
      const preferred =
        data.chapters.find((ch) => ch.status !== "unchanged") ?? data.chapters[0] ?? null;
      setSelectedChapterId(preferred?.chapterId ?? null);
    } catch (err) {
      if (!guard.isCurrent(round)) return;
      setError(errorMessage(err, "版本对比失败，请稍后重试"));
    } finally {
      guard.finish(round);
      setComparing(false);
    }
  }

  const selectedChapter: CompareChapterDiff | null = useMemo(() => {
    if (!result || !selectedChapterId) return null;
    return result.chapters.find((ch) => ch.chapterId === selectedChapterId) ?? null;
  }, [result, selectedChapterId]);

  const diffRows = useMemo(() => {
    if (!selectedChapter) return [];
    return alignParagraphDiff(selectedChapter.leftText, selectedChapter.rightText);
  }, [selectedChapter]);

  return (
    <Modal open={open} title="版本对比" onClose={onClose}>
      <div className="compare-modal">
        <div className="alert alert-warning compare-readonly-banner" role="note">
          <EyeIcon size="md" className="alert-icon" />
          <span>只读对比视图 · 不修改任何剧情线或存档，不执行自动合并</span>
        </div>

        <div className="compare-mode-bar" role="tablist" aria-label="对比模式">
          <button
            type="button"
            role="tab"
            aria-selected={mode === "lines"}
            className={`btn btn-sm ${mode === "lines" ? "btn-primary" : "btn-outline"}`}
            onClick={() => {
              setMode("lines");
              setResult(null);
              setError(null);
            }}
          >
            <FrameIcon size="sm" />
            <span>对比两条剧情线</span>
          </button>

          <button
            type="button"
            role="tab"
            aria-selected={mode === "commits"}
            className={`btn btn-sm ${mode === "commits" ? "btn-primary" : "btn-outline"}`}
            onClick={() => {
              setMode("commits");
              setResult(null);
              setError(null);
            }}
          >
            <ClockIcon size="sm" />
            <span>对比两个历史存档</span>
          </button>
        </div>

        <div className="compare-selectors">
          {mode === "lines" ? (
            <>
              <label className="field">
                <span className="label">左侧（基准剧情线）</span>
                <select
                  className="select"
                  value={leftLineId}
                  onChange={(event) => setLeftLineId(event.target.value)}
                  disabled={loadingSources || comparing || lines.length === 0}
                >
                  {lines.length === 0 ? (
                    <option value="">暂无剧情线</option>
                  ) : (
                    lines.map((line) => (
                      <option key={line.id} value={line.id}>
                        {line.name}（{line.doneChapterCount} 章已完）
                      </option>
                    ))
                  )}
                </select>
              </label>

              <label className="field">
                <span className="label">右侧（对比剧情线）</span>
                <select
                  className="select"
                  value={rightLineId}
                  onChange={(event) => setRightLineId(event.target.value)}
                  disabled={loadingSources || comparing || lines.length === 0}
                >
                  {lines.length === 0 ? (
                    <option value="">暂无剧情线</option>
                  ) : (
                    lines.map((line) => (
                      <option key={line.id} value={line.id}>
                        {line.name}（{line.doneChapterCount} 章已完）
                      </option>
                    ))
                  )}
                </select>
              </label>
            </>
          ) : (
            <>
              <label className="field">
                <span className="label">左侧（较早存档）</span>
                <select
                  className="select"
                  value={leftCommit}
                  onChange={(event) => setLeftCommit(event.target.value)}
                  disabled={loadingSources || comparing || archives.length === 0}
                >
                  {archives.length === 0 ? (
                    <option value="">暂无历史存档</option>
                  ) : (
                    archives.map((entry) => (
                      <option key={entry.hash} value={entry.hash}>
                        {formatArchiveOption(entry)}
                      </option>
                    ))
                  )}
                </select>
              </label>

              <label className="field">
                <span className="label">右侧（目标存档）</span>
                <select
                  className="select"
                  value={rightCommit}
                  onChange={(event) => setRightCommit(event.target.value)}
                  disabled={loadingSources || comparing || archives.length === 0}
                >
                  {archives.length === 0 ? (
                    <option value="">暂无历史存档</option>
                  ) : (
                    archives.map((entry) => (
                      <option key={entry.hash} value={entry.hash}>
                        {formatArchiveOption(entry)}
                      </option>
                    ))
                  )}
                </select>
              </label>
            </>
          )}

          <div className="compare-run-wrap">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void runCompare()}
              disabled={loadingSources || comparing || !leftRef || !rightRef}
            >
              {comparing ? <span className="spinner" aria-hidden="true" /> : <RefreshIcon size="sm" />}
              <span>开始对比</span>
            </button>
          </div>
        </div>

        {error ? (
          <div className="alert alert-error" role="alert">
            <WarningIcon size="md" className="alert-icon" />
            <span>{error}</span>
          </div>
        ) : null}

        {loadingSources ? (
          <div className="compare-loading">正在加载剧情线与历史存档…</div>
        ) : null}

        {result ? (
          <div className="compare-results">
            <div className="compare-summary-grid">
              <section className="compare-summary-card" aria-label="框架差异摘要">
                <div className="compare-card-head">
                  <FrameIcon size="sm" />
                  <span>框架差异</span>
                </div>
                <div className="compare-summary-chips">
                  <span className="chip chip-success">
                    新增章 {result.frameworkDiff.addedChapters.length}
                  </span>
                  <span className="chip chip-danger">
                    删除章 {result.frameworkDiff.deletedChapters.length}
                  </span>
                  <span className="chip chip-warning">
                    章纲改动 {result.frameworkDiff.changedOutlines.length}
                  </span>
                </div>
                {result.frameworkDiff.addedChapters.length +
                  result.frameworkDiff.deletedChapters.length +
                  result.frameworkDiff.changedOutlines.length ===
                0 ? (
                  <p className="meta-text">两个版本的章节框架与章纲一致。</p>
                ) : (
                  <ul className="compare-diff-notes">
                    {result.frameworkDiff.addedChapters.map((item) => (
                      <li key={`add-${item}`} className="compare-note-added">
                        + 新增：{item}
                      </li>
                    ))}
                    {result.frameworkDiff.deletedChapters.map((item) => (
                      <li key={`del-${item}`} className="compare-note-deleted">
                        - 删除：{item}
                      </li>
                    ))}
                    {result.frameworkDiff.changedOutlines.map((item) => (
                      <li key={`mod-${item}`} className="compare-note-modified">
                        ~ 章纲变动：{item}
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section className="compare-summary-card" aria-label="资料库差异摘要">
                <div className="compare-card-head">
                  <LoreIcon size="sm" />
                  <span>资料库差异</span>
                </div>
                <div className="compare-summary-chips">
                  <span className="chip chip-success">新增 {result.loreDiff.added.length}</span>
                  <span className="chip chip-danger">删除 {result.loreDiff.deleted.length}</span>
                  <span className="chip chip-warning">已改 {result.loreDiff.modified.length}</span>
                </div>
                {result.loreDiff.added.length +
                  result.loreDiff.deleted.length +
                  result.loreDiff.modified.length ===
                0 ? (
                  <p className="meta-text">两个版本的资料卡完全一致。</p>
                ) : (
                  <ul className="compare-diff-notes">
                    {result.loreDiff.added.map((item) => (
                      <li key={`lore-add-${item}`} className="compare-note-added">
                        + 新增：{item}
                      </li>
                    ))}
                    {result.loreDiff.deleted.map((item) => (
                      <li key={`lore-del-${item}`} className="compare-note-deleted">
                        - 删除：{item}
                      </li>
                    ))}
                    {result.loreDiff.modified.map((item) => (
                      <li key={`lore-mod-${item}`} className="compare-note-modified">
                        ~ 修改：{item}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>

            <section className="compare-chapters-section" aria-label="章节差异列表">
              <div className="compare-card-head">
                <ChapterIcon size="sm" />
                <span>章节对照（{result.chapters.length} 章）</span>
              </div>

              {result.chapters.length === 0 ? (
                <div className="compare-empty">当前对比的两个版本暂无章节正文。</div>
              ) : (
                <div className="compare-chapter-list">
                  {result.chapters.map((chapter) => {
                    const meta = STATUS_META[chapter.status];
                    const isSelected = chapter.chapterId === selectedChapterId;
                    return (
                      <button
                        key={chapter.chapterId}
                        type="button"
                        className={`compare-chapter-item${isSelected ? " is-selected" : ""}`}
                        onClick={() => setSelectedChapterId(chapter.chapterId)}
                        aria-pressed={isSelected}
                      >
                        <div className="compare-chapter-main">
                          <span className="compare-chapter-title">
                            第 {chapter.chapterNumber} 章 · {chapter.title}
                          </span>
                          <span className="meta-text">
                            {chapter.leftWordCount} 字 → {chapter.rightWordCount} 字 · {chapter.summary}
                          </span>
                        </div>
                        <span className={`chip ${meta.chipClass}`}>{meta.label}</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </section>

            {selectedChapter ? (
              <section className="compare-diff-viewer" aria-label="段落级双栏对比">
                <header className="compare-viewer-head">
                  <span className="compare-chapter-title">
                    第 {selectedChapter.chapterNumber} 章 · {selectedChapter.title}
                  </span>
                  <span className={`chip ${STATUS_META[selectedChapter.status].chipClass}`}>
                    {STATUS_META[selectedChapter.status].label}
                  </span>
                </header>

                <div className="compare-columns-header">
                  <div className="compare-col-label">{result.leftLabel}</div>
                  <div className="compare-col-label">{result.rightLabel}</div>
                </div>

                {diffRows.length === 0 ? (
                  <div className="compare-empty">两侧本章正文均为空。</div>
                ) : (
                  <div className="compare-diff-rows">
                    {diffRows.map((row, index) => (
                      <div key={index} className={`compare-diff-row is-${row.kind}`}>
                        <div
                          className={`compare-cell compare-cell-left${
                            row.kind === "deleted" || row.kind === "changed" ? " is-deleted" : ""
                          }${row.left === null ? " is-empty" : ""}`}
                        >
                          <span className="compare-mobile-col-tag">{result.leftLabel}</span>
                          {row.left !== null ? (
                            <p className="compare-para-text">{row.left}</p>
                          ) : (
                            <p className="compare-para-placeholder">（左侧无此段）</p>
                          )}
                        </div>

                        <div
                          className={`compare-cell compare-cell-right${
                            row.kind === "added" || row.kind === "changed" ? " is-added" : ""
                          }${row.right === null ? " is-empty" : ""}`}
                        >
                          <span className="compare-mobile-col-tag">{result.rightLabel}</span>
                          {row.right !== null ? (
                            <p className="compare-para-text">{row.right}</p>
                          ) : (
                            <p className="compare-para-placeholder">（右侧无此段）</p>
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            ) : null}
          </div>
        ) : null}

        <div className="modal-actions">
          <button type="button" className="btn btn-quiet" onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </Modal>
  );
}
