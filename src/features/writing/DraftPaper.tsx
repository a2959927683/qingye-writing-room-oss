import { memo, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { usePresenceDraft } from "../presence/PresenceProvider";
import { useToast } from "../../context/Toast";
import { countWords } from "../../../shared/text";
import { formatCount } from "../../lib/format";
import type { LiveValue } from "../../lib/live-value";

export interface DraftSource {
  stream: LiveValue<string>;

  snapshot: string | null;
}

function subscribeToSnapshot() {
  return () => {};
}

export function useDraftText({ stream, snapshot }: DraftSource) {
  return useSyncExternalStore(snapshot === null ? stream.subscribe : subscribeToSnapshot,
    snapshot === null ? stream.get : () => snapshot);
}

export function DraftWordCount(source: DraftSource) {
  return <>{formatCount(countWords(useDraftText(source)))} 字 · 草稿，未采纳</>;
}

const Paragraph = memo(function Paragraph({ text, live }: { text: string; live: boolean }) {
  if (!live) return <p className="draft-paragraph"><span className="draft-char" data-settled="true">{text}</span></p>;
  const chars = Array.from(text);
  const start = Math.max(0, chars.length - 40);
  return <p className="draft-paragraph">
    {chars.slice(0, start).join("")}
    {chars.slice(start).map((char, i) => (
      <span key={start + i} className="draft-char"
        onAnimationEnd={(event) => { event.currentTarget.dataset.settled = "true"; }}>{char}</span>
    ))}
  </p>;
});

interface DraftDiscussion {
  bookId: string;
  lineId: string;
  title: string;
  onOpen: () => void;
}

function DraftQuoteAction({ discussion, quote }: { discussion: DraftDiscussion; quote: string }) {
  const [draft, setDraft] = usePresenceDraft(discussion.bookId, discussion.lineId);
  const { showToast } = useToast();
  function discuss() {
    const prompt = `请为《${discussion.title}》草稿的这段原文提供改写建议：\n「${quote}」`;
    const next = draft ? draft + "\n\n" + prompt : prompt;
    if (next.length > 8000) {
      showToast("选段和现有消息合计超过 8000 字，请缩短选段后再引用。", "info");
      return;
    }
    setDraft(next);
    document.getSelection()?.removeAllRanges();
    discussion.onOpen();
  }
  return <div className="draft-selection-action" role="region" aria-label="草稿选中修改">
    <button type="button" className="btn btn-primary btn-sm" onPointerDown={(event) => event.preventDefault()} onClick={discuss}>
      选中修改 · 问写作助理
    </button>
  </div>;
}

interface DraftPaperProps extends DraftSource {
  discuss?: DraftDiscussion;
  scroller: RefObject<HTMLDivElement | null>;
  visible: boolean;
}

export function DraftPaper({ discuss, scroller, visible, ...source }: DraftPaperProps) {
  const [quote, setQuote] = useState("");
  const text = useDraftText(source);
  const live = source.snapshot === null;
  const body = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (!el || !visible || !live) return;
    const track = () => {
      if (el.clientHeight) follow.current = el.scrollHeight - el.clientHeight - el.scrollTop <= 24;
    };
    track();
    el.addEventListener("scroll", track, { passive: true });
    return () => el.removeEventListener("scroll", track);
  }, [scroller, visible, live]);
  useLayoutEffect(() => {
    const el = scroller.current;
    if (el && visible && live && follow.current && el.clientHeight) el.scrollTo({ top: el.scrollHeight, behavior: "instant" });
  }, [scroller, text, visible, live]);
  useEffect(() => {
    if (!discuss) return;
    const capture = () => {
      const sel = document.getSelection();
      if (sel && !sel.isCollapsed && body.current?.contains(sel.anchorNode) && body.current.contains(sel.focusNode)) {
        setQuote(sel.toString().trim());
      } else {
        setQuote("");
      }
    };
    document.addEventListener("selectionchange", capture);
    return () => document.removeEventListener("selectionchange", capture);
  }, [discuss]);
  if (!text) return <p className="draft-note">正在等第一个字…</p>;
  const paragraphs = text.split("\n").filter((line) => line.trim());
  return <><div ref={body} className={live ? "draft-body is-writing" : "draft-body"}
    aria-label="AI 草稿" aria-live="polite" aria-busy={live}>
    {paragraphs.map((line, i) => <Paragraph key={i} text={line} live={live && i === paragraphs.length - 1} />)}
    {live && <span className="draft-caret" aria-hidden="true" />}
  </div>
    {discuss && quote && <DraftQuoteAction discussion={discuss} quote={quote} />}
  </>;
}
