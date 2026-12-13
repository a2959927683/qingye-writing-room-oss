import { preferredScrollBehavior } from "../../lib/motion";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { ImprovKind, ImprovNote, ImprovNoteStatus, TextAnchor } from "../../../shared/types";
import { quoteForDisplay } from "../../../shared/text";
import { SparkleIcon } from "../../components/icons";
import { api, errorMessage, jsonBody } from "../../lib/api";
import { useBookEvents } from "../../lib/events";
import "./writing-actions.css";

export interface ImprovReviewPanelProps {
  bookId: string;
  chapterId: string;
  lineId?: string;
  draftId?: string | null;
  initialNotes?: readonly ImprovNote[];
  readOnly?: boolean;
  onLocateQuote?: (anchor: TextAnchor) => void;
  onNoteResolved?: (result: { note: ImprovNote; proposalId?: string }) => void;
  onOpenProposal?: (proposalId: string) => void;
}

const KIND_LABELS: Record<ImprovKind, string> = {
  character: "新人物",
  event: "新事件",
  subplot: "新支线",
  setting: "新设定",
};

const STATUS_LABELS: Record<ImprovNoteStatus, string> = {
  pending: "待确认",
  promoted_lore: "已转资料卡提案",
  promoted_outline: "已写入章纲提案",
  dismissed: "已仅留正文",
};

function scrollLocateFallback(quote: string): void {
  const containers = document.querySelectorAll<HTMLElement>(".draft-body, .tiptap");
  for (const container of containers) {
    const paragraphs = Array.from(container.querySelectorAll<HTMLElement>("p"));
    const match = paragraphs.find((p) => p.textContent?.includes(quote));
    if (match) {
      match.scrollIntoView({ behavior: preferredScrollBehavior(), block: "center" });
      return;
    }
  }
}

export function ImprovReviewPanel({
  bookId,
  chapterId,
  lineId,
  draftId = null,
  initialNotes,
  readOnly = false,
  onLocateQuote,
  onNoteResolved,
  onOpenProposal,
}: ImprovReviewPanelProps): ReactNode {
  const [notes, setNotes] = useState<ImprovNote[]>(() => [...(initialNotes ?? [])]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [createdProposalId, setCreatedProposalId] = useState<string | null>(null);
  const fetchRound = useRef(0);

  const refresh = useCallback(async () => {
    if (!bookId || !chapterId) return;
    const round = ++fetchRound.current;
    const qs = new URLSearchParams();
    if (draftId) qs.set("draftId", draftId);
    if (lineId) qs.set("line", lineId);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    try {
      const data = await api<{ notes: ImprovNote[] }>(
        `/api/books/${encodeURIComponent(bookId)}/chapters/${encodeURIComponent(chapterId)}/improv-notes${suffix}`,
      );
      if (round !== fetchRound.current) return;
      setNotes(data.notes);
      setError(null);
    } catch (caught) {
      if (round !== fetchRound.current) return;
      setError(errorMessage(caught, "即兴新增内容读取失败"));
    }
  }, [bookId, chapterId, draftId, lineId]);

  useEffect(() => {
    if (initialNotes) setNotes([...initialNotes]);
    void refresh();
  }, [initialNotes, refresh]);

  useBookEvents({
    bookId,
    lineId,
    enabled: Boolean(bookId && chapterId),
    onEvent: (event) => {
      if (event.kind === "proposal" || event.kind === "manuscript") {
        void refresh();
      }
    },
    onResync: () => {
      void refresh();
    },
  });

  if (notes.length === 0 && !error) return null;

  const pendingCount = notes.filter((note) => note.status === "pending").length;

  async function resolveNote(
    noteId: string,
    action: "promote_lore" | "promote_outline" | "dismiss",
  ): Promise<void> {
    if (busyId || readOnly) return;
    setBusyId(noteId);
    setError(null);
    try {
      const qs = lineId ? `?line=${encodeURIComponent(lineId)}` : "";
      const result = await api<{ note: ImprovNote; proposalId?: string }>(
        `/api/books/${encodeURIComponent(bookId)}/improv-notes/${encodeURIComponent(noteId)}/resolve${qs}`,
        {
          method: "POST",
          body: jsonBody({ action }),
        },
      );
      setNotes((prev) => prev.map((item) => (item.id === noteId ? result.note : item)));
      if (result.proposalId) setCreatedProposalId(result.proposalId);
      onNoteResolved?.(result);
    } catch (caught) {
      setError(errorMessage(caught, "处理即兴条目失败，请重试"));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section className="improv-panel" aria-label="松自由度即兴新增内容">
      <div className="improv-panel-head">
        <span className="improv-tag">
          <SparkleIcon size="xs" />
          即兴新增 · {pendingCount > 0 ? `${pendingCount} 条待确认` : `共 ${notes.length} 条`}
        </span>
        {createdProposalId && onOpenProposal ? (
          <button
            type="button"
            className="btn btn-sm btn-outline"
            onClick={() => onOpenProposal(createdProposalId)}
          >
            查看已生成提案
          </button>
        ) : null}
      </div>

      {error ? (
        <p className="error-text" role="alert">
          {error}
        </p>
      ) : null}

      <ul className="improv-list">
        {notes.map((note) => (
          <li key={note.id} className={`improv-card is-${note.status}`}>
            <div className="improv-card-head">
              <span className="improv-kind-chip">{KIND_LABELS[note.kind]}</span>
              <strong className="improv-card-title">{note.label}</strong>
              <span className="chip">{STATUS_LABELS[note.status]}</span>
            </div>
            <p className="improv-card-desc">{note.description}</p>
            {note.anchor.quote ? (
              <button
                type="button"
                className="improv-quote-btn"
                onClick={() => {
                  if (onLocateQuote) onLocateQuote(note.anchor);
                  else scrollLocateFallback(note.anchor.quote);
                }}
              >
                定位原文：“{quoteForDisplay(note.anchor.quote)}”
              </button>
            ) : null}
            {note.status === "pending" && !readOnly ? (
              <div className="improv-card-actions">
                <button
                  type="button"
                  className="btn btn-sm btn-outline"
                  disabled={busyId !== null}
                  onClick={() => void resolveNote(note.id, "promote_lore")}
                >
                  收为设定卡
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-outline"
                  disabled={busyId !== null}
                  onClick={() => void resolveNote(note.id, "promote_outline")}
                >
                  写入章纲
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-quiet"
                  disabled={busyId !== null}
                  onClick={() => void resolveNote(note.id, "dismiss")}
                >
                  仅保留正文
                </button>
              </div>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
