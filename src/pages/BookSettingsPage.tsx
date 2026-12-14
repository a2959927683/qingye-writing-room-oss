import { lazy, Suspense, useEffect, useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import type { BookSummary } from "../../shared/types";
import type { BookConfirmMode } from "../../shared/writing-review";
import { LoadingBlock, PageError } from "../components/page-data";
import { TopBar } from "../components/TopBar";
import { CloseIcon, DeconstructIcon, PlusIcon, SparkleIcon } from "../components/icons";
import { DeconstructStylePickerModal } from "../features/deconstruct/DeconstructStylePickerModal";
import { useToast } from "../context/Toast";
import { BookExport } from "../features/export/ExportBookPanel";
import { useReportPresence } from "../features/presence/PresenceProvider";
import { ConfirmModeControl } from "../features/proposals/ConfirmModeControl";
import { api, jsonBody } from "../lib/api";
import { isSubmitEnter } from "../lib/ime";
import { Link } from "../lib/router";

const StyleBlendModal = lazy(() =>
  import("../features/style-compare/StyleBlendModal").then((m) => ({ default: m.StyleBlendModal })),
);

interface BookSettings {
  version: string;
  preferences: string;
  styleSample: string;
  styleNotes: string;
  bannedWords: string[];
  targetWords: number;
  lookahead: number;
  reviewStrictness: "low" | "medium" | "high";
  repeatWindow: number;
  contextLimit: number;
  largeEditThreshold: number;
  confirmMode?: BookConfirmMode;
  prewriteEnabled?: boolean;
  repairNotice?: string;
}

const NUMBERS = [
  { field: "targetWords", label: "每章目标字数", min: 100, max: 20000, step: 1 },
  { field: "lookahead", label: "带入后续章纲数", min: 0, max: 20, step: 1 },
  { field: "contextLimit", label: "资料包上限", min: 1000, max: 200000, step: 1 },
  { field: "repeatWindow", label: "重复检测章数", min: 1, max: 30, step: 1 },
  { field: "largeEditThreshold", label: "大改自动开线阈值（0 关闭）", min: 0, max: 1, step: 0.01 },
] as const;

function parsePreferenceItems(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*[-•*]\s*/, "").trim())
    .filter(Boolean);
}

function serializePreferenceItems(items: readonly string[]): string {
  return items
    .map((item) => item.trim())
    .filter(Boolean)
    .map((item) => `- ${item}`)
    .join("\n");
}

export function BookSettingsPage({ bookId }: { bookId: string }): ReactNode {
  const [book, setBook] = useState<BookSummary | null>(null);
  const [settings, setSettings] = useState<BookSettings | null>(null);
  const [prefItems, setPrefItems] = useState<string[]>([]);
  const [newPref, setNewPref] = useState("");
  const [words, setWords] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [saving, setSaving] = useState(false);
  const [stylePickerOpen, setStylePickerOpen] = useState(false);
  const [styleBlendOpen, setStyleBlendOpen] = useState(false);
  const { showToast } = useToast();
  const base = `/api/books/${bookId}`;
  useReportPresence(book ? {
    bookId,
    lineId: book.activeLineId ?? "main",
    view: "book-settings",
    chapterId: null,
    selectedCardId: null,
  } : null);

  useEffect(() => {
    let current = true;
    setError(null);
    void Promise.all([
      api<{ book: BookSummary }>(base),
      api<{ settings: BookSettings }>(`${base}/settings`),
    ]).then(([bookResult, settingsResult]) => {
      if (!current) return;
      setBook(bookResult.book);
      setSettings(settingsResult.settings);
      setPrefItems(parsePreferenceItems(settingsResult.settings.preferences ?? ""));
      setWords((settingsResult.settings.bannedWords ?? []).join("\n"));
    }).catch((caught: unknown) => {
      if (current) setError(caught instanceof Error ? caught.message : "本书设置读不了");
    });
    return () => { current = false; };
  }, [base, reload]);

  function change(patch: Partial<BookSettings>) {
    setSettings((current) => current ? { ...current, ...patch } : current);
  }

  function updatePrefItems(next: string[]) {
    setPrefItems(next);
    change({ preferences: serializePreferenceItems(next) });
  }

  function addPrefItem() {
    const trimmed = newPref.trim();
    if (!trimmed) return;
    if (!prefItems.includes(trimmed)) {
      updatePrefItems([...prefItems, trimmed]);
    }
    setNewPref("");
  }

  function handlePrefKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (isSubmitEnter(event)) {
      event.preventDefault();
      addPrefItem();
    }
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!settings || saving) return;
    for (const { field, label, min, max } of NUMBERS) {
      const val = settings[field];
      if (!Number.isFinite(val)) {
        setError(`「${label}」请填写有效数字`);
        return;
      }
      if (val < min || val > max) {
        setError(`「${label}」需在 ${min} 到 ${max} 之间`);
        return;
      }
    }
    setSaving(true);
    setError(null);
    try {
      const preferences = serializePreferenceItems(prefItems);
      const response = await api<{ settings: BookSettings }>(`${base}/settings`, {
        method: "PUT",
        body: jsonBody({
          ...settings,
          preferences,
          confirmMode: settings.confirmMode ?? "checklist",
          prewriteEnabled: settings.prewriteEnabled ?? true,
          bannedWords: words.split(/\r?\n/).map((word) => word.trim()).filter(Boolean),
        }),
      });
      setSettings(response.settings);
      setPrefItems(parsePreferenceItems(response.settings.preferences ?? ""));
      setWords((response.settings.bannedWords ?? []).join("\n"));
      showToast("本书设置已保存", "success");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "本书设置没有保存，请再试一次");
    } finally {
      setSaving(false);
    }
  }

  return <div className="app-frame">
    <TopBar book={book} section="book-settings" onLineChanged={() => setReload((value) => value + 1)} />
    <main className="app-main">
      <div className="page page-narrow page-workbench page-book-settings">
        <header className="page-header"><h1 className="page-title">本书设置</h1></header>
        {!settings && !error ? <LoadingBlock /> : null}
        {settings?.repairNotice ? (
          <div className="alert alert-warning" role="status">{settings.repairNotice}</div>
        ) : null}
        {error ? (settings ? <p className="alert alert-error" role="alert">{error}</p> :
          <PageError message={error} onRetry={() => setReload((value) => value + 1)} />) : null}
        {settings ? <form className="settings-form glass stack" onSubmit={(event) => void save(event)}>
          <fieldset className="stack" disabled={saving}>
            <div className="field">
              <span className="label">本书写作偏好</span>
              <span className="field-hint">
                拒绝计划或改动提案时填写的原因会自动沉淀到这里，写章、审稿与对话都会持续遵循。
              </span>
              <div className="stack-sm">
                {prefItems.length === 0 ? (
                  <p className="hint">还没有单独记录的写作偏好，可以在下方添加。</p>
                ) : (
                  prefItems.map((item, idx) => (
                    <div className="row" key={idx} style={{ gap: "var(--space-2)" }}>
                      <input
                        className="input"
                        style={{ flex: "1 1 auto" }}
                        aria-label={`写作偏好第 ${idx + 1} 条`}
                        value={item}
                        onChange={(event) => {
                          const next = prefItems.map((v, i) => (i === idx ? event.target.value : v));
                          updatePrefItems(next);
                        }}
                      />
                      <button
                        type="button"
                        className="btn btn-icon btn-sm btn-quiet"
                        aria-label={`删除偏好：${item}`}
                        onClick={() => updatePrefItems(prefItems.filter((_, i) => i !== idx))}
                      >
                        <CloseIcon size="sm" />
                      </button>
                    </div>
                  ))
                )}
                <div className="row row-wrap" style={{ gap: "var(--space-2)" }}>
                  <input
                    className="input"
                    style={{ flex: "1 1 220px" }}
                    aria-label="新增写作偏好"
                    placeholder="例如：少用心理独白、保持悬疑克制节奏…"
                    value={newPref}
                    maxLength={240}
                    onChange={(event) => setNewPref(event.target.value)}
                    onKeyDown={handlePrefKeyDown}
                  />
                  <button
                    type="button"
                    className="btn btn-sm btn-outline"
                    disabled={!newPref.trim()}
                    onClick={addPrefItem}
                  >
                    <PlusIcon size="sm" />
                    添加偏好
                  </button>
                </div>
              </div>
            </div>

            <div className="field">
              <span className="label">提案确认档位</span>
              <ConfirmModeControl
                value={settings.confirmMode ?? "checklist"}
                disabled={saving}
                onChange={(next) => change({ confirmMode: next })}
              />
            </div>

            <label className="batch-check-label">
              <input
                type="checkbox"
                checked={settings.prewriteEnabled !== false}
                onChange={(event) => change({ prewriteEnabled: event.currentTarget.checked })}
              />
              <span>阅读或编辑当前章时，自动在后台提前写下一章（停留在待确认，绝不自动覆盖正文）</span>
            </label>

            <div className="row row-wrap" style={{ gap: "var(--space-2)" }}>
              <span className="label">文风与范文</span>
              <span className="spacer" />
              <button
                type="button"
                className="btn btn-sm btn-outline"
                onClick={() => setStylePickerOpen(true)}
              >
                <DeconstructIcon size="sm" />
                从拆书库选用文风
              </button>
              <button
                type="button"
                className="btn btn-sm btn-outline"
                onClick={() => setStyleBlendOpen(true)}
              >
                <SparkleIcon size="sm" />
                混合文风实验室
              </button>
            </div>
            <label className="field"><span className="label">风格说明</span>
              <textarea className="textarea" rows={3} value={settings.styleNotes ?? ""} onChange={(event) => change({ styleNotes: event.target.value })} />
            </label>
            <label className="field"><span className="label">范文片段</span>
              <textarea className="textarea" rows={4} value={settings.styleSample ?? ""} onChange={(event) => change({ styleSample: event.target.value })} />
            </label>
            <label className="field"><span className="label">禁用词（每行一个）</span>
              <textarea className="textarea" rows={4} value={words} onChange={(event) => setWords(event.target.value)} />
            </label>
            <div className="form-grid">
              {NUMBERS.map(({ field, label, min, max, step }) => <label className="field" key={field}>
                <span className="label">{label}</span>
                <input className="input" type="number" min={min} max={max} step={step}
                  value={Number.isFinite(settings[field]) ? settings[field] : ""}
                  onChange={(event) => change({ [field]: event.target.valueAsNumber })} required />
              </label>)}
              <label className="field"><span className="label">审稿严格度</span>
                <select className="select" value={settings.reviewStrictness} onChange={(event) => change({ reviewStrictness: event.target.value as BookSettings["reviewStrictness"] })}>
                  <option value="low">低</option><option value="medium">中</option><option value="high">高</option>
                </select>
              </label>
            </div>
          </fieldset>
          <div className="row row-wrap">
            <button className="btn btn-primary" type="submit" disabled={saving}>{saving ? "正在保存…" : "保存本书设置"}</button>
            <Link className="btn btn-quiet" to={`/books/${bookId}/write`}>回到写作室</Link>
          </div>
        </form> : null}
        {book ? (
          <BookExport
            key={bookId}
            bookId={bookId}
            bookTitle={book.title}
            deviceLineId={book.activeLineId ?? "main"}
          />
        ) : null}
        <DeconstructStylePickerModal
          open={stylePickerOpen}
          bookId={bookId}
          lineId={book?.activeLineId}
          onClose={() => setStylePickerOpen(false)}
          onApplied={(result) => {
            setStylePickerOpen(false);
            setSettings((prev) =>
              prev
                ? {
                    ...prev,
                    styleNotes: result.settings.styleNotes,
                    styleSample: result.settings.styleSample,
                  }
                : prev,
            );
            setReload((value) => value + 1);
            const note = result.warnings?.length ? "（超长部分已按段安全截断）" : "";
            showToast(`已从拆书库应用文风到本书${note}`, "success");
          }}
        />
        {styleBlendOpen ? (
          <Suspense fallback={null}>
            <StyleBlendModal
              open={styleBlendOpen}
              bookId={bookId}
              lineId={book?.activeLineId}
              onClose={() => setStyleBlendOpen(false)}
              onApplied={() => {
                setStyleBlendOpen(false);
                setReload((value) => value + 1);
                showToast("混合文风已应用到本书", "success");
              }}
            />
          </Suspense>
        ) : null}
      </div>
    </main>
  </div>;
}
