import { useEffect, useMemo, type ReactNode } from "react";
import {
  Background,
  BackgroundVariant,
  Controls,
  Handle,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
  useEdgesState,
  useNodesState,
  useReactFlow,
  type Edge,
  type Node,
  type NodeProps,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import type { GraphEdge, GraphNode } from "../../../shared/types";
import "./character-flow.css";

interface CharacterCardData extends Record<string, unknown> {
  graphNode: GraphNode;
  originText: string;
  isSelected: boolean;
  isNeighbor: boolean;
  isDimmed: boolean;
}

type CharacterFlowNode = Node<CharacterCardData, "characterCard">;

export interface CharacterFlowCanvasProps {
  nodes: GraphNode[];
  edges: GraphEdge[];
  selectedNodeId: string | null;
  selectedEdgeId: string | null;
  loading: boolean;
  onSelectNode: (nodeId: string) => void;
  onSelectEdge: (edgeId: string) => void;
  onClearSelection: () => void;
}

function safeNonNeg(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function originLabel(node: GraphNode): string {
  if (node.origin === "series") return "系列共享";
  if (node.unregistered || node.origin === "memory") return "未建卡";
  return "本书";
}

function truncate(text: string, max: number): string {
  const chars = Array.from(text.trim());
  return chars.length > max ? `${chars.slice(0, max - 1)}…` : text.trim();
}

function CharacterCardNode({ data }: NodeProps<CharacterFlowNode>): ReactNode {
  const { graphNode, originText, isSelected, isNeighbor, isDimmed } = data;
  const originClass =
    graphNode.origin === "series"
      ? "is-series"
      : graphNode.unregistered || graphNode.origin === "memory"
        ? "is-memory"
        : "is-local";

  const monogram = Array.from(graphNode.name.trim())[0] ?? "角";
  const degree = safeNonNeg(graphNode.degree);
  const appearances = safeNonNeg(graphNode.appearances);

  return (
    <div
      className={`v5-char-card ${originClass}${graphNode.deceased ? " is-deceased" : ""}${isSelected ? " is-selected" : ""}${isNeighbor ? " is-neighbor" : ""}${isDimmed ? " is-dimmed" : ""}`}
      role="button"
      tabIndex={0}
      aria-label={`${graphNode.name}（${originText}${graphNode.deceased ? "，已故" : ""}）`}
    >
      <Handle type="target" position={Position.Top} id="t-top" className="v5-flow-handle" />
      <Handle type="target" position={Position.Left} id="t-left" className="v5-flow-handle" />
      <Handle type="source" position={Position.Bottom} id="s-bottom" className="v5-flow-handle" />
      <Handle type="source" position={Position.Right} id="s-right" className="v5-flow-handle" />
      <Handle type="target" position={Position.Bottom} id="t-bottom" className="v5-flow-handle" />
      <Handle type="target" position={Position.Right} id="t-right" className="v5-flow-handle" />
      <Handle type="source" position={Position.Top} id="s-top" className="v5-flow-handle" />
      <Handle type="source" position={Position.Left} id="s-left" className="v5-flow-handle" />

      <div className="v5-char-card-head">
        <div className="v5-char-avatar" aria-hidden="true">
          <span>{monogram}</span>
          {graphNode.deceased ? <span className="v5-char-deceased-seal">故</span> : null}
        </div>
        <div className="v5-char-title-col">
          <div className="v5-char-name-row">
            <h3 className="v5-char-name" title={graphNode.name}>
              {graphNode.name}
            </h3>
            <span className="v5-char-tag">{originText}</span>
          </div>
          <div className="v5-char-stats">
            <span>关联 {degree}</span>
            {appearances > 0 ? <span>· 出场 {appearances} 章</span> : null}
          </div>
        </div>
      </div>

      {graphNode.statusSummary?.trim() ? (
        <p className="v5-char-summary" title={graphNode.statusSummary}>
          {graphNode.statusSummary}
        </p>
      ) : null}
    </div>
  );
}

const NODE_TYPES = {
  characterCard: CharacterCardNode,
};

function AutoFitOnTopology({ signature }: { signature: string }): null {
  const { fitView } = useReactFlow();
  useEffect(() => {
    const id = window.requestAnimationFrame(() => {
      void fitView({ padding: 0.22, maxZoom: 1.15, duration: 220 });
    });
    return () => window.cancelAnimationFrame(id);
  }, [fitView, signature]);
  return null;
}

function computeCardPositions(nodes: GraphNode[]): Map<string, { x: number; y: number }> {
  const pos = new Map<string, { x: number; y: number }>();
  if (nodes.length === 0) return pos;

  const sorted = [...nodes].sort(
    (a, b) =>
      safeNonNeg(b.degree) - safeNonNeg(a.degree) ||
      safeNonNeg(b.appearances) - safeNonNeg(a.appearances) ||
      a.name.localeCompare(b.name, "zh-CN"),
  );

  if (sorted.length === 1) {
    pos.set(sorted[0].id, { x: 0, y: 0 });
    return pos;
  }

  if (sorted.length === 2) {
    pos.set(sorted[0].id, { x: -175, y: 0 });
    pos.set(sorted[1].id, { x: 175, y: 0 });
    return pos;
  }

  pos.set(sorted[0].id, { x: 0, y: 0 });
  const rest = sorted.slice(1);

  let idx = 0;
  let ring = 1;
  while (idx < rest.length) {
    const capacity = Math.max(5, ring * 6);
    const count = Math.min(capacity, rest.length - idx);
    const rx = 285 * ring;
    const ry = 195 * ring;
    const phase = ring % 2 === 1 ? -Math.PI / 2 : -Math.PI / 2 + Math.PI / count;

    for (let i = 0; i < count; i++) {
      const angle = phase + (2 * Math.PI * i) / count;
      const node = rest[idx + i];
      pos.set(node.id, {
        x: Math.round(Math.cos(angle) * rx),
        y: Math.round(Math.sin(angle) * ry),
      });
    }
    idx += count;
    ring += 1;
  }
  return pos;
}

function chooseHandles(
  src: { x: number; y: number },
  dst: { x: number; y: number },
): { sourceHandle: string; targetHandle: string } {
  const dx = dst.x - src.x;
  const dy = dst.y - src.y;
  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0
      ? { sourceHandle: "s-right", targetHandle: "t-left" }
      : { sourceHandle: "s-left", targetHandle: "t-right" };
  }
  return dy >= 0
    ? { sourceHandle: "s-bottom", targetHandle: "t-top" }
    : { sourceHandle: "s-top", targetHandle: "t-bottom" };
}

export function CharacterFlowCanvas({
  nodes,
  edges,
  selectedNodeId,
  selectedEdgeId,
  loading,
  onSelectNode,
  onSelectEdge,
  onClearSelection,
}: CharacterFlowCanvasProps): ReactNode {
  const hasSelection = selectedNodeId !== null || selectedEdgeId !== null;

  const neighborIds = useMemo(() => {
    const set = new Set<string>();
    if (selectedNodeId) {
      set.add(selectedNodeId);
      for (const e of edges) {
        if (e.source === selectedNodeId) set.add(e.target);
        else if (e.target === selectedNodeId) set.add(e.source);
      }
    } else if (selectedEdgeId) {
      const hit = edges.find((e) => e.id === selectedEdgeId);
      if (hit) {
        set.add(hit.source);
        set.add(hit.target);
      }
    }
    return set;
  }, [edges, selectedEdgeId, selectedNodeId]);

  const basePositions = useMemo(() => computeCardPositions(nodes), [nodes]);

  const computedNodes = useMemo<CharacterFlowNode[]>(
    () =>
      nodes.map((node) => {
        const pt = basePositions.get(node.id) ?? { x: 0, y: 0 };
        const isSelected = selectedNodeId === node.id;
        const isNeighbor = hasSelection && !isSelected && neighborIds.has(node.id);
        const isDimmed = hasSelection && !isSelected && !isNeighbor;
        return {
          id: node.id,
          type: "characterCard",
          position: pt,
          data: {
            graphNode: node,
            originText: originLabel(node),
            isSelected,
            isNeighbor,
            isDimmed,
          },
        };
      }),
    [basePositions, hasSelection, neighborIds, nodes, selectedNodeId],
  );

  const [flowNodes, setFlowNodes, onNodesChange] = useNodesState<CharacterFlowNode>(computedNodes);

  const nodeSignature = useMemo(() => nodes.map((n) => n.id).join("|"), [nodes]);
  useEffect(() => {
    setFlowNodes((prev) => {
      const prevById = new Map(prev.map((n) => [n.id, n]));
      const sameTopology = prev.length === computedNodes.length && computedNodes.every((n) => prevById.has(n.id));
      return computedNodes.map((n) => {
        const existing = prevById.get(n.id);
        return sameTopology && existing
          ? { ...existing, type: n.type, data: n.data }
          : n;
      });
    });
  }, [computedNodes, nodeSignature, setFlowNodes]);

  const computedEdges = useMemo<Edge[]>(() => {
    const posMap = new Map(flowNodes.map((n) => [n.id, n.position]));
    const hideUnselectedLabels = nodes.length > 35;

    return edges
      .filter((e) => posMap.has(e.source) && posMap.has(e.target))
      .map((edge) => {
        const srcPos = posMap.get(edge.source) ?? { x: 0, y: 0 };
        const dstPos = posMap.get(edge.target) ?? { x: 0, y: 0 };
        const { sourceHandle, targetHandle } = chooseHandles(srcPos, dstPos);

        const isSelected = selectedEdgeId === edge.id;
        const isConnected =
          selectedNodeId !== null && (edge.source === selectedNodeId || edge.target === selectedNodeId);
        const dimmed = hasSelection && !isSelected && !isConnected;
        const isMemory = edge.kind === "memory";

        const showLabel = isMemory && Boolean(edge.label) && (!hideUnselectedLabels || isSelected || isConnected);
        const strokeColor = isSelected
          ? "var(--series-5)"
          : isMemory
            ? "var(--series-1)"
            : "var(--graph-edge)";

        return {
          id: edge.id,
          source: edge.source,
          target: edge.target,
          sourceHandle,
          targetHandle,
          type: "default",
          ariaLabel: edge.label || "同章共现",
          animated: isSelected || (isConnected && isMemory),
          label: showLabel ? truncate(edge.label, 8) : undefined,
          markerEnd: isMemory
            ? {
                type: MarkerType.ArrowClosed,
                width: 14,
                height: 14,
                color: strokeColor,
              }
            : undefined,
          style: {
            stroke: strokeColor,
            strokeWidth: isSelected ? 2.8 : isConnected ? 2.4 : isMemory ? 1.8 : 1.3,
            strokeDasharray: isMemory ? undefined : "5 4",
            opacity: dimmed ? 0.18 : 0.92,
          },
          labelStyle: {
            fill: "var(--text)",
            fontWeight: isSelected || isConnected ? 600 : 500,
            fontSize: 11,
          },
          labelBgStyle: {
            fill: isSelected ? "var(--accent-tint)" : "var(--panel-strong)",
            stroke: isSelected ? "var(--series-5)" : "var(--line)",
            strokeWidth: 1,
            fillOpacity: 0.96,
          },
          labelBgPadding: [7, 4] as [number, number],
          labelBgBorderRadius: 10,
        };
      });
  }, [edges, flowNodes, hasSelection, nodes.length, selectedEdgeId, selectedNodeId]);

  const [flowEdges, setFlowEdges, onEdgesChange] = useEdgesState(computedEdges);
  useEffect(() => {
    setFlowEdges(computedEdges);
  }, [computedEdges, setFlowEdges]);

  return (
    <div className="v5-flow-shell">
      {loading ? (
        <div className="v5-canvas-loading-pill" role="status" aria-live="polite">
          正在更新关系图…
        </div>
      ) : null}
      <div className="v5-flow-hint-pill">拖拽卡片自由排布 · 滚轮缩放 · 点击角色聚焦关系</div>
      <ReactFlow
        nodes={flowNodes}
        edges={flowEdges}
        nodeTypes={NODE_TYPES}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onNodeClick={(_event, node) => onSelectNode(node.id)}
        onEdgeClick={(_event, edge) => onSelectEdge(edge.id)}
        onPaneClick={onClearSelection}
        fitView
        fitViewOptions={{ padding: 0.22, maxZoom: 1.15 }}
        minZoom={0.35}
        maxZoom={2.2}
        nodesConnectable={false}
        elementsSelectable
        proOptions={{ hideAttribution: true }}
      >
        <Background variant={BackgroundVariant.Dots} gap={22} size={1.2} color="var(--line-strong)" />
        <AutoFitOnTopology signature={nodeSignature} />
        <Controls showInteractive={false} position="bottom-left" />
        <MiniMap
          style={{ width: 224, height: 168 }}
          ariaLabel={`人物关系缩略图，共 ${nodes.length} 人：${nodes.slice(0, 4).map((node) => node.name).join("、")}${nodes.length > 4 ? "等" : ""}`}
          pannable
          zoomable
          position="bottom-right"
          nodeColor={(n) => {
            const d = n.data as CharacterCardData | undefined;
            if (d?.isSelected) return "var(--focus)";
            if (d?.graphNode.origin === "series") return "var(--series-2)";
            if (d?.graphNode.deceased) return "var(--danger)";
            return "var(--series-1)";
          }}
          maskColor="var(--panel-muted)"
        />
      </ReactFlow>
    </div>
  );
}
