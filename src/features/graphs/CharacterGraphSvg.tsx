import {
  useMemo,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import type { GraphEdge, GraphNode, RelationshipGraph } from "../../../shared/types";
import { CharacterFlowCanvas } from "./CharacterFlowCanvas";
import "./graphs.css";

export interface GraphChapterOption {
  id: string;
  number: number;
  title: string;
}

export interface CharacterGraphSvgProps {
  graph: RelationshipGraph | null;
  chapters?: GraphChapterOption[];
  asOfChapterId?: string | null;
  onChangeAsOf?: (chapterId: string | null) => void;
  includeCoAppearance?: boolean;
  onToggleCoAppearance?: (next: boolean) => void;
  maxNodes?: number;
  onChangeMaxNodes?: (nextMax: number) => void;
  loading?: boolean;
  onOpenChapter?: (chapterId: string) => void;
  onOpenLoreCard?: (cardId: string, origin: "local" | "series", seriesId?: string | null) => void;
  onCreateLoreCard?: (name: string) => void;
}

type Selection =
  | { kind: "node"; id: string }
  | { kind: "edge"; id: string }
  | null;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function safeNonNeg(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function originLabel(node: GraphNode): string {
  if (node.origin === "series") return "系列共享";
  if (node.unregistered || node.origin === "memory") return "未建卡主体";
  return "本书资料卡";
}

export function CharacterGraphSvg({
  graph,
  chapters = [],
  asOfChapterId = null,
  onChangeAsOf,
  includeCoAppearance = true,
  onToggleCoAppearance,
  maxNodes = 50,
  onChangeMaxNodes,
  loading = false,
  onOpenChapter,
  onOpenLoreCard,
  onCreateLoreCard,
}: CharacterGraphSvgProps): ReactNode {
  const [viewMode, setViewMode] = useState<"graph" | "list">("graph");
  const [selection, setSelection] = useState<Selection>(null);
  const [searchText, setSearchText] = useState("");

  const nodes = useMemo(() => graph?.nodes ?? [], [graph]);
  const edges = useMemo(() => graph?.edges ?? [], [graph]);

  const nodeById = useMemo(() => {
    const map = new Map<string, GraphNode>();
    for (const node of nodes) map.set(node.id, node);
    return map;
  }, [nodes]);

  const edgeById = useMemo(() => {
    const map = new Map<string, GraphEdge>();
    for (const edge of edges) map.set(edge.id, edge);
    return map;
  }, [edges]);

  const selectedNode = selection?.kind === "node" ? (nodeById.get(selection.id) ?? null) : null;
  const selectedEdge = selection?.kind === "edge" ? (edgeById.get(selection.id) ?? null) : null;

  const relatedEdges = useMemo(() => {
    if (!selectedNode) return [];
    return edges.filter((edge) => edge.source === selectedNode.id || edge.target === selectedNode.id);
  }, [edges, selectedNode]);

  const filteredListEdges = useMemo(() => {
    const clean = searchText.trim().toLocaleLowerCase("zh-CN");
    if (!clean) return edges;
    return edges.filter((edge) => {
      const s = nodeById.get(edge.source)?.name ?? "";
      const t = nodeById.get(edge.target)?.name ?? "";
      return [s, t, edge.label, edge.content, edge.quote ?? ""]
        .join(" ")
        .toLocaleLowerCase("zh-CN")
        .includes(clean);
    });
  }, [edges, nodeById, searchText]);

  const sliderValue = useMemo(() => {
    if (chapters.length === 0) return 0;
    if (!asOfChapterId) return chapters.length;
    const idx = chapters.findIndex((ch) => ch.id === asOfChapterId);
    return idx >= 0 ? idx + 1 : chapters.length;
  }, [asOfChapterId, chapters]);

  const currentAsOfChapter = useMemo(() => {
    if (chapters.length === 0 || sliderValue <= 0 || sliderValue > chapters.length) return null;
    if (!asOfChapterId) return null;
    return chapters[sliderValue - 1] ?? null;
  }, [asOfChapterId, chapters, sliderValue]);

  function handleSliderChange(nextValue: number): void {
    if (!onChangeAsOf || chapters.length === 0) return;
    if (nextValue >= chapters.length) {
      onChangeAsOf(null);
      return;
    }
    const target = chapters[Math.max(0, nextValue - 1)];
    onChangeAsOf(target ? target.id : null);
  }

  function handleSearchKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key === "Enter" && !event.nativeEvent.isComposing && event.keyCode !== 229) {
      event.currentTarget.blur();
    }
  }

  const hasData = nodes.length > 0;

  return (
    <section className="graph-panel" aria-label="人物关系图">
      <div className="graph-toolbar">
        <div className="graph-view-switch" role="tablist" aria-label="关系视图切换">
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === "graph"}
            className={`btn btn-sm v5-touch-btn${viewMode === "graph" ? " btn-primary" : " btn-outline"}`}
            onClick={() => setViewMode("graph")}
          >
            关系图
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={viewMode === "list"}
            className={`btn btn-sm v5-touch-btn${viewMode === "list" ? " btn-primary" : " btn-outline"}`}
            onClick={() => setViewMode("list")}
          >
            关系列表 ({edges.length})
          </button>
        </div>

        <div className="graph-filters">
          {onToggleCoAppearance ? (
            <label className="v5-checkbox-pill">
              <input
                type="checkbox"
                checked={includeCoAppearance}
                onChange={(event) => onToggleCoAppearance(event.target.checked)}
              />
              <span>显示同章共现</span>
            </label>
          ) : null}

          {viewMode === "list" ? (
            <input
              type="search"
              className="input graph-search"
              value={searchText}
              onChange={(event) => setSearchText(event.target.value)}
              onKeyDown={handleSearchKeyDown}
              placeholder="搜索角色、关系或引文…"
              aria-label="搜索关系列表"
            />
          ) : null}

          {(graph?.hiddenNodeCount ?? 0) > 0 && onChangeMaxNodes && maxNodes < 200 ? (
            <button
              type="button"
              className="btn btn-sm btn-outline v5-touch-btn"
              onClick={() => onChangeMaxNodes(Math.min(200, maxNodes + 50))}
            >
              展开更多角色（还有 {graph?.hiddenNodeCount ?? 0} 位）
            </button>
          ) : null}
        </div>
      </div>

      <div className="graph-legend" aria-label="图例">
        <span className="v5-legend-item">
          <span className="v5-legend-dot is-local" aria-hidden="true" />
          本书角色
        </span>
        <span className="v5-legend-item">
          <span className="v5-legend-dot is-series" aria-hidden="true" />
          系列共享
        </span>
        <span className="v5-legend-item">
          <span className="v5-legend-dot is-memory" aria-hidden="true" />
          未建卡主体
        </span>
        <span className="v5-legend-item">
          <span className="v5-legend-line is-solid" aria-hidden="true" />
          记忆关系
        </span>
        <span className="v5-legend-item">
          <span className="v5-legend-line is-dashed" aria-hidden="true" />
          同章共现
        </span>
      </div>

      {loading && !hasData ? (
        <div className="graph-empty" role="status">
          正在计算人物关系图…
        </div>
      ) : !hasData ? (
        <div className="graph-empty">
          当前范围暂无人物节点。完成章节记忆记录或建立角色资料卡后，这里会自动生成人物关系网。
        </div>
      ) : viewMode === "graph" ? (
        <CharacterFlowCanvas
          nodes={nodes}
          edges={edges}
          selectedNodeId={selection?.kind === "node" ? selection.id : null}
          selectedEdgeId={selection?.kind === "edge" ? selection.id : null}
          loading={loading}
          onSelectNode={(id) => setSelection({ kind: "node", id })}
          onSelectEdge={(id) => setSelection({ kind: "edge", id })}
          onClearSelection={() => setSelection(null)}
        />
      ) : (
        <div className="graph-list-wrap">
          {loading ? (
            <div className="v5-canvas-loading-pill" role="status" aria-live="polite">
              正在更新关系列表…
            </div>
          ) : null}
          {filteredListEdges.length === 0 ? (
            <div className="graph-empty">没有匹配的关系记录。</div>
          ) : (
            <ul className="graph-relation-list">
              {filteredListEdges.map((edge) => {
                const src = nodeById.get(edge.source);
                const dst = nodeById.get(edge.target);
                const active = selection?.kind === "edge" && selection.id === edge.id;
                return (
                  <li key={edge.id}>
                    <button
                      type="button"
                      className={`graph-relation-card${active ? " is-selected" : ""}`}
                      onClick={() => setSelection({ kind: "edge", id: edge.id })}
                    >
                      <div className="graph-relation-head">
                        <strong>
                          {src?.name ?? edge.source} ↔ {dst?.name ?? edge.target}
                        </strong>
                        <span className={`v5-badge is-${edge.kind}`}>
                          {edge.kind === "memory" ? "记忆关系" : `共现 ${safeNonNeg(edge.weight)} 次`}
                        </span>
                      </div>
                      <p className="graph-relation-body">
                        {edge.label || edge.content}
                        {edge.fromChapterNumber ? ` · 第 ${edge.fromChapterNumber} 章` : ""}
                      </p>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {chapters.length > 0 && onChangeAsOf ? (
        <div className="v5-asof-bar" aria-label="按章节回放人物关系">
          <div className="v5-asof-header">
            <span className="v5-asof-title">时间回放（asOf）</span>
            <strong className="v5-asof-caption">
              {currentAsOfChapter
                ? `截至第 ${currentAsOfChapter.number} 章 · ${currentAsOfChapter.title}`
                : `全部 ${chapters.length} 章（最新状态）`}
            </strong>
          </div>
          <div className="v5-asof-controls">
            <button
              type="button"
              className="btn btn-sm btn-outline v5-touch-btn"
              disabled={sliderValue <= 1}
              onClick={() => handleSliderChange(Math.max(1, sliderValue - 1))}
            >
              上一章
            </button>
            <input
              type="range"
              className="v5-asof-slider"
              min={1}
              max={chapters.length}
              value={clamp(sliderValue, 1, chapters.length)}
              onChange={(event) => handleSliderChange(Number(event.target.value))}
              aria-label="选择回放截止章节"
            />
            <button
              type="button"
              className="btn btn-sm btn-outline v5-touch-btn"
              disabled={!asOfChapterId}
              onClick={() => handleSliderChange(Math.min(chapters.length, sliderValue + 1))}
            >
              下一章
            </button>
            <button
              type="button"
              className="btn btn-sm btn-quiet v5-touch-btn"
              disabled={!asOfChapterId}
              onClick={() => onChangeAsOf(null)}
            >
              最新
            </button>
          </div>
        </div>
      ) : null}

      {selectedNode ? (
        <aside className="graph-detail" aria-label="角色详情">
          <div className="graph-detail-head">
            <div className="graph-detail-title">
              <h3>{selectedNode.name}</h3>
              <span className="v5-badge">{originLabel(selectedNode)}</span>
              {selectedNode.deceased ? <span className="v5-badge is-danger">已故</span> : null}
            </div>
            <button
              type="button"
              className="btn btn-sm btn-quiet v5-touch-btn"
              onClick={() => setSelection(null)}
            >
              收起
            </button>
          </div>
          <p className="graph-detail-meta">
            分类：{selectedNode.category} · 出场 {safeNonNeg(selectedNode.appearances)} 次 · 关联{" "}
            {safeNonNeg(selectedNode.degree)} 条
          </p>
          {selectedNode.statusSummary ? (
            <p className="graph-detail-summary">{selectedNode.statusSummary}</p>
          ) : null}
          <div className="graph-detail-actions">
            {selectedNode.cardId && onOpenLoreCard && (selectedNode.origin === "local" || selectedNode.origin === "series") ? (
              <button
                type="button"
                className="btn btn-sm btn-outline v5-touch-btn"
                onClick={() =>
                  onOpenLoreCard(
                    selectedNode.cardId!,
                    selectedNode.origin === "series" ? "series" : "local",
                    selectedNode.seriesId,
                  )
                }
              >
                {selectedNode.origin === "series" ? "查看系列共享卡" : "打开资料卡"}
              </button>
            ) : null}
            {selectedNode.unregistered && onCreateLoreCard ? (
              <button
                type="button"
                className="btn btn-sm btn-primary v5-touch-btn"
                onClick={() => onCreateLoreCard(selectedNode.name)}
              >
                一键建资料卡
              </button>
            ) : null}
          </div>
          {relatedEdges.length > 0 ? (
            <div className="graph-related-edges">
              <div className="graph-detail-sub">关联关系（{relatedEdges.length}）</div>
              <ul>
                {relatedEdges.slice(0, 8).map((edge) => {
                  const otherId = edge.source === selectedNode.id ? edge.target : edge.source;
                  const other = nodeById.get(otherId);
                  return (
                    <li key={edge.id}>
                      <button
                        type="button"
                        className="graph-inline-link"
                        onClick={() => setSelection({ kind: "edge", id: edge.id })}
                      >
                        与 {other?.name ?? otherId}：{edge.label || edge.content}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ) : null}
        </aside>
      ) : null}

      {selectedEdge ? (
        <aside className="graph-detail" aria-label="关系详情">
          <div className="graph-detail-head">
            <div className="graph-detail-title">
              <h3>
                {nodeById.get(selectedEdge.source)?.name ?? selectedEdge.source} ↔{" "}
                {nodeById.get(selectedEdge.target)?.name ?? selectedEdge.target}
              </h3>
              <span className={`v5-badge is-${selectedEdge.kind}`}>
                {selectedEdge.kind === "memory" ? "记忆关系" : `同章共现 ${safeNonNeg(selectedEdge.weight)} 次`}
              </span>
            </div>
            <button
              type="button"
              className="btn btn-sm btn-quiet v5-touch-btn"
              onClick={() => setSelection(null)}
            >
              收起
            </button>
          </div>
          <p className="graph-detail-summary">{selectedEdge.content || selectedEdge.label}</p>
          {selectedEdge.fromChapterNumber ? (
            <p className="graph-detail-meta">来源章节：第 {selectedEdge.fromChapterNumber} 章</p>
          ) : null}
          {selectedEdge.quote ? (
            <blockquote className="graph-quote">「{selectedEdge.quote}」</blockquote>
          ) : null}
          {selectedEdge.fromChapterId && onOpenChapter ? (
            <div className="graph-detail-actions">
              <button
                type="button"
                className="btn btn-sm btn-primary v5-touch-btn"
                onClick={() => onOpenChapter(selectedEdge.fromChapterId!)}
              >
                打开第 {selectedEdge.fromChapterNumber ?? ""} 章原文
              </button>
            </div>
          ) : null}
        </aside>
      ) : null}
    </section>
  );
}
