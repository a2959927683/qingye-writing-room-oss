import { useMemo, useState, type KeyboardEvent, type ReactNode } from "react";
import type { DeconstructBookMap } from "../../../shared/types";
import { ArrowRightIcon } from "../../components/icons";

export type CharacterGraphData = DeconstructBookMap["characters"];
export type CharacterNode = CharacterGraphData["nodes"][number];
export type CharacterEdge = CharacterGraphData["edges"][number];

export interface CharacterRelationMapProps {
  characters: CharacterGraphData;
  selectedCharacter?: string | null;
  onSelectCharacter?: (characterName: string | null) => void;
  title?: string;
}

const VIEW_W = 640;
const VIEW_H = 300;
const CENTER_X = VIEW_W / 2;
const CENTER_Y = VIEW_H / 2;
const MAX_DISPLAY_NODES = 20;
const OUTER_RY = 98;

interface PositionedNode {
  node: CharacterNode;
  x: number;
  y: number;
  r: number;
}

function safeAppearances(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function truncateLabel(name: string, maxLen = 6): string {
  const safe = typeof name === "string" ? name : "";
  return safe.length > maxLen ? `${safe.slice(0, maxLen - 1)}…` : safe;
}

function layoutCharacterNodes(nodes: CharacterNode[]): PositionedNode[] {
  if (nodes.length === 0) return [];
  const sorted = [...nodes]
    .sort(
      (a, b) =>
        safeAppearances(b.appearances) - safeAppearances(a.appearances) ||
        a.name.localeCompare(b.name, "zh-CN"),
    )
    .slice(0, MAX_DISPLAY_NODES);
  const maxAppearances = Math.max(1, safeAppearances(sorted[0]?.appearances));

  const calcRadius = (appearances: number) => {
    const ratio = Math.max(0, Math.min(1, safeAppearances(appearances) / maxAppearances));
    return Math.round(14 + ratio * 12);
  };

  if (sorted.length === 1) {
    return [{ node: sorted[0], x: CENTER_X, y: CENTER_Y, r: calcRadius(sorted[0].appearances) }];
  }

  const positioned: PositionedNode[] = [];
  if (sorted.length <= 7) {

    positioned.push({
      node: sorted[0],
      x: CENTER_X,
      y: CENTER_Y,
      r: calcRadius(sorted[0].appearances),
    });
    const rest = sorted.slice(1);
    const rx = 210;
    const ry = OUTER_RY;
    rest.forEach((node, idx) => {
      const angle = -Math.PI / 2 + (idx / rest.length) * Math.PI * 2;
      positioned.push({
        node,
        x: CENTER_X + Math.cos(angle) * rx,
        y: CENTER_Y + Math.sin(angle) * ry,
        r: calcRadius(node.appearances),
      });
    });
    return positioned;
  }

  const innerCount = Math.min(4, Math.ceil(sorted.length * 0.3));
  const inner = sorted.slice(0, innerCount);
  const outer = sorted.slice(innerCount);

  inner.forEach((node, idx) => {
    const angle = -Math.PI / 2 + (idx / inner.length) * Math.PI * 2;
    positioned.push({
      node,
      x: CENTER_X + Math.cos(angle) * 98,
      y: CENTER_Y + Math.sin(angle) * 52,
      r: calcRadius(node.appearances),
    });
  });

  outer.forEach((node, idx) => {
    const angle = -Math.PI / 2 + (idx / outer.length) * Math.PI * 2 + Math.PI / outer.length;
    positioned.push({
      node,
      x: CENTER_X + Math.cos(angle) * 246,
      y: CENTER_Y + Math.sin(angle) * OUTER_RY,
      r: calcRadius(node.appearances),
    });
  });

  return positioned;
}

export function CharacterRelationMap({
  characters,
  selectedCharacter,
  onSelectCharacter,
  title = "人物关系图谱",
}: CharacterRelationMapProps): ReactNode {
  const [internalSelected, setInternalSelected] = useState<string | null>(null);
  const activeName = selectedCharacter !== undefined ? selectedCharacter : internalSelected;

  const safeNodes = useMemo(() => {
    const raw = Array.isArray(characters?.nodes) ? characters.nodes : [];
    return raw
      .filter((n): n is CharacterNode => Boolean(n && typeof n.name === "string" && n.name.trim()))
      .map((n) => ({
        ...n,
        name: n.name.trim(),
        role: typeof n.role === "string" ? n.role : "",
        appearances: safeAppearances(n.appearances),
      }));
  }, [characters]);

  const safeEdges = useMemo(() => {
    const raw = Array.isArray(characters?.edges) ? characters.edges : [];
    return raw.filter(
      (e): e is CharacterEdge =>
        Boolean(e && typeof e.from === "string" && typeof e.to === "string"),
    );
  }, [characters]);

  const positionedNodes = useMemo(() => layoutCharacterNodes(safeNodes), [safeNodes]);
  const nodeMap = useMemo(() => {
    const map = new Map<string, PositionedNode>();
    for (const item of positionedNodes) map.set(item.node.name, item);
    return map;
  }, [positionedNodes]);

  const resolvedEdges = useMemo(() => {
    return safeEdges
      .map((edge, index) => {
        const from = nodeMap.get(edge.from);
        const to = nodeMap.get(edge.to);
        if (!from || !to) return null;
        return { edge, index, from, to };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);
  }, [safeEdges, nodeMap]);

  const effectiveSelected = activeName ?? positionedNodes[0]?.node.name ?? null;

  const relatedEdges = useMemo(() => {
    if (!effectiveSelected) return [];
    return safeEdges.filter(
      (edge) => edge.from === effectiveSelected || edge.to === effectiveSelected,
    );
  }, [safeEdges, effectiveSelected]);

  const connectedNames = useMemo(() => {
    const set = new Set<string>();
    if (effectiveSelected) set.add(effectiveSelected);
    for (const edge of relatedEdges) {
      set.add(edge.from);
      set.add(edge.to);
    }
    return set;
  }, [effectiveSelected, relatedEdges]);

  const selectedNode = effectiveSelected ? nodeMap.get(effectiveSelected)?.node ?? null : null;

  const selectName = (name: string | null) => {
    if (selectedCharacter === undefined) setInternalSelected(name);
    onSelectCharacter?.(name);
  };

  const handleNodeKeyDown = (event: KeyboardEvent<SVGGElement>, name: string) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      selectName(name);
    }
  };

  if (safeNodes.length === 0) {
    return (
      <section className="deconstruct-chart-card" aria-label={title}>
        <div className="deconstruct-chart-head">
          <h3 className="deconstruct-chart-title">{title}</h3>
        </div>
        <p className="deconstruct-empty-desc">暂无人物关系数据，完成拆书分析后将自动绘制人物图谱。</p>
      </section>
    );
  }

  return (
    <section className="deconstruct-chart-card" aria-label={title}>
      <div className="deconstruct-chart-head">
        <h3 className="deconstruct-chart-title">{title}</h3>
        <div className="deconstruct-chart-legend">
          <span>
            <span className="deconstruct-legend-dot is-curve" />
            人物（圆径代表出场频次）
          </span>
          <span>
            <span className="deconstruct-legend-dot is-peak" />
            当前选中及关联关系
          </span>
          {safeNodes.length > MAX_DISPLAY_NODES && (
            <span>
              展示出场 Top {MAX_DISPLAY_NODES} / 共 {safeNodes.length} 位
            </span>
          )}
        </div>
      </div>

      <div className="deconstruct-chart-wrap">
        <svg
          className="deconstruct-chart-svg"
          viewBox={`0 0 ${VIEW_W} ${VIEW_H}`}
          role="img"
          aria-label={`${title}，共 ${safeNodes.length} 位人物、${resolvedEdges.length} 条关系`}
        >
          {resolvedEdges.map(({ edge, index, from, to }) => {
            const highlighted =
              effectiveSelected !== null &&
              (edge.from === effectiveSelected || edge.to === effectiveSelected);
            const midX = (from.x + to.x) / 2;
            const midY = (from.y + to.y) / 2;
            return (
              <g key={`${edge.from}-${edge.to}-${index}`}>
                <line
                  className={`deconstruct-graph-edge${highlighted ? " is-highlighted" : ""}`}
                  x1={from.x}
                  y1={from.y}
                  x2={to.x}
                  y2={to.y}
                />
                {highlighted && edge.relation && (
                  <text
                    className="deconstruct-chart-axis-label"
                    x={midX}
                    y={midY - 4}
                    textAnchor="middle"
                  >
                    {truncateLabel(edge.relation, 8)}
                  </text>
                )}
              </g>
            );
          })}

          {positionedNodes.map(({ node, x, y, r }) => {
            const isSelected = node.name === effectiveSelected;
            const isConnected = connectedNames.has(node.name);
            return (
              <g
                key={node.name}
                role="button"
                tabIndex={0}
                aria-label={`${node.name}（${node.role || "人物"}），出场 ${node.appearances} 章`}
                onClick={() => selectName(node.name)}
                onKeyDown={(event) => handleNodeKeyDown(event, node.name)}
              >
                <circle
                  className={`deconstruct-graph-node-halo${isSelected ? " is-selected" : ""}`}
                  cx={x}
                  cy={y}
                  r={r + 6}
                />
                <circle
                  className={`deconstruct-graph-node${isSelected ? " is-selected" : ""}`}
                  cx={x}
                  cy={y}
                  r={r}
                  opacity={effectiveSelected && !isConnected ? 0.45 : 1}
                />
                <circle
                  className="deconstruct-graph-node-inner"
                  cx={x}
                  cy={y}
                  r={Math.max(5, r - 3.5)}
                  opacity={effectiveSelected && !isConnected ? 0.45 : 1}
                />
                <text
                  className="deconstruct-graph-monogram"
                  x={x}
                  y={y + 5}
                  textAnchor="middle"
                  opacity={effectiveSelected && !isConnected ? 0.45 : 1}
                >
                  {Array.from(node.name.trim())[0] ?? "角"}
                </text>
                {(() => {
                  const lbl = truncateLabel(node.name);
                  const pw = Math.max(34, lbl.length * 11 + 14);
                  return (
                    <g opacity={effectiveSelected && !isConnected ? 0.55 : 1}>
                      <rect
                        className={`deconstruct-graph-pill${isSelected ? " is-selected" : ""}`}
                        x={x - pw / 2}
                        y={y + r + 4}
                        width={pw}
                        height={18}
                        rx={9}
                      />
                      <text className="deconstruct-graph-label" x={x} y={y + r + 16.5}>
                        {lbl}
                      </text>
                    </g>
                  );
                })()}
                <circle
                  className="deconstruct-chart-hit-target"
                  cx={x}
                  cy={y}
                  r={Math.max(22, r + 6)}
                />
              </g>
            );
          })}
        </svg>
      </div>

      {selectedNode && (
        <div className="deconstruct-chart-tooltip" role="status" aria-live="polite">
          <div className="deconstruct-chart-head">
            <strong>{selectedNode.name}</strong>
            <div className="deconstruct-card-tags">
              {selectedNode.role && <span className="deconstruct-badge">{selectedNode.role}</span>}
              <span className="deconstruct-badge is-neutral">出场 {selectedNode.appearances} 章</span>
            </div>
          </div>

          {relatedEdges.length > 0 ? (
            <div className="deconstruct-twists-list">
              {relatedEdges.map((edge, idx) => {
                const counterpart = edge.from === selectedNode.name ? edge.to : edge.from;
                return (
                  <div key={`${edge.from}-${edge.to}-${idx}`}>
                    <strong>与 {counterpart}</strong>：{edge.relation || "关联"}
                    {edge.evolution ? `（演变：${edge.evolution}）` : ""}
                  </div>
                );
              })}
            </div>
          ) : (
            <span className="deconstruct-subtitle">暂无与其他人物的显式关系连线。</span>
          )}

          {onSelectCharacter && (
            <div>
              <button
                type="button"
                className="btn btn-quiet btn-sm deconstruct-action-btn"
                onClick={() => onSelectCharacter(selectedNode.name)}
              >
                筛选「{selectedNode.name}」出场章节卡
                <ArrowRightIcon size="sm" />
              </button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
