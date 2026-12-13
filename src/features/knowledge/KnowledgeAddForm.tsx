import { useEffect, useId, useState, type KeyboardEvent, type ReactNode } from "react";
import { createKnowledgeRecord } from "./knowledge-api";
import type { KnowledgeChapterOption } from "./KnowledgePanel";

export interface KnowledgeAddFormProps {
  bookId: string;
  lineId?: string;
  chapters: readonly KnowledgeChapterOption[];
  subjectOptions: readonly string[];
  defaultChapterId?: string | null;
  onCancel: () => void;
  onCreated: () => Promise<void> | void;
}

function isImeEnter(event: KeyboardEvent<HTMLElement>): boolean {
  return !event.nativeEvent.isComposing && event.keyCode !== 229 && event.key === "Enter";
}

export function KnowledgeAddForm({
  bookId,
  lineId,
  chapters,
  subjectOptions,
  defaultChapterId = null,
  onCancel,
  onCreated,
}: KnowledgeAddFormProps): ReactNode {
  const [subjectInput, setSubjectInput] = useState("");
  const [fromChapterId, setFromChapterId] = useState(defaultChapterId ?? chapters[0]?.id ?? "");
  const [contentInput, setContentInput] = useState("");
  const [quoteInput, setQuoteInput] = useState("");
  const [topicInput, setTopicInput] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const datalistId = useId();

  useEffect(() => {
    if (!fromChapterId && (defaultChapterId || chapters[0]?.id)) {
      setFromChapterId(defaultChapterId ?? chapters[0]!.id);
    }
  }, [chapters, defaultChapterId, fromChapterId]);

  async function handleSubmit(): Promise<void> {
    if (submitting) return;
    const subject = subjectInput.trim();
    const content = contentInput.trim();
    const quote = quoteInput.trim();
    const chapter = fromChapterId || defaultChapterId || chapters[0]?.id || "";
    if (!subject || !content || !quote || !chapter) {
      setFormError("请填完整角色、生效章节、已知事实和原文依据");
      return;
    }
    setSubmitting(true);
    setFormError(null);
    try {
      await createKnowledgeRecord(
        bookId,
        {
          subject,
          fromChapterId: chapter,
          content,
          quote,
          knowledgeTopic: topicInput.trim() || undefined,
        },
        lineId,
      );
      setSubjectInput("");
      setContentInput("");
      setQuoteInput("");
      setTopicInput("");
      await onCreated();
    } catch (caught) {
      setFormError(caught instanceof Error ? caught.message : "新增知情记录失败");
    } finally {
      setSubmitting(false);
    }
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (isImeEnter(event)) {
      event.preventDefault();
      void handleSubmit();
    }
  }

  return (
    <div className="knowledge-form">
      <div className="knowledge-form-grid">
        <label className="field">
          <span className="label">人物名称</span>
          <input
            className="input"
            list={datalistId}
            value={subjectInput}
            placeholder="例如：林晚"
            onChange={(event) => setSubjectInput(event.target.value)}
            onKeyDown={handleKeyDown}
            disabled={submitting}
          />
          <datalist id={datalistId}>
            {subjectOptions.map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>
        </label>
        <label className="field">
          <span className="label">从哪章起得知</span>
          {chapters.length > 0 ? (
            <select
              className="select"
              value={fromChapterId}
              onChange={(event) => setFromChapterId(event.target.value)}
              disabled={submitting}
            >
              {chapters.map((ch) => (
                <option key={ch.id} value={ch.id}>
                  第 {ch.number} 章 · {ch.title}
                </option>
              ))}
            </select>
          ) : (
            <input
              className="input"
              value={fromChapterId}
              placeholder="输入章节 ID"
              onChange={(event) => setFromChapterId(event.target.value)}
              onKeyDown={handleKeyDown}
              disabled={submitting}
            />
          )}
        </label>
        <label className="field span-2">
          <span className="label">得知的具体事实 / 秘密</span>
          <input
            className="input"
            value={contentInput}
            placeholder="例如：确认周伯才是十年前的纵火人"
            onChange={(event) => setContentInput(event.target.value)}
            onKeyDown={handleKeyDown}
            disabled={submitting}
          />
        </label>
        <label className="field">
          <span className="label">原文依据引文</span>
          <input
            className="input"
            value={quoteInput}
            placeholder="从正文复制一句原文"
            onChange={(event) => setQuoteInput(event.target.value)}
            onKeyDown={handleKeyDown}
            disabled={submitting}
          />
        </label>
        <label className="field">
          <span className="label">知识点主题（选填）</span>
          <input
            className="input"
            maxLength={16}
            value={topicInput}
            placeholder="3-16 字区分不同秘密"
            onChange={(event) => setTopicInput(event.target.value)}
            onKeyDown={handleKeyDown}
            disabled={submitting}
          />
        </label>
      </div>
      {formError ? (
        <p className="error-text" role="alert">
          {formError}
        </p>
      ) : null}
      <div className="knowledge-form-actions">
        <button type="button" className="btn btn-sm btn-quiet" onClick={onCancel} disabled={submitting}>
          取消
        </button>
        <button
          type="button"
          className="btn btn-sm btn-primary"
          onClick={() => void handleSubmit()}
          disabled={submitting}
        >
          {submitting ? "保存中…" : "保存知情记录"}
        </button>
      </div>
    </div>
  );
}
