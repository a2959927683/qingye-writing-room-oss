import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { DeconstructChapter, DeconstructTechnique } from "../../../shared/types";
import { ArrowRightIcon, CheckIcon, RefreshIcon, SparkleIcon, WarningIcon } from "../../components/icons";
import { errorMessage } from "../../lib/api";
import { getDeconstructTechniques } from "./deconstruct-api";

export interface DeconstructTechniquesViewProps {
  workId: string;
  techniques?: DeconstructTechnique[];
  chapters?: DeconstructChapter[];
  refreshVersion?: number;
  onSelectChapter?: (chapterId: string) => void;
  onAttachTechnique?: (technique: DeconstructTechnique) => void;
}

export function DeconstructTechniquesView({
  workId,
  techniques: externalTechniques,
  chapters = [],
  refreshVersion = 0,
  onSelectChapter,
  onAttachTechnique,
}: DeconstructTechniquesViewProps): ReactNode {
  const [loadedTechniques, setLoadedTechniques] = useState<DeconstructTechnique[]>(
    externalTechniques ?? [],
  );
  const [loading, setLoading] = useState(externalTechniques === undefined);
  const [error, setError] = useState<string | null>(null);
  const [selectedCategory, setSelectedCategory] = useState<string>("全部");
  const [searchInput, setSearchInput] = useState("");
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const hasLoadedRef = useRef(externalTechniques !== undefined);

  const fetchTechniques = useCallback(
    async (signal?: AbortSignal, silent = false) => {
      if (!silent) setLoading(true);
      setError(null);
      try {
        const res = await getDeconstructTechniques(workId, signal);
        if (signal?.aborted) return;
        setLoadedTechniques(Array.isArray(res.techniques) ? res.techniques : []);
        hasLoadedRef.current = true;
      } catch (err) {
        if (signal?.aborted) return;
        setError(errorMessage(err, "加载抽象技法清单失败，请稍后重试"));
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [workId],
  );

  useEffect(() => {
    if (externalTechniques !== undefined) {
      setLoadedTechniques(Array.isArray(externalTechniques) ? externalTechniques : []);
      setLoading(false);
      hasLoadedRef.current = true;
      return;
    }
    const controller = new AbortController();
    void fetchTechniques(controller.signal, hasLoadedRef.current);
    return () => controller.abort();
  }, [externalTechniques, fetchTechniques, refreshVersion]);

  const techniques = useMemo(() => {
    const raw = externalTechniques !== undefined ? externalTechniques : loadedTechniques;
    return Array.isArray(raw) ? raw : [];
  }, [externalTechniques, loadedTechniques]);

  const chapterById = useMemo(() => {
    const map = new Map<string, DeconstructChapter>();
    for (const ch of chapters ?? []) map.set(ch.id, ch);
    return map;
  }, [chapters]);

  const categories = useMemo(() => {
    const set = new Set<string>();
    for (const tech of techniques) {
      const cat = (tech.category ?? "").trim();
      if (cat) set.add(cat);
    }
    return ["全部", ...Array.from(set)];
  }, [techniques]);

  const filtered = useMemo(() => {
    const keyword = searchInput.trim().toLowerCase();
    return techniques.filter((tech) => {
      const cat = (tech.category ?? "").trim();
      if (selectedCategory !== "全部" && cat !== selectedCategory) return false;
      if (!keyword) return true;
      const steps = Array.isArray(tech.executionSteps) ? tech.executionSteps : [];
      const haystack = [
        tech.title ?? "",
        cat,
        tech.abstractPrinciple ?? "",
        tech.applicableScenarios ?? "",
        tech.pitfalls ?? "",
        ...steps,
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(keyword);
    });
  }, [techniques, selectedCategory, searchInput]);

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" && !event.nativeEvent.isComposing && event.keyCode !== 229) {
      event.preventDefault();
    }
  };

  const handleCopyPrinciple = async (tech: DeconstructTechnique) => {
    const steps = Array.isArray(tech.executionSteps) ? tech.executionSteps : [];
    const lines = [
      `【${tech.category || "通用技法"}】${tech.title || ""}`,
      `核心原则：${tech.abstractPrinciple || ""}`,
      ...(steps.length > 0
        ? ["执行步骤：", ...steps.map((s, idx) => `${idx + 1}. ${s}`)]
        : []),
      ...(tech.pitfalls ? [`避坑提醒：${tech.pitfalls}`] : []),
    ];
    try {
      await navigator.clipboard.writeText(lines.join("\n"));
      setCopiedId(tech.id);
      setTimeout(() => setCopiedId((prev) => (prev === tech.id ? null : prev)), 2000);
    } catch {

    }
  };

  if (loading) {
    return (
      <div className="deconstruct-empty" role="status">
        <p className="deconstruct-empty-desc">正在加载抽象技法清单…</p>
      </div>
    );
  }

  if (error) {
    return (
      <div className="deconstruct-empty" role="alert">
        <WarningIcon size="xl" />
        <p className="deconstruct-empty-title">技法清单加载失败</p>
        <p className="deconstruct-empty-desc">{error}</p>
        <button
          type="button"
          className="btn btn-primary deconstruct-action-btn"
          onClick={() => void fetchTechniques()}
        >
          <RefreshIcon size="sm" />
          重新加载
        </button>
      </div>
    );
  }

  if (techniques.length === 0) {
    return (
      <div className="deconstruct-empty">
        <p className="deconstruct-empty-title">暂无抽象技法</p>
        <p className="deconstruct-empty-desc">
          运行快速档或完整档拆书后，系统会提炼脱离原书情节与人名的抽象写作技法，供你在框架初稿生成与框架体检时一键挂载。
        </p>
      </div>
    );
  }

  return (
    <div className="deconstruct-techniques-view">
      <div className="deconstruct-cards-toolbar">
        <div className="deconstruct-card-tags" role="tablist" aria-label="技法分类筛选">
          {categories.map((category) => (
            <button
              key={category}
              type="button"
              role="tab"
              aria-selected={selectedCategory === category}
              className={`deconstruct-tab${selectedCategory === category ? " is-active" : ""}`}
              onClick={() => setSelectedCategory(category)}
            >
              {category}
            </button>
          ))}
        </div>

        <input
          type="search"
          className="input deconstruct-ask-input"
          value={searchInput}
          onChange={(e) => setSearchInput(e.target.value)}
          onKeyDown={handleSearchKeyDown}
          placeholder="搜索技法名称、原则或适用场景…"
          aria-label="搜索抽象技法"
        />
      </div>

      <p className="deconstruct-estimate-note">
        所有技法均已剥离原书情节与专有名词；在书籍的「框架」页生成框架初稿或运行框架体检时可直接勾选挂载（单次最多 12 条）。
      </p>

      {filtered.length === 0 ? (
        <div className="deconstruct-empty">
          <p className="deconstruct-empty-desc">当前筛选条件下没有匹配的技法。</p>
        </div>
      ) : (
        <div className="deconstruct-technique-list">
          {filtered.map((tech, techIdx) => {
            const steps = Array.isArray(tech.executionSteps) ? tech.executionSteps : [];
            const sourceChapterIds = Array.isArray(tech.sourceChapterIds)
              ? tech.sourceChapterIds
              : [];
            return (
              <article key={tech.id || `tech-${techIdx}`} className="deconstruct-technique-card">
                <div className="deconstruct-chart-head">
                  <span className="deconstruct-badge">{tech.category || "通用技法"}</span>
                  <div className="deconstruct-card-tags">
                    <button
                      type="button"
                      className="btn btn-quiet btn-sm deconstruct-action-btn"
                      onClick={() => void handleCopyPrinciple(tech)}
                    >
                      {copiedId === tech.id ? <CheckIcon size="sm" /> : null}
                      {copiedId === tech.id ? "已复制" : "复制摘要"}
                    </button>
                    {onAttachTechnique && (
                      <button
                        type="button"
                        className="btn btn-outline btn-sm deconstruct-action-btn"
                        onClick={() => onAttachTechnique(tech)}
                      >
                        <SparkleIcon size="sm" />
                        选用技法
                      </button>
                    )}
                  </div>
                </div>

                <h3 className="deconstruct-technique-title">{tech.title || "未命名技法"}</h3>
                <p className="deconstruct-technique-principle">{tech.abstractPrinciple || ""}</p>

                {steps.length > 0 && (
                  <ol className="deconstruct-technique-steps">
                    {steps.map((step, idx) => (
                      <li key={idx}>{step}</li>
                    ))}
                  </ol>
                )}

                {tech.applicableScenarios && (
                  <p className="deconstruct-subtitle">适用场景：{tech.applicableScenarios}</p>
                )}

                {tech.pitfalls && (
                  <p className="deconstruct-technique-pitfalls">避坑提醒：{tech.pitfalls}</p>
                )}

                {sourceChapterIds.length > 0 && onSelectChapter && (
                  <div className="deconstruct-ask-citations" aria-label="来源章节溯源">
                    {sourceChapterIds.map((chId) => {
                      const ch = chapterById.get(chId);
                      const label = ch ? `第${ch.chapterOrder}章 ${ch.title}` : `溯源章节`;
                      return (
                        <button
                          key={chId}
                          type="button"
                          className="deconstruct-citation-btn"
                          onClick={() => onSelectChapter(chId)}
                        >
                          {label}
                          <ArrowRightIcon size="xs" />
                        </button>
                      );
                    })}
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
