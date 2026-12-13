import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { CreateBookResponse } from "../../shared/types";
import { TopBar } from "../components/TopBar";
import { ArrowLeftIcon, SparkleIcon, WarningIcon } from "../components/icons";
import { useAiSettings } from "../context/AiSettings";
import { useToast } from "../context/Toast";
import { useAuth } from "../features/auth/AuthContext";
import { accountKey } from "../features/auth/account-storage";
import { GenreManagerModal, type GenreTemplateView } from "../features/genres/GenreManagerModal";
import { SentenceExpandPanel } from "../features/writing/SentenceExpandPanel";
import { api, newRequestId } from "../lib/api";
import { Link, navigate } from "../lib/router";

const DRAFT_KEY = "qingye.newbook.draft";

interface GenreOption {
  id: string;
  name: string;
  setupFields: Array<{ id: string; label: string; type: string }>;
  loreCategories: string[];
}
const EMPTY_DRAFT = { title: "", synopsis: "", genre: "novel", setup: {} };

interface Draft {
  title: string;
  synopsis: string;
  genre: string;
  setup: Record<string, string>;
}

function readDraft(draftKey: string): Draft {
  try {
    const raw = window.localStorage.getItem(draftKey);
    if (!raw) return EMPTY_DRAFT;
    const parsed = JSON.parse(raw) as Partial<Draft>;
    return {
      title: typeof parsed.title === "string" ? parsed.title : "",
      synopsis: typeof parsed.synopsis === "string" ? parsed.synopsis : "",
      genre: typeof parsed.genre === "string" ? parsed.genre : EMPTY_DRAFT.genre,
      setup: parsed.setup && typeof parsed.setup === "object" && !Array.isArray(parsed.setup)
        ? Object.fromEntries(Object.entries(parsed.setup).filter(([, value]) => typeof value === "string"))
        : {},
    };
  } catch {
    return EMPTY_DRAFT;
  }
}

export function NewBookPage(): ReactNode {
  const { user } = useAuth();
  const draftKey = accountKey(DRAFT_KEY, user?.id);
  const [initial] = useState(() => readDraft(draftKey));
  const [draftUnavailable, setDraftUnavailable] = useState(false);
  const [title, setTitle] = useState(initial.title);
  const [synopsis, setSynopsis] = useState(initial.synopsis);
  const [genre, setGenre] = useState(initial.genre);
  const [setup, setSetup] = useState(initial.setup);
  const [genres, setGenres] = useState<GenreOption[]>([]);
  const [mode, setMode] = useState<"setup" | "sentence">("setup");
  const [genreModalOpen, setGenreModalOpen] = useState(false);
  const selectedGenre = genres.find((item) => item.id === genre);
  const hasSeed = Boolean(synopsis.trim() || selectedGenre?.setupFields.some(({ id }) => setup[id]?.trim()));
  const [error, setError] = useState<string | null>(null);
  const [rawOutputPreview, setRawOutputPreview] = useState<string | null>(null);
  const [diagnostics, setDiagnostics] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [manualSubmitting, setManualSubmitting] = useState(false);
  const [retryMode, setRetryMode] = useState<"manual" | "ai" | "genres">("genres");
  const [genreAttempt, setGenreAttempt] = useState(0);
  const { settings, loading: settingsLoading, error: settingsError, refresh: refreshSettings } = useAiSettings();
  const { showToast } = useToast();
  const configured = settings?.configured ?? false;

  const request = useRef<{ payload: string; id: string } | null>(null);
  const active = useRef(false);

  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  useEffect(() => {
    let current = true;
    void api<{ genres: GenreOption[] }>("/api/genres").then(({ genres }) => {
      if (!current) return;
      setGenres(genres);
      setGenre((existing) => genres.some(({ id }) => id === existing) ? existing : genres[0]?.id ?? existing);
    }).catch((caught: unknown) => {
      if (!current) return;
      setRetryMode("genres");
      setError(caught instanceof Error ? caught.message : "文体选项读不了，请稍后重试");
    });
    return () => { current = false; };
  }, [genreAttempt]);

  useEffect(() => {
    try {
      window.localStorage.setItem(draftKey, JSON.stringify({ title, synopsis, genre, setup }));
      setDraftUnavailable(false);
    } catch {
      setDraftUnavailable(true);
    }
  }, [draftKey, genre, setup, synopsis, title]);

  async function createBook(skipAi: boolean): Promise<void> {
    if (submitting || manualSubmitting || (!skipAi && !configured)) return;
    setRetryMode(skipAi ? "manual" : "ai");
    if (!skipAi && !hasSeed) {
      setError("请先写一句梗概，或填写文体设定");
      return;
    }
    setError(null);
    setRawOutputPreview(null);
    setDiagnostics([]);
    if (skipAi) setManualSubmitting(true);
    else setSubmitting(true);
    const input = { title: title.trim(), synopsis: synopsis.trim(), genre, setup, ...(skipAi ? { skipAi: true } : {}) };
    const payload = JSON.stringify(input);
    if (request.current?.payload !== payload) request.current = { payload, id: newRequestId() };
    try {
      const data = await api<CreateBookResponse>("/api/books", {
        method: "POST",
        body: JSON.stringify({ ...input, requestId: request.current.id }),
      });
      if (!active.current) return;
      if (!data.ok || !data.book) {

        request.current = null;
        setError(data.error?.message ?? "资料库初稿没有生成成功，请稍后再试");
        setDiagnostics(data.diagnostics ?? []);
        setRawOutputPreview(data.rawOutputPreview ?? null);
        return;
      }
      try {

        if (window.localStorage.getItem(draftKey) === JSON.stringify({ title, synopsis, genre, setup })) {
          window.localStorage.removeItem(draftKey);
        }
      } catch {

      }
      if (skipAi) {
        const goFramework = configured && synopsis.trim().length > 0;
        showToast(
          goFramework ? "书建好了，可以直接搭建章节大纲。" : "书建好了。资料库可以稍后再补。",
          "success",
        );
        navigate(goFramework ? `/books/${data.book.id}/framework` : `/books/${data.book.id}/write`);
      } else {
        showToast(`资料库初稿生成好了，共 ${data.proposals?.length ?? 0} 张卡等你审批`, "success");
        navigate(`/books/${data.book.id}/approval`);
      }
    } catch (caught) {

      if (active.current) setError(caught instanceof Error ? caught.message : "建书失败，请稍后再试");
    } finally {
      setSubmitting(false);
      setManualSubmitting(false);
    }
  }

  function handleSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    void createBook(false);
  }

  const busy = submitting || manualSubmitting;

  return (
    <div className="app-frame">
      <TopBar section="new-book" />
      <main className="app-main">
        <div className="page page-narrow page-workbench page-new-book">
          <div className="row">
            <Link to="/" className="btn btn-quiet btn-sm">
              <ArrowLeftIcon size="md" />
              回到书架
            </Link>
            <span className="hint">新建书 · 第 1 步</span>
          </div>

          <header className="page-header">
            <span className="eyebrow">新建一本书</span>
            <h1 className="page-title">{mode === "sentence" ? "写一句话，直接写出第 1 章" : "先写一句梗概"}</h1>
            <p className="page-subtitle">
              {mode === "sentence"
                ? "边流式写出第 1 章，边推断初始人物、背景与动机卡；调整满意再采纳建书。"
                : "填几项设定，或写一句梗概。AI 生成的资料卡会先交给你审批。"}
            </p>
            <div className="segmented newbook-mode-switch" role="group" aria-label="建书方式">
              <button
                type="button"
                className={`segmented-btn${mode === "setup" ? " is-active" : ""}`}
                aria-pressed={mode === "setup"}
                onClick={() => setMode("setup")}
                disabled={busy}
              >
                设定生成
              </button>
              <button
                type="button"
                className={`segmented-btn${mode === "sentence" ? " is-active" : ""}`}
                aria-pressed={mode === "sentence"}
                onClick={() => setMode("sentence")}
                disabled={busy}
              >
                随句扩写
              </button>
            </div>
          </header>

          {mode === "sentence" ? (
            <SentenceExpandPanel
              genres={genres.length ? genres : [{ id: genre, name: "小说" }]}
              genre={genre}
              configured={configured}
              settingsLoading={settingsLoading}
              settingsError={settingsError}
              onRetrySettings={() => void refreshSettings()}
              onGenreChange={setGenre}
              onOpenGenreManager={() => setGenreModalOpen(true)}
              onAdopted={(bookId, chapterId) => {

                if (active.current) navigate(chapterId ? `/books/${bookId}/write?chapter=${chapterId}` : `/books/${bookId}/write`);
              }}
            />
          ) : (
          <div className="newbook-layout">
            <section className="newbook-form-panel glass">
              <form onSubmit={handleSubmit} noValidate>
                <div className="stack">
                  <div className="row row-wrap">
                    <label className="field" style={{ flex: "1 1 220px" }}>
                      <span className="label">文体</span>
                      <select className="select" value={genre} onChange={(event) => setGenre(event.target.value)} disabled={busy || genres.length === 0}>
                        {genres.length ? genres.map(({ id, name }) => <option key={id} value={id}>{name}</option>) : <option value={genre}>正在读取…</option>}
                      </select>
                    </label>
                    <button
                      type="button"
                      className="btn btn-outline"
                      onClick={() => setGenreModalOpen(true)}
                      disabled={busy}
                      style={{ alignSelf: "flex-end", minHeight: "var(--control-h)" }}
                    >
                      管理文体
                    </button>
                  </div>
                  <div className="field">
                    <label className="label" htmlFor="book-title">
                      书名
                      <span className="label-note">选填 · 留空就让 AI 起一个</span>
                    </label>
                    <input
                      id="book-title"
                      className="input"
                      value={title}
                      onChange={(event) => setTitle(event.target.value)}
                      placeholder="填写暂定书名，可稍后修改"
                      maxLength={60}
                      disabled={busy}
                    />
                  </div>

                  <div className="field">
                    <label className="label" htmlFor="book-synopsis">
                      一句梗概
                      <span className="label-note">可只填设定 · 不超过 500 字</span>
                    </label>
                    <textarea
                      id="book-synopsis"
                      className="textarea"
                      value={synopsis}
                      onChange={(event) => setSynopsis(event.target.value.slice(0, 500))}
                      placeholder="写下主角是谁、想做什么、遇到了什么阻碍。"
                      rows={5}
                      maxLength={500}
                      disabled={busy}
                    />
                    <span className="synopsis-count">{synopsis.length} / 500</span>
                  </div>
                  {selectedGenre?.setupFields.length ? (
                    <details className="newbook-setup">
                      <summary className="btn btn-outline">填写{selectedGenre.name}设定</summary>
                      <div className="stack">
                        {selectedGenre.setupFields.map(({ id, label, type }) => (
                          <label className="field" key={id}>
                            <span className="label">{label}</span>
                            <input className="input" type={type === "number" ? "number" : "text"}
                              value={setup[id] ?? ""} min={type === "number" ? 1 : undefined}
                              max={type === "number" ? 10_000 : undefined} maxLength={100} disabled={busy}
                              onChange={(event) => setSetup((current) => ({ ...current, [id]: event.target.value }))} />
                          </label>
                        ))}
                      </div>
                    </details>
                  ) : null}
                </div>

                {draftUnavailable ? (
                  <p className="alert alert-error" role="status">浏览器无法暂存草稿，离开页面前请先复制保留。</p>
                ) : null}

                {!configured ? (
                  <div className="ai-gate">
                    <WarningIcon size="lg" />
                    <span>
                      还没有配置中转站，AI 按钮暂时不可用。{" "}
                      <Link to="/settings">先去设置填写中转站</Link>
                      ，或者先手动建书、稍后再补资料库。
                    </span>
                  </div>
                ) : null}

                {error ? (
                  <div className="alert alert-error mt-4" role="alert">
                    <WarningIcon size="lg" className="alert-icon" />
                    <div className="stack-sm">
                      <span>{error}</span>
                      {diagnostics.length > 0 ? (
                        <ul className="diagnostic-list">
                          {diagnostics.map((item, idx) => <li key={idx}>{item}</li>)}
                        </ul>
                      ) : null}
                      {rawOutputPreview ? (
                        <details className="raw-preview-details">
                          <summary>查看模型原始输出预览</summary>
                          <pre className="raw-output-preview">{rawOutputPreview}</pre>
                        </details>
                      ) : null}
                      <div className="row">
                        <button
                          type="button"
                          className="btn btn-sm btn-outline"
                          onClick={() => {
                            if (retryMode === "genres") {
                              setError(null);
                              setGenreAttempt((count) => count + 1);
                            } else {
                              void createBook(retryMode === "manual");
                            }
                          }}
                          disabled={busy || (retryMode === "ai" && (!configured || !hasSeed))}
                        >
                          重试
                        </button>
                        {retryMode === "ai" ? (
                          <Link to="/settings" className="btn btn-sm btn-quiet">
                            检查中转站设置
                          </Link>
                        ) : null}
                      </div>
                    </div>
                  </div>
                ) : null}

                {submitting ? (
                  <div className="generating-box" role="status" aria-live="polite">
                    <span className="spinner" />
                    <span>
                      正在读你的梗概，整理世界观、人物、势力与冲突。通常十几秒，先别关页面。
                    </span>
                  </div>
                ) : null}

                <div className="form-actions">
                  <button
                    type="submit"
                    className="btn btn-primary"
                    disabled={busy || !configured || !hasSeed}
                  >
                    {submitting ? <span className="spinner" /> : <SparkleIcon size="lg" />}
                    {submitting ? "正在生成资料库初稿…" : "生成资料库初稿"}
                  </button>
                  <button
                    type="button"
                    className="btn btn-quiet"
                    onClick={() => void createBook(true)}
                    disabled={busy}
                  >
                    {manualSubmitting ? <span className="spinner" /> : null}
                    {manualSubmitting ? "正在建书…" : "先不生成，直接建书"}
                  </button>
                </div>
                <p className="hint mt-3">
                  生成后会逐条审批。采纳的卡进入资料库，否决的不进入，不满意可以让它重写。
                </p>
              </form>
            </section>

            <aside className="newbook-preview glass">
              <span className="deco deco-new-book preview-deco" aria-hidden="true" />
              <div className="stack-sm">
                <h2 className="preview-title">会生成什么</h2>
                <p className="section-note">按选定的文体整理资料。</p>
              </div>
              <div className="seed-list">
                {selectedGenre?.loreCategories.map((category) => (
                  <div className="seed-item" key={category}><span className="seed-name">{category}</span></div>
                ))}
              </div>
              <p className="preview-quote">
                生成的资料卡可逐张修改、采纳或否决。
              </p>
            </aside>
          </div>
          )}

          <GenreManagerModal
            open={genreModalOpen}
            onClose={() => setGenreModalOpen(false)}
            onChanged={(updatedGenres: GenreTemplateView[], selectedId) => {
              setGenres(updatedGenres);
              if (selectedId) setGenre(selectedId);
            }}
          />
        </div>
      </main>
    </div>
  );
}
