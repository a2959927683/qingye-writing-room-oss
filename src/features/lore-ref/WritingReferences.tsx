import { lazy, Suspense, useState, type ReactNode } from "react";
import type { MemoryRecordView } from "../../../shared/types";
import type { KnowledgeChapterOption } from "../knowledge/KnowledgePanel";
const KnowledgePanel = lazy(() => import("../knowledge/KnowledgePanel").then((m) => ({ default: m.KnowledgePanel })));
import { filterLoreCards, type LoreReferenceCard } from "./catalog";
import "./lore-reference.css";

export type LoreMemoryView = MemoryRecordView & { loreCardDeleted?: boolean };

function ReferenceError({ message }: { message: string }): ReactNode {
  return <p className="alert alert-error" role="alert">{message}</p>;
}

function LoreDetails({ card }: { card: LoreReferenceCard }): ReactNode {
  return (
    <article className="lore-reference-item">
      <span className="chip">{card.category}</span>
      <h3 className="lore-mini-detail-name">{card.name}</h3>
      {card.aliases.length > 0 && (
        <p className="hint">别名 {card.aliases.join("、")}</p>
      )}
      {card.summary && !card.detail?.startsWith(card.summary) && <p>{card.summary}</p>}
      {card.detail && <p>{card.detail}</p>}
      {card.fields.length > 0 && (
        <dl>
          {card.fields.map((field, index) => (
            <div key={`${field.label}-${index}`}>
              <dt className="hint">{field.label}</dt>
              <dd>{field.value}</dd>
            </div>
          ))}
        </dl>
      )}
    </article>
  );
}

interface WritingReferencesProps {
  bookId?: string;
  lineId?: string;
  cards: readonly LoreReferenceCard[];
  memoryRecords?: readonly LoreMemoryView[];
  initialTab?: "knowledge" | "lore";
  knowledgeEnabled?: boolean;
  knowledgeRecords?: readonly MemoryRecordView[];
  featuredSubjects?: readonly string[];
  currentChapterId?: string | null;
  chapters?: readonly KnowledgeChapterOption[];
  loreError?: string | null;
  memoryError?: string | null;
  loreLoading?: boolean;
  memoryLoading?: boolean;
  selectedCardIds: readonly string[];
  onSelect: (cardIds: readonly string[]) => void;
  onOpenMemory?: () => void;
}

export function WritingReferences({
  bookId,
  lineId,
  cards,
  memoryRecords = [],
  initialTab = "lore",
  knowledgeEnabled = false,
  knowledgeRecords,
  featuredSubjects = [],
  currentChapterId = null,
  chapters = [],
  loreError,
  memoryError,
  loreLoading,
  memoryLoading,
  selectedCardIds,
  onSelect,
  onOpenMemory,
}: WritingReferencesProps): ReactNode {
  const [tab, setTab] = useState<"lore" | "memory" | "knowledge">(initialTab);
  const visible = tab === "knowledge" && !knowledgeEnabled ? "lore" : tab;
  const [query, setQuery] = useState("");
  const filteredCards = query.trim() ? filterLoreCards(cards, { query }) : cards;
  const selected = cards.filter((card) => selectedCardIds.includes(card.id));

  return (
    <section className="lore-reference-panel" aria-label="写作参考">
      <div className="lore-reference-controls" role="group" aria-label="切换写作参考">
        <button type="button" className="btn btn-outline" aria-label="资料卡" aria-description={`共 ${cards.length} 张`} aria-pressed={visible === "lore"} onClick={() => {
          setTab("lore");
          onSelect([]);
        }}>
          资料卡 <span className="rail-count reference-card-count" aria-hidden="true">{cards.length}</span>
        </button>
        <button type="button" className="btn btn-outline" aria-pressed={visible === "memory"} onClick={() => {
          setTab("memory");
          onSelect([]);
          onOpenMemory?.();
        }}>
          记忆本
        </button>
        {knowledgeEnabled ? (
          <button type="button" className="btn btn-outline" aria-pressed={visible === "knowledge"} onClick={() => {
            setTab("knowledge");
            onSelect([]);
          }}>
            知情
          </button>
        ) : null}
      </div>
      {visible === "lore" && cards.length > 8 && selectedCardIds.length === 0 && (
        <input className="input writing-reference-search" type="search" aria-label="搜索写作参考资料卡"
          placeholder="搜索名称、别名或内容" value={query} onChange={(event) => setQuery(event.target.value)} />
      )}
      {visible === "knowledge" && knowledgeEnabled && (
        <div className="lore-rail-body">
          {bookId ? (
            <Suspense fallback={<p className="lore-rail-empty" role="status">正在读知情记录…</p>}>
              <KnowledgePanel
                bookId={bookId}
                lineId={lineId}
                enabled={knowledgeEnabled}
                records={knowledgeRecords}
                featuredSubjects={featuredSubjects}
                currentChapterId={currentChapterId}
                chapters={chapters}
                variant="compact"
              />
            </Suspense>
          ) : (
            <p className="lore-rail-empty">暂无知情记录。</p>
          )}
        </div>
      )}
      {visible === "memory" && (
        <div className="lore-rail-body">
          {memoryError ? <ReferenceError message={memoryError} /> :
            memoryLoading ? <p className="lore-rail-empty" role="status">正在读记忆本…</p> :
            memoryRecords.length === 0 ? <p className="lore-rail-empty">这一章还没有记忆记录。</p> :
            memoryRecords.map((record) => (
              <article className="lore-reference-item" key={record.id}>
                <div className="lore-reference-controls">
                  <h3 className="lore-mini-detail-name">{record.subject}</h3>
                  {record.loreCardDeleted && <span className="chip">资料卡已删除</span>}
                </div>
                <span className="hint">
                  {record.category}{record.fromChapterNumber > 0 && ` · 从第 ${record.fromChapterNumber} 章起`}
                </span>
                <p>{record.content}</p>
              </article>
            ))}
        </div>
      )}
      {visible === "lore" && (
        <div className="lore-rail-body">
          {loreError ? <ReferenceError message={loreError} /> :
            loreLoading ? <p className="lore-rail-empty" role="status">正在读资料卡…</p> :
            selectedCardIds.length > 0 ? (
              <section aria-label="资料卡详情">
                <div className="lore-reference-controls">
                  <button type="button" className="btn btn-quiet" onClick={() => {
                    setTab("lore");
                    onSelect([]);
                  }}>
                    返回资料卡列表
                  </button>
                </div>
                {selected.length === 0 && <p className="lore-rail-empty">资料卡已删除。</p>}
                {selected.length > 1 && <p className="hint">有多张卡用了这个名字或别名。</p>}
                {selected.map((card) => <LoreDetails key={card.id} card={card} />)}
              </section>
            ) : cards.length === 0 ? <p className="lore-rail-empty">资料库还是空的。</p> :
            filteredCards.length === 0 ? <p className="lore-rail-empty">没有找到匹配的资料卡。</p> :
            filteredCards.map((card) => (
              <button key={card.id} type="button" className="lore-mini-item" onClick={() => onSelect([card.id])}>
                <span className="lore-mini-name">{card.name}</span>
                <span className="lore-mini-summary">{card.summary}</span>
              </button>
            ))}
        </div>
      )}
    </section>
  );
}
