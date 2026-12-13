import { lazy, Suspense, useCallback, useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import type { SearchMatchItem } from "../../../shared/types";

const SearchReplaceModal = lazy(async () => ({ default: (await import("./SearchReplaceModal")).SearchReplaceModal }));

interface ManuscriptSearchProps {
  ref: Ref<{ open: () => void }>;
  bookId: string;
  chapterId?: string;
  parts: ReadonlyArray<{ id: string; title: string }>;
  onSelectChapter: (chapterId: string) => Promise<boolean>;
  onProposalCreated: (id: string) => void;
  onShowToast: (message: string, kind: "success") => void;
}

export function ManuscriptSearch({ ref, bookId, chapterId, parts, onSelectChapter, onProposalCreated, onShowToast }: ManuscriptSearchProps) {
  const [searchOpen, setSearchOpen] = useState(false);
  const [jumpHighlight, setJumpHighlight] = useState<SearchMatchItem | null>(null);
  const located = useRef<SearchMatchItem | null>(null);
  useImperativeHandle(ref, () => ({ open: () => setSearchOpen(true) }), []);

  const handleJumpToMatch = useCallback(
    async (match: SearchMatchItem) => {
      if (await onSelectChapter(match.chapterId)) setJumpHighlight(match);
    },
    [onSelectChapter],
  );

  useEffect(() => {
    if (!jumpHighlight || jumpHighlight.chapterId !== chapterId || located.current === jumpHighlight) return;
    located.current = jumpHighlight;
    const paragraphs = document.querySelectorAll<HTMLElement>(".paper-body .tiptap p");
    const indexed = paragraphs[jumpHighlight.paragraphIndex];
    const target = indexed?.textContent?.includes(jumpHighlight.matchText)
      ? indexed
      : Array.from(paragraphs).find((p) => p.textContent?.includes(jumpHighlight.matchText));
    target?.scrollIntoView({ block: "center" });
  }, [chapterId, jumpHighlight]);

  return (
    <>
      {jumpHighlight && jumpHighlight.chapterId === chapterId ? (
        <div className="conflict-banner notice-banner" role="status">
          <span>已定位搜索命中：「{jumpHighlight.matchText}」</span>
          <span className="spacer" />
          <button
            type="button"
            className="btn btn-sm btn-quiet"
            onClick={() => setJumpHighlight(null)}
          >
            知道了
          </button>
        </div>
      ) : null}
      <Suspense fallback={null}>
        {searchOpen ? (
          <SearchReplaceModal
            open
            bookId={bookId}
            parts={parts}
            onClose={() => setSearchOpen(false)}
            onJumpToMatch={handleJumpToMatch}
            onProposalCreated={(proposalId) => {
              setSearchOpen(false);
              onProposalCreated(proposalId);
              onShowToast("已生成批量替换待审批清单（采纳前不改正文）", "success");
            }}
          />
        ) : null}
      </Suspense>
    </>
  );
}
