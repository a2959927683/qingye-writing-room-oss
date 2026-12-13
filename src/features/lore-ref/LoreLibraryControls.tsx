import { useEffect, useRef, useState, type ReactNode } from "react";
import type { BringMode, CorruptLoreCard } from "../../../shared/types";
import { Modal } from "../../components/Modal";
import type { LoreFilters, LoreReferenceCard } from "./catalog";
import "./lore-reference.css";

export const BRING_LABELS: Record<BringMode, string> = {
  always: "总是带",
  mentioned: "点名才带",
  never: "不带",
};

export function LoreLibraryFilters({
  value,
  categories,
  onChange,
}: {
  value: LoreFilters;
  categories?: readonly { name: string; count: number }[];
  onChange: (next: LoreFilters) => void;
}): ReactNode {
  return (
    <section className="lore-reference-controls" aria-label="查找资料卡">
      <input
        className="input"
        type="search"
        aria-label="搜索资料卡"
        placeholder="搜索名字、别名或内容"
        value={value.query ?? ""}
        onChange={(event) => onChange({ ...value, query: event.target.value })}
      />
      {categories && <select
        className="select"
        aria-label="资料卡类别"
        value={value.category ?? ""}
        onChange={(event) => onChange({ ...value, category: event.target.value || undefined })}
      >
        <option value="">全部类别</option>
        {categories.map(({ name, count }) => <option key={name} value={name}>{name} · {count}</option>)}
      </select>}
      <select
        className="select"
        aria-label="带入方式"
        value={value.bring ?? ""}
        onChange={(event) => onChange({ ...value, bring: event.target.value as BringMode || undefined })}
      >
        <option value="">带入不限</option>
        {Object.entries(BRING_LABELS).map(([mode, label]) => (
          <option key={mode} value={mode}>{label}</option>
        ))}
      </select>
    </section>
  );
}

export function EmptyLoreLibrary({
  onCreate,
  onGenerate,
  generating = false,
}: {
  onCreate: () => void;
  onGenerate: () => void;
  generating?: boolean;
}): ReactNode {
  return (
    <div className="empty-state empty-state-center lore-empty">
      <span className="deco deco-cards empty-deco" aria-hidden="true" />
      <h2 className="empty-title">资料库还是空的</h2>
      <p className="empty-text">把人物、地点和设定放进资料卡，写作时可以随手查，也可以带给 AI 参考。</p>
      <div className="lore-reference-controls">
        <button type="button" className="btn btn-primary" onClick={onGenerate} disabled={generating}>
          {generating ? "正在生成资料库初稿…" : "让 AI 生成资料库初稿"}
        </button>
        <button type="button" className="btn btn-outline" onClick={onCreate}>新建资料卡</button>
      </div>
    </div>
  );
}

export type LoreDeleteTarget = Pick<LoreReferenceCard, "id"> & { name?: string };

export function LoreDeleteDialog<T extends LoreDeleteTarget>({
  card,
  onCancel,
  onDelete,
}: {
  card: T;
  onCancel: () => void;
  onDelete: (card: T) => Promise<void>;
}): ReactNode {
  const inFlight = useRef(false);
  const closedRef = useRef(false);
  const mountedRef = useRef(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    closedRef.current = false;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  function cancel(): void {
    closedRef.current = true;
    onCancel();
  }

  async function confirm(): Promise<void> {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      await onDelete(card);
      if (mountedRef.current && !closedRef.current) onCancel();
    } catch (caught) {
      if (mountedRef.current && !closedRef.current) {
        setError(caught instanceof Error ? caught.message : "这张资料卡没能删除，请稍后再试");
      }
    } finally {
      inFlight.current = false;
      if (mountedRef.current) setBusy(false);
    }
  }

  const label = card.name?.trim() || card.id;

  return (
    <Modal open title="删除资料卡" onClose={cancel}>
      <div className="stack">
        <p>
          {card.name?.trim()
            ? `删除「${label}」？记忆本里已有的记录会保留。`
            : `删除损坏的资料卡「${label}」？移除后不再影响列表。`}
        </p>
        {error && <p className="alert alert-error" role="alert">{error}</p>}
        <div className="lore-reference-controls">
          <button type="button" className="btn btn-outline" onClick={cancel}>取消</button>
          <button type="button" className="btn btn-danger" onClick={() => void confirm()} disabled={busy}>
            {busy ? "正在删除…" : "确认删除"}
          </button>
        </div>
      </div>
    </Modal>
  );
}

export function CorruptLoreCardsPanel({
  cards,
  onRepair,
  onDelete,
}: {
  cards: readonly CorruptLoreCard[];
  onRepair?: (card: CorruptLoreCard) => void;
  onDelete?: (card: CorruptLoreCard) => void;
}): ReactNode {
  if (cards.length === 0) return null;
  return (
    <section className="lore-corrupt-list" aria-label="损坏的资料卡">
      {cards.map((card) => (
        <article className="lore-corrupt-card" key={card.id}>
          <div className="lore-reference-controls">
            <span className="chip chip-warning">文件已损坏</span>
            <strong className="lore-corrupt-id">{card.id}</strong>
            <span className="hint">{card.reason}</span>
          </div>
          <details className="lore-corrupt-details">
            <summary className="btn btn-sm btn-quiet">查看原文</summary>
            <pre className="lore-corrupt-raw">{card.raw}</pre>
          </details>
          <div className="lore-reference-controls">
            {onRepair ? (
              <button type="button" className="btn btn-sm btn-outline" onClick={() => onRepair(card)}>
                就地修复
              </button>
            ) : null}
            {onDelete ? (
              <button type="button" className="btn btn-sm btn-quiet" onClick={() => onDelete(card)}>
                删除
              </button>
            ) : null}
          </div>
        </article>
      ))}
    </section>
  );
}
