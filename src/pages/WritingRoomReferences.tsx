import type { ReactNode } from "react";
import type { MemoryRecordView } from "../../shared/types";
import { CloseIcon, LoreIcon } from "../components/icons";
import type { KnowledgeChapterOption } from "../features/knowledge/KnowledgePanel";
import { WritingReferences, type LoreMemoryView } from "../features/lore-ref/WritingReferences";
import type { LoreReferenceCard } from "../features/lore-ref/catalog";
import { Link } from "../lib/router";

export function WritingRoomReferences({
  bookId,
  lineId,
  cards,
  records,
  initialTab,
  knowledgeEnabled,
  knowledgeRecords,
  featuredSubjects,
  currentChapterId,
  chapters,
  loreError,
  memoryError,
  selected,
  onSelect,
  headerSlot,
  close,
}: {
  bookId: string;
  lineId?: string;
  cards: readonly LoreReferenceCard[];
  records: readonly LoreMemoryView[];
  initialTab?: "knowledge" | "lore";
  knowledgeEnabled?: boolean;
  knowledgeRecords?: readonly MemoryRecordView[];
  featuredSubjects?: readonly string[];
  currentChapterId?: string | null;
  chapters?: readonly KnowledgeChapterOption[];
  loreError: string | null;
  memoryError: string | null;
  selected: readonly string[];
  onSelect: (ids: readonly string[]) => void;
  headerSlot?: ReactNode;
  close?: () => void;
}): ReactNode {
  return <>
    <div className="lore-rail-head">
      <span className="rail-title">资料与记忆</span>
      <span className="rail-count">{cards.length} 张</span>
      <span className="spacer" />
      {close ? <button className="btn btn-icon btn-sm btn-quiet" type="button" aria-label="关闭资料" onClick={close}><CloseIcon size="lg" /></button> : null}
    </div>
    {headerSlot}
    <WritingReferences
      bookId={bookId}
      lineId={lineId}
      cards={cards}
      memoryRecords={records}
      initialTab={initialTab}
      knowledgeEnabled={knowledgeEnabled}
      knowledgeRecords={knowledgeRecords}
      featuredSubjects={featuredSubjects}
      currentChapterId={currentChapterId}
      chapters={chapters}
      loreError={loreError}
      memoryError={memoryError}
      selectedCardIds={selected}
      onSelect={onSelect}
    />
    <div className="rail-foot">
      <Link to={`/books/${bookId}/lore`} className="rail-link">
        <LoreIcon size="md" /> 打开资料库
      </Link>
    </div>
  </>;
}
