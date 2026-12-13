import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { CheckIcon, PlusIcon, RefreshIcon, SparkleIcon, WarningIcon } from "../../components/icons";
import { useToast } from "../../context/Toast";
import { api, jsonBody } from "../../lib/api";
import { Link } from "../../lib/router";
import "./sentence-expand.css";

interface ExpandCard {
  id: string;
  category: string;
  name: string;
  summary: string;
  detail: string;
  aliases: string[];
  bring: "always" | "mentioned" | "never";
}

interface ExpandView {
  id: string;
  status: "streaming" | "ready" | "error" | "adopted";
  sentence: string;
  genreId: string;
  template: {
    id: string;
    name: string;
    chapterLabel?: string;
    loreCategories: string[];
  };
  bookTitle: string;
  synopsis: string;
  chapterTitle: string;
  chapterText: string;
  cards: ExpandCard[];
  versions: Array<{ version: number; chapterTitle: string; createdAt: string }>;
  error: string | null;
}

export function SentenceExpandPanel({
  genres,
  genre,
  configured,
  settingsLoading = false,
  settingsError = null,
  onRetrySettings,
  onGenreChange,
  onOpenGenreManager,
  onAdopted,
}: {
  genres: Array<{ id: string; name: string }>;
  genre: string;
  configured: boolean;
  settingsLoading?: boolean;
  settingsError?: string | null;
  onRetrySettings?: () => void;
  onGenreChange: (id: string) => void;
  onOpenGenreManager: () => void;
  onAdopted: (bookId: string, chapterId: string) => void;
}): ReactNode {
  const [sentence, setSentence] = useState("");
  const [expansion, setExpansion] = useState<ExpandView | null>(null);
  const [bookTitle, setBookTitle] = useState("");
  const [chapterTitle, setChapterTitle] = useState("");
  const [chapterText, setChapterText] = useState("");
  const [cards, setCards] = useState<ExpandCard[]>([]);
  const [busy, setBusy] = useState<"starting" | "rewriting" | "adopting" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const streamRef = useRef<EventSource | null>(null);
  const busyRef = useRef(false);
  const { showToast } = useToast();

  function closeStream(): void {
    streamRef.current?.close();
    streamRef.current = null;
  }

  useEffect(() => () => closeStream(), []);

  function syncFromView(view: ExpandView): void {
    setExpansion(view);
    if (view.bookTitle) setBookTitle(view.bookTitle);
    if (view.chapterTitle) setChapterTitle(view.chapterTitle);
    setChapterText(view.chapterText);
    setCards(view.cards);
    if (view.error) setError(view.error);
  }

  function attachStream(id: string): void {
    closeStream();
    const source = new EventSource(`/api/books/sentence-expand/${id}/stream`);
    streamRef.current = source;

    source.addEventListener("snapshot", (ev) => {
      const payload = JSON.parse((ev as MessageEvent<string>).data) as { expansion: ExpandView };
      syncFromView(payload.expansion);
      if (payload.expansion.status !== "streaming") closeStream();
    });

    source.addEventListener("delta", (ev) => {
      const payload = JSON.parse((ev as MessageEvent<string>).data) as {
        chapterText?: string;
        bookTitle?: string;
        chapterTitle?: string;
      };
      if (typeof payload.chapterText === "string") setChapterText(payload.chapterText);
      if (payload.bookTitle) setBookTitle(payload.bookTitle);
      if (payload.chapterTitle) setChapterTitle(payload.chapterTitle);
    });

    source.addEventListener("done", (ev) => {
      const payload = JSON.parse((ev as MessageEvent<string>).data) as { expansion: ExpandView };
      syncFromView(payload.expansion);
      setBusy(null);
      busyRef.current = false;
      closeStream();
    });

    source.addEventListener("error", (ev) => {
      const msg = (ev as MessageEvent<string>).data;
      if (msg) {
        try {
          const parsed = JSON.parse(msg) as { error?: string };
          if (parsed.error) setError(parsed.error);
        } catch {
          setError("随句扩写中断了，请重试");
        }
        setExpansion((prev) => prev ? { ...prev, status: "error" } : prev);
        setBusy(null);
        busyRef.current = false;
        closeStream();
        return;
      }

      void api<{ expansion: ExpandView }>(`/api/books/sentence-expand/${id}`)
        .then(({ expansion: latest }) => {
          syncFromView(latest);
          if (latest.status !== "streaming") {
            setBusy(null);
            busyRef.current = false;
            closeStream();
          }
        })
        .catch((caught: unknown) => {
          if (caught && typeof caught === "object" && "status" in caught && (caught as { status?: number }).status === 401) {
            closeStream();
            setBusy(null);
            busyRef.current = false;
          }
        });
    });
  }

  async function handleStart(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busyRef.current) return;
    if (!sentence.trim()) {
      setError("请先写一句话，再让 AI 顺着写出第 1 章");
      return;
    }
    if (!configured) {
      setError("还没有接上 AI 中转站，请先在设置里配置后再试");
      return;
    }
    busyRef.current = true;
    setBusy("starting");
    setError(null);
    setChapterText("");
    setCards([]);
    try {
      const { expansion: created } = await api<{ expansion: ExpandView }>("/api/books/sentence-expand", {
        method: "POST",
        body: jsonBody({ sentence: sentence.trim(), genre }),
      });
      syncFromView(created);
      attachStream(created.id);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "无法发起随句扩写，请稍后再试");
      setBusy(null);
      busyRef.current = false;
    }
  }

  async function handleRewrite(): Promise<void> {
    if (!expansion || busyRef.current || expansion.status === "streaming") return;
    busyRef.current = true;
    setBusy("rewriting");
    setError(null);
    setChapterText("");
    try {
      const { expansion: next } = await api<{ expansion: ExpandView }>(
        `/api/books/sentence-expand/${expansion.id}/rewrite`,
        {
          method: "POST",
          body: jsonBody({
            sentence: sentence.trim() || expansion.sentence,
            bookTitle,
            chapterTitle,
            cards,
          }),
        },
      );
      syncFromView(next);
      attachStream(next.id);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "按新设定重写失败，请稍后重试");
      setBusy(null);
      busyRef.current = false;
    }
  }

  async function handleAdopt(): Promise<void> {
    if (!expansion || busyRef.current || expansion.status === "streaming") return;
    if (!chapterText.trim()) {
      setError("第 1 章还没有正文，不能采纳建书");
      return;
    }
    busyRef.current = true;
    setBusy("adopting");
    setError(null);
    try {
      const res = await api<{ book: { id: string; title: string }; chapterId: string }>(
        `/api/books/sentence-expand/${expansion.id}/adopt`,
        {
          method: "POST",
          body: jsonBody({
            bookTitle,
            synopsis: sentence.trim() || expansion.synopsis,
            chapterTitle,
            chapterText,
            cards,
          }),
        },
      );
      showToast(`已采纳《${res.book.title}》第 1 章与初始资料`, "success");
      onAdopted(res.book.id, res.chapterId);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "采纳建书没有成功，请重试");
      setBusy(null);
      busyRef.current = false;
    }
  }

  function updateCard(index: number, patch: Partial<ExpandCard>): void {
    setCards((prev) => prev.map((card, i) => (i === index ? { ...card, ...patch } : card)));
  }

  function addBlankCard(): void {
    const categories = expansion?.template.loreCategories ?? ["人物", "世界观与规则"];
    setCards((prev) => [
      ...prev,
      {
        id: `local_${Date.now()}`,
        category: categories[0] ?? "人物",
        name: "",
        summary: "",
        detail: "",
        aliases: [],
        bring: "always",
      },
    ]);
  }

  const isStreaming = expansion?.status === "streaming";
  const chapterLabel = expansion?.template.chapterLabel ?? "章";

  return (
    <div className="sentence-expand-panel">
      <section className="newbook-form-panel glass-strong">
        <form className="stack" onSubmit={(event) => void handleStart(event)}>
          <div className="row row-wrap">
            <label className="field" style={{ flex: "1 1 220px" }}>
              <span className="label">文体</span>
              <select
                className="select"
                value={genre}
                onChange={(event) => onGenreChange(event.target.value)}
                disabled={Boolean(expansion) || busy !== null}
              >
                {genres.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
              </select>
            </label>
            <button
              type="button"
              className="btn btn-outline"
              onClick={onOpenGenreManager}
              disabled={busy !== null}
              style={{ alignSelf: "flex-end", minHeight: "var(--control-h)" }}
            >
              管理自定义文体
            </button>
          </div>

          <label className="field">
            <span className="label">
              一句灵感
              <span className="label-note">不先填大纲和资料，先让 AI 顺着写出第 1 {chapterLabel}，采纳前不会建书</span>
            </span>
            <textarea
              className="textarea"
              rows={3}
              value={sentence}
              maxLength={500}
              onChange={(event) => {
                setSentence(event.target.value);
                if (error) setError(null);
              }}
              placeholder="例如：凌晨两点，旧街钟表店的学徒发现柜台里有一只倒着走却刻着自己名字的怀表。"
              disabled={isStreaming || busy === "adopting"}
            />
          </label>

          {error ? (
            <div className="alert alert-error" role="alert">
              <WarningIcon size="lg" className="alert-icon" />
              <span>{error}</span>
            </div>
          ) : null}

          <div className="sentence-expand-footer">
            <button
              type="submit"
              className="btn btn-primary"
              disabled={isStreaming || busy === "starting" || busy === "rewriting" || busy === "adopting" || !configured}
              title={!configured ? (settingsLoading ? "正在读取中转站设置…" : settingsError ?? "请先配置 AI 中转站") : undefined}
            >
              <SparkleIcon size="md" />
              {isStreaming || busy === "starting" ? "正在写出第 1 章…" : expansion ? "重新从这句话写第 1 章" : "直接写出第 1 章"}
            </button>
            {isStreaming ? (
              <span className="hint" role="status">正文正在逐字流式生成，写完后会自动附上推断出的设定卡。</span>
            ) : !configured ? (
              settingsLoading ? (
                <span className="hint" role="status">正在读取中转站设置…</span>
              ) : settingsError ? (
                <span className="error-text" role="alert">
                  {settingsError}
                  {onRetrySettings ? (
                    <>
                      {" "}
                      <button type="button" className="btn-link" onClick={onRetrySettings}>
                        重新读取
                      </button>
                    </>
                  ) : null}
                </span>
              ) : (
                <span className="hint" role="status">
                  还没有配置 AI 中转站，请先 <Link to="/settings">去设置填写中转站</Link>
                </span>
              )
            ) : null}
          </div>
        </form>
      </section>

      {expansion ? (
        <section className="sentence-expand-workspace" aria-label="随句扩写预览与设定调整">
          <div className="sentence-expand-chapter">
            <div className="sentence-expand-head">
              <span className="eyebrow">第 1 {chapterLabel}预览（采纳后正式建书）</span>
              {expansion.versions.length > 0 ? (
                <span className="chip chip-tight">已生成 {expansion.versions.length} 版</span>
              ) : null}
            </div>
            <div className="sentence-expand-card-row">
              <label className="field">
                <span className="label">书名</span>
                <input
                  className="input"
                  value={bookTitle}
                  maxLength={60}
                  onChange={(event) => setBookTitle(event.target.value)}
                  placeholder="采纳时使用此书名"
                  disabled={isStreaming || busy === "adopting"}
                />
              </label>
              <label className="field">
                <span className="label">第 1 {chapterLabel}标题</span>
                <input
                  className="input"
                  value={chapterTitle}
                  maxLength={60}
                  onChange={(event) => setChapterTitle(event.target.value)}
                  disabled={isStreaming || busy === "adopting"}
                />
              </label>
            </div>
            <label className="field">
              <span className="label">第 1 {chapterLabel}正文</span>
              <textarea
                className="textarea sentence-expand-textarea"
                value={chapterText}
                onChange={(event) => setChapterText(event.target.value)}
                readOnly={isStreaming}
                placeholder="等待 AI 写出正文…"
              />
            </label>
            <div className="sentence-expand-footer">
              <button
                type="button"
                className="btn btn-outline"
                onClick={() => void handleRewrite()}
                disabled={isStreaming || busy !== null}
              >
                <RefreshIcon size="md" />
                {busy === "rewriting" || isStreaming ? "正在重写…" : "按新设定重写第 1 章"}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void handleAdopt()}
                disabled={isStreaming || busy !== null || !chapterText.trim()}
              >
                <CheckIcon size="md" />
                {busy === "adopting" ? "正在建书并落入第 1 章…" : "采纳并开始写作"}
              </button>
            </div>
          </div>

          <aside className="sentence-expand-cards" aria-label="推断的初始设定卡">
            <div className="sentence-expand-head">
              <span className="eyebrow">推断的初始设定卡</span>
              <button
                type="button"
                className="btn btn-sm btn-quiet"
                onClick={addBlankCard}
                disabled={isStreaming || busy === "adopting"}
              >
                <PlusIcon size="sm" />
                补一条设定
              </button>
            </div>
            <p className="hint">可直接修改人物、背景或动机后再“按新设定重写第 1 章”，采纳后会同步进入资料库。</p>
            {cards.length === 0 ? (
              <p className="hint">{isStreaming ? "写完第 1 章后会自动列出推断的设定卡…" : "还没有推断设定卡，可点上方补一条。"}</p>
            ) : (
              <div className="sentence-expand-card-list">
                {cards.map((card, index) => (
                  <div className="sentence-expand-card" key={card.id}>
                    <div className="sentence-expand-card-row">
                      <label className="field">
                        <span className="label">类别</span>
                        <select
                          className="select"
                          value={card.category}
                          onChange={(event) => updateCard(index, { category: event.target.value })}
                          disabled={isStreaming || busy === "adopting"}
                        >
                          {expansion.template.loreCategories.map((cat) => (
                            <option key={cat} value={cat}>{cat}</option>
                          ))}
                        </select>
                      </label>
                      <label className="field">
                        <span className="label">名称</span>
                        <input
                          className="input"
                          value={card.name}
                          maxLength={40}
                          onChange={(event) => updateCard(index, { name: event.target.value })}
                          disabled={isStreaming || busy === "adopting"}
                        />
                      </label>
                    </div>
                    <label className="field">
                      <span className="label">一句话摘要</span>
                      <input
                        className="input"
                        value={card.summary}
                        maxLength={120}
                        onChange={(event) => updateCard(index, { summary: event.target.value })}
                        disabled={isStreaming || busy === "adopting"}
                      />
                    </label>
                    <label className="field">
                      <span className="label">详情与动机</span>
                      <textarea
                        className="textarea"
                        rows={2}
                        value={card.detail}
                        maxLength={1200}
                        onChange={(event) => updateCard(index, { detail: event.target.value })}
                        disabled={isStreaming || busy === "adopting"}
                      />
                    </label>
                  </div>
                ))}
              </div>
            )}
          </aside>
        </section>
      ) : null}
    </div>
  );
}
