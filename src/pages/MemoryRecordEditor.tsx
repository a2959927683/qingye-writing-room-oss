import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { MemoryChapterStatus, MemoryRecordView } from "../../shared/types";
import { Modal } from "../components/Modal";
import { api, jsonBody } from "../lib/api";

export function MemoryRecordEditor({ bookId, record, categories, aspects, chapters, onClose, onSaved }: {
  bookId: string;
  record: MemoryRecordView | null;
  categories: readonly string[];
  aspects: readonly string[];
  chapters: readonly MemoryChapterStatus[];
  onClose: () => void;
  onSaved: (updated: MemoryRecordView) => void;
}): ReactNode {
  const [category, setCategory] = useState(record?.category ?? categories[0] ?? "");
  const [subject, setSubject] = useState(record?.subject ?? "");
  const [aspect, setAspect] = useState(record?.aspect ?? "");
  const [content, setContent] = useState(record?.content ?? "");
  const [fromChapterId, setChapterId] = useState(record?.fromChapterId ?? chapters.at(-1)?.chapterId ?? "");
  const [quote, setQuote] = useState(record?.quote ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const closedRef = useRef(false);
  useEffect(() => {
    closedRef.current = false;
    return () => {
      closedRef.current = true;
    };
  }, [record]);

  function handleClose(): void {
    closedRef.current = true;
    onClose();
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const base = `/api/books/${bookId}/memory/records`;
      const { record: updated } = await api<{ record: MemoryRecordView }>(record ? `${base}/${record.id}` : base, {
        method: record ? "PUT" : "POST",
        body: jsonBody({
          category, subject, content, fromChapterId, ...(aspect ? { aspect } : {}),
          ...(quote !== (record?.quote ?? "") || fromChapterId !== record?.fromChapterId ? { quote } : {}),
        }),
      });
      if (!closedRef.current) onSaved(updated);
    } catch (caught) {
      if (!closedRef.current) {
        setError(caught instanceof Error ? caught.message : "记忆没有保存，请再试一次");
      }
    } finally {
      if (!closedRef.current) setBusy(false);
    }
  }

  return <Modal open title={record ? "修改记忆" : "新增记忆"} onClose={handleClose}>
    <form className="stack" onSubmit={(event) => void save(event)}>
      <div className="form-grid">
        <label className="field"><span className="label">记忆类别</span>
          <select className="select" value={category} onChange={(event) => {
            setCategory(event.target.value);
            setAspect("");
          }} required>
            {categories.map((value) => <option key={value}>{value}</option>)}
          </select>
        </label>
        <label className="field"><span className="label">记忆方面</span>
          <select className="select" value={aspect} onChange={(event) => setAspect(event.target.value)}>
            <option value="">按类别默认</option>
            {[...new Set([...aspects, record?.aspect].filter(Boolean))].map((value) => <option key={value}>{value}</option>)}
          </select>
        </label>
        <label className="field"><span className="label">记录对象</span>
          <input className="input" value={subject} onChange={(event) => setSubject(event.target.value)} required maxLength={60} />
        </label>
        <label className="field"><span className="label">从哪章起</span>
          <select className="select" value={fromChapterId} onChange={(event) => setChapterId(event.target.value)} required>
            <option value="" disabled>请选择起点章</option>
            {chapters.map(({ chapterId, chapterNumber, chapterTitle }) =>
              <option key={chapterId} value={chapterId}>第 {chapterNumber} 章 · {chapterTitle}</option>
            )}
          </select>
        </label>
      </div>
      <label className="field"><span className="label">记忆内容</span>
        <textarea className="textarea" rows={4} value={content} onChange={(event) => setContent(event.target.value)} required maxLength={500} />
      </label>
      <label className="field"><span className="label">原文引文（选填）</span>
        <textarea className="textarea" rows={3} value={quote} onChange={(event) => setQuote(event.target.value)} maxLength={1000} />
      </label>
      {error ? <p className="alert alert-error" role="alert">{error}</p> : null}
      <div className="row row-wrap">
        <button className="btn btn-quiet" type="button" onClick={handleClose}>取消</button>
        <button className="btn btn-primary" type="submit" disabled={busy}>{busy ? "正在保存…" : "保存记忆"}</button>
      </div>
    </form>
  </Modal>;
}
