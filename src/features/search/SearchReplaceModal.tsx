import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type {
  BatchReplacePreviewResult,
  SearchManuscriptResult,
  SearchMatchItem,
} from "../../../shared/types";
import {
  ArrowRightIcon,
  CheckIcon,
  EyeIcon,
  FileTextIcon,
  WarningIcon,
} from "../../components/icons";
import { Modal } from "../../components/Modal";
import { ActionGuard } from "../../lib/action-guard";
import { api, errorMessage, jsonBody } from "../../lib/api";
import { isImeComposing } from "../../lib/dialog";
import "./search.css";

export interface SearchReplaceModalProps {
  open: boolean;
  bookId: string;
  parts: ReadonlyArray<{ id: string; title: string }>;
  onClose: () => void;
  onJumpToMatch: (match: SearchMatchItem) => void;
  onProposalCreated: (proposalId: string) => void;
}

interface GroupedChapterMatches {
  chapterId: string;
  chapterNumber: number;
  chapterTitle: string;
  partTitle: string;
  matches: SearchMatchItem[];
}

interface ReplaceProposeResponse {
  ok?: boolean;
  checklist?: { id: string };
  proposal?: { id: string };
}

type BusyAction = "search" | "preview" | "propose" | null;

function groupMatchesByChapter(matches: readonly SearchMatchItem[]): GroupedChapterMatches[] {
  const groups: GroupedChapterMatches[] = [];
  const byChapter = new Map<string, GroupedChapterMatches>();
  for (const item of matches) {
    let group = byChapter.get(item.chapterId);
    if (!group) {
      group = {
        chapterId: item.chapterId,
        chapterNumber: item.chapterNumber,
        chapterTitle: item.chapterTitle,
        partTitle: item.partTitle,
        matches: [],
      };
      byChapter.set(item.chapterId, group);
      groups.push(group);
    }
    group.matches.push(item);
  }
  return groups;
}

function renderHighlightedSnippet(snippet: string, matchText: string): ReactNode {
  if (!matchText) return snippet;
  const idx = snippet.indexOf(matchText);
  if (idx < 0) return snippet;
  return (
    <>
      {snippet.slice(0, idx)}
      <mark className="search-highlight">{snippet.slice(idx, idx + matchText.length)}</mark>
      {snippet.slice(idx + matchText.length)}
    </>
  );
}

export function SearchReplaceModal({
  open,
  bookId,
  parts,
  onClose,
  onJumpToMatch,
  onProposalCreated,
}: SearchReplaceModalProps): ReactNode {
  const [query, setQuery] = useState("");
  const [replacement, setReplacement] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [wholeWord, setWholeWord] = useState(false);
  const [partId, setPartId] = useState("");
  const [busyAction, setBusyAction] = useState<BusyAction>(null);
  const [error, setError] = useState<string | null>(null);
  const [searchResult, setSearchResult] = useState<SearchManuscriptResult | null>(null);
  const [preview, setPreview] = useState<BatchReplacePreviewResult | null>(null);
  const [createdProposalId, setCreatedProposalId] = useState<string | null>(null);

  const guardRef = useRef<ActionGuard | null>(null);
  if (!guardRef.current) {
    guardRef.current = new ActionGuard();
  }

  useEffect(() => {
    const guard = guardRef.current;
    if (!open) {
      guard?.invalidate("search-replace");
      setBusyAction(null);
      setError(null);
      setCreatedProposalId(null);
    }
    return () => {
      guard?.invalidate("search-replace");
    };
  }, [open, bookId]);

  useEffect(() => {
    setPreview(null);
    setCreatedProposalId(null);
  }, [query, replacement, caseSensitive, wholeWord, partId, bookId]);

  const groupedMatches = useMemo(
    () => (searchResult ? groupMatchesByChapter(searchResult.matches) : []),
    [searchResult],
  );

  const busy = busyAction !== null;

  async function handleSearch(): Promise<void> {
    const trimmed = query.trim();
    if (!trimmed) {
      setError("请输入要查找的关键词");
      return;
    }
    const guard = guardRef.current!;
    const round = guard.begin({ scope: "search-replace", objectId: "search" });
    if (!round) return;

    setBusyAction("search");
    setError(null);
    setCreatedProposalId(null);
    try {
      const params = new URLSearchParams({ q: query });
      if (caseSensitive) params.set("caseSensitive", "1");
      if (wholeWord) params.set("wholeWord", "1");
      if (partId) params.set("partId", partId);
      const data = await api<SearchManuscriptResult>(
        `/api/books/${encodeURIComponent(bookId)}/search?${params.toString()}`,
      );
      if (!guard.isCurrent(round)) return;
      setSearchResult(data);
    } catch (err) {
      if (!guard.isCurrent(round)) return;
      setError(errorMessage(err, "全书搜索失败，请稍后重试"));
    } finally {
      guard.finish(round);
      setBusyAction((current) => (current === "search" ? null : current));
    }
  }

  async function handlePreviewReplace(): Promise<void> {
    const trimmed = query.trim();
    if (!trimmed) {
      setError("请输入要查找的原关键词");
      return;
    }
    const guard = guardRef.current!;
    const round = guard.begin({ scope: "search-replace", objectId: "preview" });
    if (!round) return;

    setBusyAction("preview");
    setError(null);
    setCreatedProposalId(null);
    try {
      const data = await api<BatchReplacePreviewResult>(
        `/api/books/${encodeURIComponent(bookId)}/search/replace-preview`,
        {
          method: "POST",
          body: jsonBody({
            query,
            replacement,
            caseSensitive,
            wholeWord,
            partId: partId || undefined,
          }),
        },
      );
      if (!guard.isCurrent(round)) return;
      setPreview(data);
    } catch (err) {
      if (!guard.isCurrent(round)) return;
      setError(errorMessage(err, "生成替换预览失败，请稍后重试"));
    } finally {
      guard.finish(round);
      setBusyAction((current) => (current === "preview" ? null : current));
    }
  }

  async function handleProposeReplace(): Promise<void> {
    if (!preview || preview.totalMatches === 0 || preview.exceedsLimit) return;
    const guard = guardRef.current!;
    const round = guard.begin({ scope: "search-replace", objectId: "propose" });
    if (!round) return;

    setBusyAction("propose");
    setError(null);
    try {
      const data = await api<ReplaceProposeResponse>(
        `/api/books/${encodeURIComponent(bookId)}/search/replace-propose`,
        {
          method: "POST",
          body: jsonBody({
            query,
            replacement,
            caseSensitive,
            wholeWord,
            partId: partId || undefined,
          }),
        },
      );
      if (!guard.isCurrent(round)) return;
      const proposalId = data.checklist?.id ?? data.proposal?.id ?? "";
      if (!proposalId) {
        setError("替换提案创建结果缺少编号，请刷新清单查看");
        return;
      }
      setCreatedProposalId(proposalId);
      setPreview(null);
      onProposalCreated(proposalId);
    } catch (err) {
      if (!guard.isCurrent(round)) return;
      setError(errorMessage(err, "生成替换提案失败，请稍后重试"));
    } finally {
      guard.finish(round);
      setBusyAction((current) => (current === "propose" ? null : current));
    }
  }

  function handleSelectMatch(match: SearchMatchItem): void {
    onJumpToMatch(match);
    onClose();
  }

  return (
    <Modal open={open} title="全书查找与批量替换" onClose={onClose}>
      <div className="search-modal">
        <div className="search-form">
          <div className="search-inputs-grid">
            <label className="field">
              <span className="label">查找关键词</span>
              <input
                type="text"
                className="input"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !isImeComposing(event)) {
                    event.preventDefault();
                    void handleSearch();
                  }
                }}
                placeholder="输入人名、地名或关键词…"
                disabled={busy}
              />
            </label>

            <label className="field">
              <span className="label">
                <span>替换为</span>
                <span className="label-note">可选，批量替换时生效</span>
              </span>
              <input
                type="text"
                className="input"
                value={replacement}
                onChange={(event) => setReplacement(event.target.value)}
                placeholder="输入替换后的内容（留空表示删除）"
                disabled={busy}
              />
            </label>
          </div>

          <div className="search-options-row">
            <label className="search-checkbox">
              <input
                type="checkbox"
                checked={caseSensitive}
                onChange={(event) => setCaseSensitive(event.target.checked)}
                disabled={busy}
              />
              <span>区分大小写</span>
            </label>

            <label className="search-checkbox">
              <input
                type="checkbox"
                checked={wholeWord}
                onChange={(event) => setWholeWord(event.target.checked)}
                disabled={busy}
              />
              <span>整词匹配</span>
            </label>

            <label className="search-part-filter">
              <span className="sr-only">按分部筛选</span>
              <select
                className="select"
                value={partId}
                onChange={(event) => setPartId(event.target.value)}
                disabled={busy}
                aria-label="按分部筛选"
              >
                <option value="">全书所有分部</option>
                {parts.map((part) => (
                  <option key={part.id} value={part.id}>
                    {part.title}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="search-actions-row">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void handleSearch()}
              disabled={busy || !query.trim()}
            >
              {busyAction === "search" ? <span className="spinner" aria-hidden="true" /> : <FileTextIcon size="md" />}
              <span>搜索</span>
            </button>

            <button
              type="button"
              className="btn btn-outline"
              onClick={() => void handlePreviewReplace()}
              disabled={busy || !query.trim()}
            >
              {busyAction === "preview" ? <span className="spinner" aria-hidden="true" /> : <EyeIcon size="md" />}
              <span>预览批量替换</span>
            </button>

            {preview && preview.totalMatches > 0 ? (
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void handleProposeReplace()}
                disabled={busy || preview.exceedsLimit}
              >
                {busyAction === "propose" ? <span className="spinner" aria-hidden="true" /> : <CheckIcon size="md" />}
                <span>生成替换提案</span>
              </button>
            ) : null}
          </div>
        </div>

        {error ? (
          <div className="alert alert-error" role="alert">
            <WarningIcon size="md" className="alert-icon" />
            <span>{error}</span>
          </div>
        ) : null}

        {createdProposalId ? (
          <div className="alert alert-success" role="status">
            <CheckIcon size="md" className="alert-icon" />
            <span>已生成批量替换待审批提案，正式正文仍未修改；请在右侧清单中核对并采纳。</span>
          </div>
        ) : null}

        {preview ? (
          <section className="search-preview-section" aria-label="批量替换预览">
            <div className="alert alert-warning">
              <EyeIcon size="md" className="alert-icon" />
              <div className="stack-xs">
                <strong>只读批量替换预览 · 正式正文尚未修改</strong>
                <span>
                  共命中 {preview.totalMatches} 处（涉及 {preview.matchedChapters} 章）。点击“生成替换提案”后，需在待审批清单中确认采纳才会写入正文。
                </span>
              </div>
            </div>

            {preview.exceedsLimit ? (
              <div className="alert alert-error" role="alert">
                <WarningIcon size="md" className="alert-icon" />
                <span>命中数量超出单次提案上限，请先按分部缩小范围后再生成替换提案。</span>
              </div>
            ) : null}

            {preview.items.length === 0 ? (
              <div className="search-empty">当前范围内没有可替换的匹配项。</div>
            ) : (
              <div className="search-preview-list">
                {preview.items.map((item) => (
                  <article key={item.chapterId} className="search-preview-card">
                    <header className="search-group-head">
                      <span className="search-group-title">
                        第 {item.chapterNumber} 章 · {item.chapterTitle}
                      </span>
                      <span className="chip chip-accent">{item.matchCount} 处替换</span>
                    </header>
                    <div className="search-sample-list">
                      {item.samples.map((sample, index) => (
                        <div key={`${item.chapterId}-${sample.paragraphIndex}-${index}`} className="search-sample">
                          <div className="search-sample-meta">第 {sample.paragraphIndex + 1} 段抽样</div>
                          <div className="search-sample-before">
                            <span className="search-sample-tag">改前</span>
                            <span>{sample.before}</span>
                          </div>
                          <div className="search-sample-after">
                            <span className="search-sample-tag">改后</span>
                            <span>{sample.after}</span>
                          </div>
                        </div>
                      ))}
                    </div>
                  </article>
                ))}
              </div>
            )}
          </section>
        ) : null}

        {searchResult ? (
          <section className="search-results-section" aria-label="全书搜索结果">
            <div className="search-results-summary">
              <span>
                共找到 <strong>{searchResult.totalMatches}</strong> 处匹配（分布在{" "}
                <strong>{searchResult.matchedChapters}</strong> 章）
              </span>
              {searchResult.truncated ? (
                <span className="chip chip-warning">结果过多，已截断显示前 {searchResult.matches.length} 处</span>
              ) : null}
            </div>

            {groupedMatches.length === 0 ? (
              <div className="search-empty">没有在当前范围内找到匹配内容。</div>
            ) : (
              <div className="search-group-list">
                {groupedMatches.map((group) => (
                  <section key={group.chapterId} className="search-group">
                    <header className="search-group-head">
                      <div className="search-group-title-wrap">
                        <span className="search-group-title">
                          第 {group.chapterNumber} 章 · {group.chapterTitle}
                        </span>
                        {group.partTitle ? <span className="meta-text">{group.partTitle}</span> : null}
                      </div>
                      <span className="chip chip-muted">{group.matches.length} 处</span>
                    </header>

                    <div className="search-match-list">
                      {group.matches.map((match, index) => (
                        <button
                          key={`${match.chapterId}-${match.offset}-${index}`}
                          type="button"
                          className="search-match-item"
                          onClick={() => handleSelectMatch(match)}
                        >
                          <div className="search-match-body">
                            <span className="search-match-para">第 {match.paragraphIndex + 1} 段</span>
                            <span className="search-match-snippet">
                              {renderHighlightedSnippet(match.snippet, match.matchText)}
                            </span>
                          </div>
                          <ArrowRightIcon size="sm" className="search-match-arrow" />
                        </button>
                      ))}
                    </div>
                  </section>
                ))}
              </div>
            )}
          </section>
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
