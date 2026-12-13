import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { AI_PROTOCOLS, AI_TASK_TYPES, type AiProtocol, type AiSettingsPublic, type AiTaskModel, type AiTaskType, type AiTestResult, type AiThinking } from "../../shared/types";
import { TopBar } from "../components/TopBar";
import { CheckIcon, KeyIcon, LockIcon, WarningIcon } from "../components/icons";
import { useAiSettings } from "../context/AiSettings";
import { useToast } from "../context/Toast";
import { GenreManagerModal } from "../features/genres/GenreManagerModal";
import { ShortcutsHelpCard } from "../features/shortcuts/ShortcutsHelpCard";
import { ThemeSelector } from "../features/themes/ThemeSelector";
import { api } from "../lib/api";
import { Link } from "../lib/router";

function validateUrl(value: string): string | null {
  if (!value.trim()) return "请填写中转站地址";
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return "地址要以 http:// 或 https:// 开头";
    }
    if (!url.hostname) return "地址里缺少主机名";
  } catch {
    return "地址格式不对，请检查是否少了 https://";
  }
  return null;
}

const NEW_KEY_REQUIRED = "更换中转站域名、端口或协议后，请重新填写密钥";

function changedOrigin(saved: string, next: string): boolean {
  try {
    return new URL(saved).origin !== new URL(next).origin;
  } catch {
    return false;
  }
}

const MODEL_MAX_LENGTH = 200;
const PROTOCOL_LABELS: Record<AiProtocol, string> = {
  "openai-chat": "OpenAI Chat Completions",
  "openai-responses": "OpenAI Responses",
  "anthropic-messages": "Anthropic Messages",
};
const TASK_LABELS: Record<AiTaskType, string> = {
  write: "写作", review: "审稿", chat: "对话", memory: "记忆", "book-analysis": "拆书",
};
const DEFAULT_THINKING: Record<AiTaskType, AiThinking> = {
  write: "high", review: "high", chat: "medium", memory: "low", "book-analysis": "low",
};

function validateModel(value: string): string | null {
  const model = value.trim();
  if (!model) return "请填写模型名";
  if (model.length > MODEL_MAX_LENGTH) {
    return `模型名太长了，最多 ${MODEL_MAX_LENGTH} 个字符，请检查是否多粘了一段`;
  }
  return null;
}

export function SettingsPage(): ReactNode {
  const { settings, loading, error: settingsError, setSettings, refresh } = useAiSettings();
  const { showToast } = useToast();
  const [genreModalOpen, setGenreModalOpen] = useState(false);
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");

  const [keyRevision, setKeyRevision] = useState(0);
  const [model, setModel] = useState("");
  const [protocol, setProtocol] = useState<AiProtocol>("openai-chat");
  const [tasks, setTasks] = useState<Partial<Record<AiTaskType, AiTaskModel>>>({});
  const [available, setAvailable] = useState<{ models: string[]; message?: string; forConnection: string } | null>(null);
  const [loadingModels, setLoadingModels] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<AiTestResult | null>(null);

  const [testedFor, setTestedFor] = useState<{
    baseUrl: string;
    keyRevision: number;
    model: string;
    protocol: AiProtocol;
  } | null>(null);
  const hydrated = useRef(false);

  useEffect(() => {
    if (!settings || hydrated.current) return;
    setBaseUrl(settings.baseUrl);
    setModel(settings.model);
    setProtocol(settings.protocol);
    const saved = settings.taskModels ?? {};
    setTasks(Object.fromEntries(AI_TASK_TYPES.flatMap((task) => {
      const entry = saved[task];
      if (!entry || (entry.model === settings.model && entry.thinking === DEFAULT_THINKING[task])) return [];
      return [[task, entry]];
    })));
    hydrated.current = true;
  }, [settings]);

  const configured = settings?.configured ?? false;
  const needsNewKey = !!settings?.keyMasked && changedOrigin(settings.baseUrl, baseUrl);
  const keyError = !apiKey.trim() && needsNewKey ? NEW_KEY_REQUIRED : null;
  const connections = JSON.stringify([baseUrl.trim(), keyRevision, protocol]);
  const availableModels = available?.forConnection === connections ? available : null;
  const testStale =
    testResult !== null &&
    testedFor !== null &&
    (baseUrl.trim() !== testedFor.baseUrl ||
      model.trim() !== testedFor.model ||
      keyRevision !== testedFor.keyRevision || protocol !== testedFor.protocol);

  function updateTask(task: AiTaskType, patch: Partial<AiTaskModel>): void {
    setTasks((current) => ({
      ...current,
      [task]: { model: "", thinking: DEFAULT_THINKING[task], ...current[task], ...patch },
    }));
  }

  async function fetchModels(): Promise<void> {
    const message = validateUrl(baseUrl) ?? keyError;
    if (message) {
      setFormError(message);
      return;
    }
    setFormError(null);
    setLoadingModels(true);
    try {
      const result = await api<{ models: string[]; message?: string }>("/api/ai/models", {
        method: "POST",
        body: JSON.stringify({ baseUrl: baseUrl.trim(), protocol, ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}) }),
      });
      setAvailable({ ...result, forConnection: connections });
    } catch (caught) {
      setAvailable({ models: [], message: caught instanceof Error ? caught.message : "模型列表读不了，可以手动填写", forConnection: connections });
    } finally {
      setLoadingModels(false);
    }
  }

  async function handleSave(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (saving) return;
    setFormError(null);
    const urlError = validateUrl(baseUrl) ?? keyError;
    if (urlError) {
      setFormError(urlError);
      return;
    }
    const modelError = validateModel(model);
    if (modelError) {
      setFormError(modelError);
      return;
    }
    if (!apiKey.trim() && !settings?.keyMasked) {
      setFormError("请填写密钥");
      return;
    }
    setSaving(true);
    try {
      const data = await api<{ settings: AiSettingsPublic }>("/api/ai/settings", {
        method: "PUT",
        body: JSON.stringify({
          baseUrl: baseUrl.trim(),
          model: model.trim(),
          protocol,
          taskModels: Object.fromEntries(
            AI_TASK_TYPES.map((task) => {
              const entry = tasks[task];
              if (!entry) return [task, null];
              return [task, { ...entry, model: entry.model.trim() }];
            }),
          ),
          ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        }),
      });
      setSettings(data.settings);

      setBaseUrl(data.settings.baseUrl);
      setApiKey("");
      setKeyRevision((current) => current + 1);
      setAvailable(null);
      setTestResult(null);
      setTestedFor(null);
      showToast("中转站设置已保存，AI 按钮现在可用了", "success");
    } catch (caught) {
      setFormError(caught instanceof Error ? caught.message : "保存失败，请稍后再试");
    } finally {
      setSaving(false);
    }
  }

  async function handleTest(): Promise<void> {
    if (testing) return;
    setFormError(null);
    setTestResult(null);
    const urlError = validateUrl(baseUrl) ?? keyError;
    if (urlError) {
      setFormError(urlError);
      return;
    }
    const modelError = validateModel(model);
    if (modelError) {
      setFormError(modelError);
      return;
    }
    if (!apiKey.trim() && !settings?.keyMasked) {
      setFormError("请填写密钥");
      return;
    }
    setTesting(true);
    const snapshot = { baseUrl: baseUrl.trim(), keyRevision, model: model.trim(), protocol };
    try {
      const result = await api<AiTestResult>("/api/ai/test", {
        method: "POST",
        body: JSON.stringify({
          baseUrl: snapshot.baseUrl,
          model: snapshot.model,
          protocol: snapshot.protocol,
          ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        }),
      });
      setTestResult(result);
      setTestedFor(snapshot);
    } catch (caught) {
      setTestResult({
        ok: false,
        message: caught instanceof Error ? caught.message : "测试连接失败，请稍后再试",
      });
      setTestedFor(snapshot);
    } finally {
      setTesting(false);
    }
  }

  return (
    <div className="app-frame">
      <TopBar section="settings" />
      <main className="app-main">
        <div className="page page-narrow page-workbench page-app-settings">
          <header className="page-header">
            <h1 className="page-title">写作室设置</h1>
            <p className="page-subtitle">
              调整外观、文体模板和 AI 连接。
            </p>
          </header>

          <ThemeSelector />

          <section className="settings-card glass stack-sm" aria-label="文体模板管理">
            <div className="row row-wrap" style={{ justifyContent: "space-between", alignItems: "center" }}>
              <div className="stack-sm">
                <span className="eyebrow">文体模板</span>
                <p className="hint" style={{ margin: 0 }}>
                  管理内置与自定义文体（小说、随笔散文、纪实、日记、哲学与思考或自建模板），改删不影响已建旧书。
                </p>
              </div>
              <button
                type="button"
                className="btn btn-outline"
                style={{ minHeight: "var(--control-h)" }}
                onClick={() => setGenreModalOpen(true)}
              >
                管理文体模板
              </button>
            </div>
          </section>

          <GenreManagerModal open={genreModalOpen} onClose={() => setGenreModalOpen(false)} />

          {settingsError ? (
            <div className="alert alert-error" role="alert">
              <WarningIcon size="lg" className="alert-icon" />
              <div className="stack-sm">
                <span>{settingsError}</span>
                <button type="button" className="btn btn-sm btn-outline" onClick={() => void refresh()}>
                  重新读取
                </button>
              </div>
            </div>
          ) : null}

          <div className="settings-layout">
            <aside className="settings-intro glass">
              <span className="deco deco-writing" aria-hidden="true" />
              <h2 className="section-title">先接通，再动笔</h2>
              <p className="section-note">
                没配好中转站时，所有 AI 按钮都会置灰，旁边写着“先去设置填写中转站”。手动建书、写字不受影响。
              </p>
              <div className="settings-points">
                <div className="settings-point">
                  <span className="settings-point-num">1</span>
                  <span>
                    填中转站地址。多数中转站填到 <code>/v1</code> 这一层；也可以直接粘贴完整的
                    chat completions 地址，保存时会自动去掉多余的一段。
                  </span>
                </div>
                <div className="settings-point">
                  <span className="settings-point-num">2</span>
                  <span>保存后只显示密钥后 4 位。同一地址可留空沿用；更换域名、端口或 HTTP/HTTPS 后需重新填写。</span>
                </div>
                <div className="settings-point">
                  <span className="settings-point-num">3</span>
                  <span>点“测试连接”会真的发一次请求，并显示首字耗时。失败时给出中文原因。</span>
                </div>
              </div>
            </aside>

            <section className="settings-form glass" aria-labelledby="settings-form-title">
              <h2 className="section-title" id="settings-form-title">
                中转站
              </h2>
              <div className="divider form-divider" />
              {loading && !settings ? (
                <div className="row">
                  <span className="spinner" />
                  <span className="hint">正在读取设置…</span>
                </div>
              ) : (
                <form onSubmit={(event) => void handleSave(event)} noValidate>
                  {(settings as (AiSettingsPublic & { repairHint?: string }) | null)?.repairHint ? (
                    <div className="alert alert-warning" role="status">
                      <WarningIcon size="lg" className="alert-icon" />
                      <span>{(settings as AiSettingsPublic & { repairHint?: string }).repairHint}</span>
                    </div>
                  ) : null}
                  {!configured ? (
                    <div className="ai-gate ai-gate-flush">
                      <WarningIcon size="lg" />
                      <span>还没有配置中转站。填好并保存后，所有 AI 按钮才会变为可用。</span>
                    </div>
                  ) : null}

                  <div className="stack">
                    <div className="field">
                      <label className="label" htmlFor="relay-url">
                        中转站地址
                      </label>
                      <input
                        id="relay-url"
                        aria-describedby="relay-url-hint"
                        className="input"
                        value={baseUrl}
                        onChange={(event) => {
                          setBaseUrl(event.target.value);
                          if (formError === NEW_KEY_REQUIRED) setFormError(null);
                        }}
                        placeholder="https://example.com/v1"
                        autoComplete="off"
                        spellCheck={false}
                      />
                      <span id="relay-url-hint" className="hint">
                        New API 只提供域名时，用 OpenAI 协议通常要在末尾加 <code>/v1</code>；已有自定义路径则按中转站说明填写。
                      </span>
                    </div>

                    <div className="field">
                      <label className="label" htmlFor="relay-key">
                        密钥
                        {settings?.keyMasked ? (
                          <span className="key-mask">
                            <LockIcon size="xs" />
                            已保存 · {settings.keyMasked}
                          </span>
                        ) : (
                          <span className="label-note">只存服务器，不回传</span>
                        )}
                      </label>
                      <input
                        id="relay-key"
                        className="input"
                        type="password"
                        value={apiKey}
                        onChange={(event) => {
                          setApiKey(event.target.value);
                          setKeyRevision((current) => current + 1);
                          if (formError === NEW_KEY_REQUIRED) setFormError(null);
                        }}
                        aria-describedby={needsNewKey ? "relay-key-hint" : undefined}
                        placeholder={settings?.keyMasked && !needsNewKey ? "留空表示不修改已保存的密钥" : "填写中转站密钥"}
                        autoComplete="new-password"
                        spellCheck={false}
                      />
                      {needsNewKey ? (
                        <span id="relay-key-hint" className="hint" role="status">中转站地址已更换，不会沿用之前的密钥。</span>
                      ) : null}
                    </div>

                    <label className="field">
                      <span className="label">协议</span>
                      <select className="select" value={protocol} onChange={(event) => setProtocol(event.target.value as AiProtocol)}>
                        {AI_PROTOCOLS.map((id) => <option key={id} value={id}>{PROTOCOL_LABELS[id]}</option>)}
                      </select>
                    </label>

                    <div className="field">
                      <label className="label" htmlFor="relay-model">
                        模型
                        <span className="label-note">未单独配置的任务用这个模型</span>
                      </label>
                      <input
                        id="relay-model"
                        list={availableModels?.models.length ? "relay-model-options" : undefined}
                        className="input"
                        value={model}
                        onChange={(event) => setModel(event.target.value)}
                        placeholder="例如 deepseek-chat"
                        autoComplete="off"
                        spellCheck={false}
                        maxLength={MODEL_MAX_LENGTH}
                      />
                    </div>

                    <div className="row">
                      <button type="button" className="btn btn-outline" disabled={loadingModels} onClick={() => void fetchModels()}>
                        {loadingModels ? "正在读取模型…" : "获取模型列表"}
                      </button>
                      {availableModels?.message ? <span role="status" className="hint">{availableModels.message}</span> : null}
                      {availableModels?.models.length ? (
                        <select className="select" aria-label="从列表选择" value={availableModels.models.includes(model) ? model : ""}
                          onChange={(event) => { if (event.target.value) setModel(event.target.value); }}>
                          <option value="">从列表选择</option>
                          {availableModels.models.map((name) => <option key={name} value={name}>{name}</option>)}
                        </select>
                      ) : null}
                      <datalist id="relay-model-options">
                        {availableModels?.models.map((name) => <option key={name} value={name} />)}
                      </datalist>
                    </div>

                    <details className="task-model-settings">
                      <summary className="btn btn-outline">配置各类任务</summary>
                      <div className="stack">
                        {AI_TASK_TYPES.map((task) => (
                          <div key={task} className="task-model-row">
                            <label className="field">
                              <span className="label">{TASK_LABELS[task]}</span>
                              <input className="input" value={tasks[task]?.model ?? ""} placeholder={model || "使用默认模型"}
                                list={availableModels?.models.length ? "relay-model-options" : undefined}
                                onChange={(event) => updateTask(task, { model: event.target.value })} maxLength={MODEL_MAX_LENGTH} />
                            </label>
                            <label className="field">
                              <span className="label">{TASK_LABELS[task]}思考强度</span>
                              <select className="select" value={tasks[task]?.thinking ?? DEFAULT_THINKING[task]}
                                onChange={(event) => updateTask(task, { thinking: event.target.value as AiThinking })}>
                                <option value="low">低</option>
                                <option value="medium">中</option>
                                <option value="high">高</option>
                              </select>
                            </label>
                          </div>
                        ))}
                      </div>
                    </details>
                  </div>

                  {formError ? (
                    <div className="alert alert-error mt-4" role="alert">
                      <WarningIcon size="lg" className="alert-icon" />
                      <span>{formError}</span>
                    </div>
                  ) : null}

                  <div className="settings-actions">
                    <button type="submit" className="btn btn-primary" disabled={saving}>
                      {saving ? <span className="spinner" /> : <CheckIcon size="lg" />}
                      {saving ? "正在保存…" : "保存设置"}
                    </button>
                    <button
                      type="button"
                      className="btn btn-outline"
                      onClick={() => void handleTest()}
                      disabled={testing}
                    >
                      {testing ? <span className="spinner" /> : <KeyIcon size="lg" />}
                      {testing ? "正在测试…" : "测试连接"}
                    </button>
                    <Link to="/" className="btn btn-quiet">
                      回到书架
                    </Link>
                  </div>

                  {testResult ? (
                    <div
                      className={`test-result${testStale ? " is-stale" : ""}${
                        testResult.ok && !testStale ? " is-success" : !testStale ? " is-error" : ""
                      }`}
                      role="status"
                      aria-live="polite"
                    >
                      <span className="test-result-icon">
                        {testStale ? (
                          <WarningIcon size="xl" />
                        ) : testResult.ok ? (
                          <CheckIcon size="xl" />
                        ) : (
                          <WarningIcon size="xl" />
                        )}
                      </span>
                      <div className="stack-sm">
                        {testStale ? (
                          <>
                            <span className="test-result-title">配置已修改，请重新测试</span>
                            <span className="test-result-text">
                              下面这条是改之前的结果，不代表现在保存的内容。
                            </span>
                            <button
                              type="button"
                              className="btn btn-sm btn-outline test-result-action"
                              onClick={() => void handleTest()}
                            >
                              用新配置再测一次
                            </button>
                          </>
                        ) : (
                          <>
                            <span className="test-result-title">
                              {testResult.ok ? "连接成功" : "连接失败"}
                            </span>
                            {testResult.ok && testResult.firstTokenMs !== undefined ? (
                              <span className="test-latency">首字 {testResult.firstTokenMs} ms</span>
                            ) : null}
                            <span className="test-result-text">
                              {testResult.ok
                                ? `中转站已按 ${PROTOCOL_LABELS[protocol]} 协议连通。`
                                : testResult.message}
                            </span>
                          </>
                        )}
                      </div>
                    </div>
                  ) : null}
                </form>
              )}
            </section>
            <ShortcutsHelpCard />
          </div>
        </div>
      </main>
    </div>
  );
}
