import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import type { DeconstructTechnique, DeconstructTechniqueGroup } from "../../../shared/types";
import { ChevronDownIcon, RefreshIcon, SparkleIcon } from "../../components/icons";
import { errorMessage } from "../../lib/api";
import { listAllDeconstructTechniques } from "./deconstruct-api";

export interface TechniqueAttachPickerProps {
  selectedIds: string[];
  onChange: (nextIds: string[]) => void;
  genreId?: string;
  maxSelect?: number;
  disabled?: boolean;
  label?: string;
  compact?: boolean;
}

const DEFAULT_MAX_SELECT = 12;

export function TechniqueAttachPicker({
  selectedIds,
  onChange,
  genreId,
  maxSelect = DEFAULT_MAX_SELECT,
  disabled = false,
  label = "挂载拆书抽象技法（可选）",
  compact = false,
}: TechniqueAttachPickerProps): ReactNode {
  const [expanded, setExpanded] = useState(!compact);
  const [showAllGenres, setShowAllGenres] = useState(false);
  const [groups, setGroups] = useState<DeconstructTechniqueGroup[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [searchInput, setSearchInput] = useState("");
  const loadedKeyRef = useRef<string | null>(null);

  const queryKey = showAllGenres ? "__all__" : (genreId ?? "__all__");
  const hasSelection = selectedIds.length > 0;

  const fetchGroups = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setError(null);
      try {
        const res = await listAllDeconstructTechniques(
          showAllGenres ? undefined : genreId,
          signal,
        );
        if (signal?.aborted) return;
        setGroups(Array.isArray(res.groups) ? res.groups : []);
        loadedKeyRef.current = queryKey;
      } catch (err) {
        if (signal?.aborted) return;
        setError(errorMessage(err, "加载拆书技法库失败"));
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [genreId, showAllGenres, queryKey],
  );

  useEffect(() => {
    if (!expanded && !hasSelection) return;
    if (loadedKeyRef.current === queryKey) return;
    const controller = new AbortController();
    void fetchGroups(controller.signal);
    return () => controller.abort();
  }, [expanded, hasSelection, queryKey, fetchGroups]);

  const techniqueById = useMemo(() => {
    const map = new Map<string, { technique: DeconstructTechnique; workTitle: string }>();
    for (const group of groups) {
      for (const tech of group.techniques ?? []) {
        map.set(tech.id, { technique: tech, workTitle: group.workTitle });
      }
    }
    return map;
  }, [groups]);

  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);

  const filteredGroups = useMemo(() => {
    const q = searchInput.trim().toLowerCase();
    if (!q) return groups;
    return groups
      .map((group) => ({
        ...group,
        techniques: (group.techniques ?? []).filter((tech) => {
          const hay = [
            group.workTitle ?? "",
            tech.title ?? "",
            tech.category ?? "",
            tech.abstractPrinciple ?? "",
            tech.applicableScenarios ?? "",
          ]
            .join(" ")
            .toLowerCase();
          return hay.includes(q);
        }),
      }))
      .filter((group) => group.techniques.length > 0);
  }, [groups, searchInput]);

  const totalCount = useMemo(
    () => groups.reduce((acc, g) => acc + (g.techniques?.length ?? 0), 0),
    [groups],
  );

  const toggleId = (id: string) => {
    if (disabled) return;
    if (selectedSet.has(id)) {
      onChange(selectedIds.filter((item) => item !== id));
      return;
    }
    if (selectedIds.length >= maxSelect) return;
    onChange([...selectedIds, id]);
  };

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" && !event.nativeEvent.isComposing && event.keyCode !== 229) {
      event.preventDefault();
    }
  };

  return (
    <div className="deconstruct-technique-picker" aria-label={label}>
      <div className="deconstruct-chart-head">
        <button
          type="button"
          className="btn btn-quiet btn-sm deconstruct-action-btn"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
        >
          <SparkleIcon size="sm" />
          <span>{label}</span>
          <span className="deconstruct-badge">
            已选 {selectedIds.length}/{maxSelect}
          </span>
          <ChevronDownIcon size="sm" />
        </button>

        {selectedIds.length > 0 && !disabled && (
          <button
            type="button"
            className="btn btn-quiet btn-sm deconstruct-action-btn"
            onClick={() => onChange([])}
          >
            清空已选
          </button>
        )}
      </div>

      {selectedIds.length > 0 && (
        <div className="deconstruct-card-tags" aria-label="已挂载的抽象技法">
          {selectedIds.map((id) => {
            const entry = techniqueById.get(id);
            const title = entry ? entry.technique.title : id;
            return (
              <button
                key={id}
                type="button"
                className="deconstruct-citation-btn"
                disabled={disabled}
                onClick={() => toggleId(id)}
                title="点击移除该技法"
              >
                {title} ×
              </button>
            );
          })}
        </div>
      )}

      {expanded && (
        <>
          <div className="deconstruct-cards-toolbar">
            <input
              type="search"
              className="input deconstruct-ask-input"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              onKeyDown={handleSearchKeyDown}
              placeholder="搜索拆书技法名称、分类或原则…"
              aria-label="搜索可挂载的抽象技法"
              disabled={disabled}
            />
            {genreId && (
              <button
                type="button"
                className="btn btn-outline btn-sm deconstruct-action-btn"
                onClick={() => setShowAllGenres((prev) => !prev)}
              >
                {showAllGenres ? "仅看当前文体" : "显示全部文体"}
              </button>
            )}
            <button
              type="button"
              className="btn btn-quiet btn-sm deconstruct-action-btn"
              disabled={loading}
              onClick={() => void fetchGroups()}
              aria-label="刷新技法列表"
            >
              <RefreshIcon size="sm" />
            </button>
          </div>

          <p className="deconstruct-import-hint">
            仅注入抽象原则、执行步骤与避坑点，不携带原书情节与人名（最多勾选 {maxSelect} 条）。
          </p>

          {loading ? (
            <p className="deconstruct-subtitle" role="status">
              正在加载拆书技法…
            </p>
          ) : error ? (
            <p className="deconstruct-work-error" role="alert">
              {error}
            </p>
          ) : totalCount === 0 ? (
            <p className="deconstruct-subtitle">
              拆书库暂无可挂载的抽象技法，可在「拆书库」拆解作品后使用。
            </p>
          ) : filteredGroups.length === 0 ? (
            <p className="deconstruct-subtitle">没有符合关键词的抽象技法。</p>
          ) : (
            <div className="deconstruct-technique-picker-list">
              {filteredGroups.map((group) => (
                <div key={group.workId} className="deconstruct-twists-list">
                  <div className="deconstruct-chart-head">
                    <span className="deconstruct-field-label">来自《{group.workTitle}》</span>
                    <span className="deconstruct-badge is-neutral">
                      {(group.techniques ?? []).length} 条
                    </span>
                  </div>
                  {(group.techniques ?? []).map((tech) => {
                    const checked = selectedSet.has(tech.id);
                    const limitReached = !checked && selectedIds.length >= maxSelect;
                    return (
                      <label
                        key={tech.id}
                        className={`deconstruct-technique-option${checked ? " is-checked" : ""}`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={disabled || limitReached}
                          onChange={() => toggleId(tech.id)}
                        />
                        <div className="deconstruct-job-info">
                          <div className="deconstruct-chart-head">
                            <strong>{tech.title}</strong>
                            <span className="deconstruct-badge is-neutral">
                              {tech.category || "技法"}
                            </span>
                          </div>
                          <span className="deconstruct-subtitle">{tech.abstractPrinciple}</span>
                        </div>
                      </label>
                    );
                  })}
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
