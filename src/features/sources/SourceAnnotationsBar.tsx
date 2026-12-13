import { useState, type ReactNode } from "react";
import type { DraftSpeculationItem, SourceAnnotationItem } from "../../../shared/types";
import { CheckIcon, FileTextIcon, WarningIcon } from "../../components/icons";
import "./sources.css";

export interface SourceAnnotationsBarProps {
  annotations: SourceAnnotationItem[];
  speculations?: DraftSpeculationItem[];
  readOnly?: boolean;
  onOpenManager?: () => void;
  onConfirmAnnotation?: (id: string) => Promise<void> | void;
}

export function SourceAnnotationsBar({
  annotations,
  speculations = [],
  readOnly = false,
  onOpenManager,
  onConfirmAnnotation,
}: SourceAnnotationsBarProps): ReactNode {
  const [confirmingId, setConfirmingId] = useState<string | null>(null);

  if (annotations.length === 0 && speculations.length === 0) {
    return null;
  }

  const citationCount = annotations.filter((item) => item.kind === "citation").length;
  const formalSpeculationCount = annotations.filter((item) => item.kind === "speculation").length;
  const hasSpeculation = formalSpeculationCount > 0 || speculations.length > 0;

  async function handleConfirm(id: string): Promise<void> {
    if (!onConfirmAnnotation || confirmingId) return;
    setConfirmingId(id);
    try {
      await onConfirmAnnotation(id);
    } finally {
      setConfirmingId(null);
    }
  }

  return (
    <section
      className={`source-bar${hasSpeculation ? " has-speculation" : ""}`}
      aria-label="正文信源出处与待核实推测"
    >
      <div className="source-bar-head">
        <span className="source-bar-title">
          <FileTextIcon size="sm" />
          信源出处与核实
        </span>
        {citationCount > 0 ? (
          <span className="chip chip-accent">信源出处 {citationCount}</span>
        ) : null}
        {formalSpeculationCount > 0 ? (
          <span className="chip chip-warning">
            <WarningIcon size="xs" />
            AI 推测 / 待核实 {formalSpeculationCount}
          </span>
        ) : null}
        {speculations.length > 0 ? (
          <span className="chip chip-warning">
            <WarningIcon size="xs" />
            AI 推测 / 待核实（草稿待审批，尚未写入台账）· {speculations.length}
          </span>
        ) : null}
        <span className="spacer" />
        {onOpenManager ? (
          <button
            type="button"
            className="btn btn-sm btn-outline"
            onClick={onOpenManager}
          >
            管理台账
          </button>
        ) : null}
      </div>

      <div className="source-bar-items">
        {speculations.map((item, index) => (
          <div
            key={`draft-spec-${index}-${item.quote.slice(0, 16)}`}
            className="source-bar-item is-speculation"
          >
            <div className="source-bar-item-main">
              <div className="source-bar-badges">
                <span className="chip chip-warning">
                  <WarningIcon size="xs" />
                  AI 推测 / 待核实（草稿待审批，尚未写入台账）
                </span>
              </div>
              {item.quote ? <p className="source-bar-quote">“{item.quote}”</p> : null}
              {item.note ? <p className="source-bar-note">{item.note}</p> : null}
            </div>
          </div>
        ))}

        {annotations.map((item) => {
          const isSpeculation = item.kind === "speculation";
          return (
            <div
              key={item.id}
              className={`source-bar-item${isSpeculation ? " is-speculation" : ""}`}
            >
              <div className="source-bar-item-main">
                <div className="source-bar-badges">
                  {isSpeculation ? (
                    <span className="chip chip-warning">
                      <WarningIcon size="xs" />
                      AI 推测 / 待核实
                    </span>
                  ) : (
                    <span className="chip chip-accent">信源出处</span>
                  )}
                  {item.sourceTitle ? (
                    <span className="chip chip-muted">{item.sourceTitle}</span>
                  ) : null}
                  {item.confirmed ? <span className="chip chip-success">已核实</span> : null}
                  {item.anchorMissing ? (
                    <span className="chip chip-warning">原文已改动</span>
                  ) : null}
                </div>
                {item.quote ? <p className="source-bar-quote">“{item.quote}”</p> : null}
                {item.note ? <p className="source-bar-note">{item.note}</p> : null}
              </div>

              {!readOnly && !item.confirmed && onConfirmAnnotation ? (
                <button
                  type="button"
                  className="btn btn-sm btn-outline"
                  onClick={() => void handleConfirm(item.id)}
                  disabled={confirmingId !== null}
                >
                  <CheckIcon size="sm" />
                  {confirmingId === item.id ? "核实中…" : "核实确认"}
                </button>
              ) : null}
            </div>
          );
        })}
      </div>
    </section>
  );
}
