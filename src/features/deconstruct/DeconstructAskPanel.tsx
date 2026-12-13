import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import type { DeconstructAskCitation } from "../../../shared/deconstruct";
import {
  ArrowRightIcon,
  SparkleIcon,
  StopIcon,
  WarningIcon,
} from "../../components/icons";
import { errorMessage } from "../../lib/api";
import { askDeconstructedBook } from "./deconstruct-api";

export interface DeconstructAskPanelProps {
  workId: string;
  workTitle: string;
  analyzedChapters: number;
  onJumpToChapter?: (chapterId: string) => void;
}

interface AskEntry {
  id: string;
  question: string;
  answer: string;
  citations: DeconstructAskCitation[];
  loading: boolean;
  error: string | null;
}

const STARTER_QUESTIONS = [
  "主角第一次高潮或打脸在哪章、前面是怎么铺垫的？",
  "全书的伏笔埋设与回收节奏有什么特点？",
  "核心人物关系在哪些章节发生了关键转折？",
] as const;

export function DeconstructAskPanel({
  workId,
  workTitle,
  analyzedChapters,
  onJumpToChapter,
}: DeconstructAskPanelProps): ReactNode {
  const inputId = useId();
  const [question, setQuestion] = useState("");
  const [entries, setEntries] = useState<AskEntry[]>([]);
  const [asking, setAsking] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const seqRef = useRef(0);

  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setEntries([]);
    setQuestion("");
    setAsking(false);
  }, [workId]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  async function submitQuestion(rawText: string): Promise<void> {
    const trimmed = rawText.trim();
    if (!trimmed || asking) return;

    const entryId = `ask-${++seqRef.current}`;
    setEntries((prev) => [
      ...prev,
      {
        id: entryId,
        question: trimmed,
        answer: "",
        citations: [],
        loading: true,
        error: null,
      },
    ]);
    setQuestion("");
    setAsking(true);

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const result = await askDeconstructedBook(workId, trimmed, controller.signal);
      if (controller.signal.aborted) return;
      setEntries((prev) =>
        prev.map((item) =>
          item.id === entryId
            ? {
                ...item,
                answer: result.answer,
                citations: result.citations,
                loading: false,
                error: null,
              }
            : item,
        ),
      );
    } catch (caught: unknown) {
      if (controller.signal.aborted) {
        setEntries((prev) =>
          prev.map((item) =>
            item.id === entryId
              ? { ...item, loading: false, error: "已取消本次提问" }
              : item,
          ),
        );
        return;
      }
      setEntries((prev) =>
        prev.map((item) =>
          item.id === entryId
            ? {
                ...item,
                loading: false,
                error: errorMessage(caught, "问书请求失败，请稍后重试"),
              }
            : item,
        ),
      );
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      setAsking(false);
    }
  }

  function handleFormSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    void submitQuestion(question);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    if (
      event.key === "Enter" &&
      !event.shiftKey &&
      !event.nativeEvent.isComposing &&
      event.keyCode !== 229
    ) {
      event.preventDefault();
      void submitQuestion(question);
    }
  }

  function handleStop(): void {
    abortRef.current?.abort();
    abortRef.current = null;
    setAsking(false);
  }

  return (
    <section className="deconstruct-ask-panel" aria-label={`向《${workTitle}》提问`}>
      <div className="deconstruct-card-head">
        <div>
          <h3 className="deconstruct-chart-title">向《{workTitle}》提问</h3>
          <p className="deconstruct-import-hint">
            基于已拆解的章节卡与全书图谱检索作答，附带可跳转的章节引用。
          </p>
        </div>
        {entries.length > 0 ? (
          <button
            type="button"
            className="btn btn-quiet deconstruct-action-btn"
            onClick={() => setEntries([])}
            disabled={asking}
          >
            清空记录
          </button>
        ) : null}
      </div>

      {analyzedChapters === 0 ? (
        <div className="deconstruct-diagnostics">
          当前尚未生成章节卡，建议先运行快速档或完整档拆书，回答会更准确并附带章节定位。
        </div>
      ) : null}

      {entries.length === 0 ? (
        <div className="deconstruct-ask-citations" role="group" aria-label="快捷提问示例">
          {STARTER_QUESTIONS.map((sample) => (
            <button
              key={sample}
              type="button"
              className="deconstruct-citation-btn"
              onClick={() => void submitQuestion(sample)}
              disabled={asking}
            >
              <SparkleIcon size="sm" />
              <span>{sample}</span>
            </button>
          ))}
        </div>
      ) : (
        <div className="deconstruct-ask-messages" aria-live="polite">
          {entries.map((entry) => (
            <article key={entry.id} className="deconstruct-ask-item">
              <p className="deconstruct-ask-question">问：{entry.question}</p>

              {entry.loading ? (
                <p className="deconstruct-import-hint">正在检索章节卡与全书图谱…</p>
              ) : entry.error ? (
                <div className="alert alert-error" role="alert">
                  <WarningIcon size="md" className="alert-icon" />
                  <span>{entry.error}</span>
                </div>
              ) : (
                <>
                  <p className="deconstruct-ask-answer">{entry.answer}</p>
                  {entry.citations.length > 0 ? (
                    <div className="deconstruct-ask-citations">
                      {entry.citations.map((citation, idx) => (
                        <button
                          key={`${entry.id}-${citation.chapterId}-${idx}`}
                          type="button"
                          className="deconstruct-citation-btn"
                          onClick={() => onJumpToChapter?.(citation.chapterId)}
                          title={citation.quote || `跳转到第 ${citation.chapterNumber} 章`}
                        >
                          <span>
                            第 {citation.chapterNumber} 章《{citation.chapterTitle}》
                          </span>
                          <ArrowRightIcon size="xs" />
                        </button>
                      ))}
                    </div>
                  ) : null}
                </>
              )}
            </article>
          ))}
        </div>
      )}

      <form className="deconstruct-ask-composer" onSubmit={handleFormSubmit}>
        <label className="sr-only" htmlFor={inputId}>
          输入你想向本书提问的内容
        </label>
        <textarea
          id={inputId}
          className="textarea deconstruct-ask-input"
          rows={2}
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="例如：主角第一次反杀在哪章？前面埋了哪些伏笔？（Enter 发送，Shift+Enter 换行）"
          disabled={asking}
        />
        {asking ? (
          <button
            type="button"
            className="btn btn-danger deconstruct-action-btn"
            onClick={handleStop}
          >
            <StopIcon size="md" />
            <span>停止</span>
          </button>
        ) : (
          <button
            type="submit"
            className="btn btn-primary deconstruct-action-btn"
            disabled={!question.trim()}
          >
            <SparkleIcon size="md" />
            <span>提问</span>
          </button>
        )}
      </form>
    </section>
  );
}
