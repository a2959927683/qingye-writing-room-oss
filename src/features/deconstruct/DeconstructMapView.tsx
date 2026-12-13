import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { DeconstructBookMap } from "../../../shared/types";
import { ArrowRightIcon, RefreshIcon, WarningIcon } from "../../components/icons";
import { errorMessage } from "../../lib/api";
import {
  getDeconstructMap,
  rebuildDeconstructMap,
  type DeconstructTemplateMeta,
} from "./deconstruct-api";
import { CharacterRelationMap } from "./CharacterRelationMap";
import { EmotionCurveChart } from "./EmotionCurveChart";
import { PayoffDensityChart, resolvePayoffLabel } from "./PayoffDensityChart";

export interface DeconstructMapViewProps {
  workId: string;
  genreId?: string;
  map?: DeconstructBookMap | null;
  templateMeta?: DeconstructTemplateMeta;
  onSelectChapter?: (chapterId: string) => void;
  onSelectCharacter?: (characterName: string) => void;
  onMapRebuilt?: (map: DeconstructBookMap) => void;
}

function getGenreMapLabels(genreId?: string, meta?: DeconstructTemplateMeta) {
  const effectiveGenre = meta?.genreId ?? genreId;
  const payoffLabel = resolvePayoffLabel(effectiveGenre, meta?.payoffLabel);
  if (effectiveGenre === "essay") {
    return {
      emotionTitle: "情感气韵起伏",
      moodLabel: meta?.moodLabel || "情感气韵",
      payoffLabel,
      payoffTitle: `${payoffLabel}与转折分布`,
      characterTitle: "人物与风物关联",
      worldTitle: meta?.worldbuildingLabel || "意象与主题推进节奏",
    };
  }
  if (effectiveGenre === "nonfiction") {
    return {
      emotionTitle: "叙事张力曲线",
      moodLabel: meta?.moodLabel || "叙事基调",
      payoffLabel,
      payoffTitle: `${payoffLabel}与关键节点`,
      characterTitle: "涉事人物关系图谱",
      worldTitle: meta?.worldbuildingLabel || "背景信息与信源投放节奏",
    };
  }
  return {
    emotionTitle: "情绪起伏曲线",
    moodLabel: meta?.moodLabel || "主导情绪",
    payoffLabel,
    payoffTitle: `${payoffLabel}与反转分布`,
    characterTitle: "人物关系图谱",
    worldTitle: meta?.worldbuildingLabel || "世界观与信息投放节奏",
  };
}

export function DeconstructMapView({
  workId,
  genreId,
  map: externalMap,
  templateMeta: externalMeta,
  onSelectChapter,
  onSelectCharacter,
  onMapRebuilt,
}: DeconstructMapViewProps): ReactNode {
  const [loadedMap, setLoadedMap] = useState<DeconstructBookMap | null>(externalMap ?? null);
  const [templateMeta, setTemplateMeta] = useState<DeconstructTemplateMeta | undefined>(externalMeta);
  const [loading, setLoading] = useState(externalMap === undefined);
  const [rebuilding, setRebuilding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedCharacter, setSelectedCharacter] = useState<string | null>(null);

  const fetchMap = useCallback(
    async (signal?: AbortSignal) => {
      setLoading(true);
      setError(null);
      try {
        const res = await getDeconstructMap(workId, signal);
        setLoadedMap(res.map);
        if (res.templateMeta) setTemplateMeta(res.templateMeta);
      } catch (err) {
        if (signal?.aborted) return;
        setError(errorMessage(err, "加载全书图谱失败，请稍后重试"));
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [workId],
  );

  useEffect(() => {
    if (externalMap !== undefined) {
      setLoadedMap(externalMap);
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    void fetchMap(controller.signal);
    return () => controller.abort();
  }, [externalMap, fetchMap]);

  useEffect(() => {
    if (externalMeta) setTemplateMeta(externalMeta);
  }, [externalMeta]);

  const handleRebuild = async () => {
    setRebuilding(true);
    setError(null);
    try {
      const res = await rebuildDeconstructMap(workId);
      setLoadedMap(res.map);
      onMapRebuilt?.(res.map);
    } catch (err) {
      setError(errorMessage(err, "重建全书图谱失败，请检查章节卡或模型配置"));
    } finally {
      setRebuilding(false);
    }
  };

  const map = externalMap !== undefined ? externalMap : loadedMap;
  const labels = getGenreMapLabels(map?.genreId ?? genreId, templateMeta);

  if (loading) {
    return (
      <div className="deconstruct-empty" role="status">
        <p className="deconstruct-empty-desc">正在加载全书图谱…</p>
      </div>
    );
  }

  if (error) {
    return (
      <div className="deconstruct-empty" role="alert">
        <WarningIcon size="xl" />
        <p className="deconstruct-empty-title">全书图谱加载失败</p>
        <p className="deconstruct-empty-desc">{error}</p>
        <button
          type="button"
          className="btn btn-primary deconstruct-action-btn"
          onClick={() => void fetchMap()}
        >
          <RefreshIcon size="sm" />
          重新加载
        </button>
      </div>
    );
  }

  if (!map) {
    return (
      <div className="deconstruct-empty">
        <p className="deconstruct-empty-title">尚未生成全书图谱</p>
        <p className="deconstruct-empty-desc">
          先在顶部启动快速档或完整档拆书任务，系统会基于章节卡自动聚合情绪曲线、{labels.payoffLabel}、人物关系与信息投放节奏。
        </p>
        <button
          type="button"
          className="btn btn-outline deconstruct-action-btn"
          disabled={rebuilding}
          onClick={() => void handleRebuild()}
        >
          <RefreshIcon size="sm" />
          {rebuilding ? "正在尝试生成…" : "基于已有章节卡生成图谱"}
        </button>
      </div>
    );
  }

  if (map.status === "failed" || map.status === "corrupt") {
    return (
      <div className="deconstruct-map-view">
        <div className="deconstruct-diagnostics" role="alert">
          <div className="deconstruct-chart-head">
            <strong>
              {map.status === "corrupt" ? "全书图谱数据已损坏" : "全书图谱聚合失败"}
            </strong>
            <button
              type="button"
              className="btn btn-primary btn-sm deconstruct-action-btn"
              disabled={rebuilding}
              onClick={() => void handleRebuild()}
            >
              <RefreshIcon size="sm" />
              {rebuilding ? "重建中…" : "重新生成图谱"}
            </button>
          </div>
          <span>你可以检查并修正失败的章节卡后，点击“重新生成图谱”恢复完整视图。</span>
          {map.rawOutputPreview && (
            <pre className="deconstruct-raw-preview">{map.rawOutputPreview}</pre>
          )}
        </div>
      </div>
    );
  }

  const isEssayOrNonfiction = (map.genreId ?? genreId) === "essay" || (map.genreId ?? genreId) === "nonfiction";

  return (
    <div className="deconstruct-map-view">
      <div className="deconstruct-chart-head">
        <div className="deconstruct-card-tags">
          <span className="deconstruct-badge">
            {map.analysisMode === "full" ? "完整档全书图谱" : "快速档抽样图谱"}
          </span>
          {templateMeta?.genreName && (
            <span className="deconstruct-badge is-neutral">{templateMeta.genreName}模板</span>
          )}
        </div>
        <button
          type="button"
          className="btn btn-outline btn-sm deconstruct-action-btn"
          disabled={rebuilding}
          onClick={() => void handleRebuild()}
        >
          <RefreshIcon size="sm" />
          {rebuilding ? "重建中…" : "基于当前章节卡重建图谱"}
        </button>
      </div>

      {map.summary && (
        <div className="deconstruct-map-summary" aria-label="全书结构总览">
          {map.summary}
        </div>
      )}

      <div className="deconstruct-chart-grid">
        <EmotionCurveChart
          points={map.emotionCurve}
          twists={map.twists}
          title={labels.emotionTitle}
          moodLabel={labels.moodLabel}
          onSelectChapter={onSelectChapter}
        />
        <PayoffDensityChart
          buckets={map.payoffDensity}
          twists={map.twists}
          volumes={isEssayOrNonfiction ? [] : map.volumes}
          genreId={map.genreId ?? genreId}
          payoffLabel={labels.payoffLabel}
          title={labels.payoffTitle}
          onSelectChapter={onSelectChapter}
        />
      </div>

      <CharacterRelationMap
        characters={map.characters}
        selectedCharacter={selectedCharacter}
        onSelectCharacter={(name) => {
          setSelectedCharacter(name);
          if (name && onSelectCharacter) onSelectCharacter(name);
        }}
        title={labels.characterTitle}
      />

      {isEssayOrNonfiction && map.volumes.length > 0 && (
        <section className="deconstruct-chart-card" aria-label="篇章结构">
          <div className="deconstruct-chart-head">
            <h3 className="deconstruct-chart-title">篇章与阶段结构</h3>
          </div>
          <div className="deconstruct-volumes-list">
            {map.volumes.map((volume, idx) => (
              <div key={`${volume.title}-${idx}`} className="deconstruct-volume-card">
                <div className="deconstruct-chart-head">
                  <strong>{volume.title}</strong>
                  <span className="deconstruct-badge is-neutral">
                    第 {volume.startChapterNumber}–{volume.endChapterNumber} 章
                  </span>
                </div>
                {volume.summary && <p className="deconstruct-card-summary">{volume.summary}</p>}
                {volume.climax && <span className="deconstruct-subtitle">核心高点：{volume.climax}</span>}
              </div>
            ))}
          </div>
        </section>
      )}

      {map.worldbuildingPacing.length > 0 && (
        <section className="deconstruct-chart-card" aria-label={labels.worldTitle}>
          <div className="deconstruct-chart-head">
            <h3 className="deconstruct-chart-title">{labels.worldTitle}</h3>
            <span className="deconstruct-badge is-neutral">
              共 {map.worldbuildingPacing.length} 个投放节点
            </span>
          </div>
          <div className="deconstruct-pacing-timeline">
            {map.worldbuildingPacing.map((item, idx) => (
              <div key={`${item.chapterId}-${idx}`} className="deconstruct-pacing-item">
                <div className="deconstruct-chart-head">
                  <div className="deconstruct-card-tags">
                    <span className="deconstruct-badge">第 {item.chapterNumber} 章</span>
                    <span className="deconstruct-badge is-annot">{item.category}</span>
                  </div>
                  {onSelectChapter && (
                    <button
                      type="button"
                      className="btn btn-quiet btn-sm deconstruct-action-btn"
                      onClick={() => onSelectChapter(item.chapterId)}
                    >
                      查看章节卡
                      <ArrowRightIcon size="sm" />
                    </button>
                  )}
                </div>
                <p className="deconstruct-card-summary">{item.disclosure}</p>
                {item.pacingNote && (
                  <span className="deconstruct-subtitle">节奏观察：{item.pacingNote}</span>
                )}
              </div>
            ))}
          </div>
        </section>
      )}
    </div>
  );
}
