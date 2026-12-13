import { useState, type ReactNode } from "react";
import type { BranchWriteSessionView } from "../../../shared/types";
import { errorMessage } from "../../lib/api";
import {
  adoptPartialBranchApi,
  continueBranchWriteApi,
  stopBranchWriteApi,
} from "./branch-write-api";
import "./branch-write.css";

interface BranchToggleProps {
  enabled: boolean;
  disabled?: boolean;
  onToggle: (next: boolean) => void;
}

export function BranchModeToggle({ enabled, disabled, onToggle }: BranchToggleProps): ReactNode {
  return (
    <button
      type="button"
      className={`btn btn-sm toolbar-tool branch-toggle${enabled ? " is-on" : ""}`}
      aria-pressed={enabled}
      disabled={disabled}
      onClick={() => onToggle(!enabled)}
      title="开启后写到关键节点时停下给出 2–3 个走向选择，默认关闭保留整章连写"
    >
      <span className="branch-switch-dot" aria-hidden="true" />
      <span>边写边选</span>
    </button>
  );
}

interface BranchWritingPanelProps {
  bookId: string;
  lineId?: string;
  session: BranchWriteSessionView | null;
  liveText?: string;
  onSessionUpdated: (session: BranchWriteSessionView | null) => void;
  onProposalCreated: () => void;
  onRestartStage1: () => void;
}

export function BranchWritingPanel({
  bookId,
  lineId,
  session,
  liveText,
  onSessionUpdated,
  onProposalCreated,
  onRestartStage1,
}: BranchWritingPanelProps): ReactNode {
  const [customDirection, setCustomDirection] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!session || session.status === "completed") return null;

  const displayedText = (liveText || session.partialText).replace(/<branch_choices[\s\S]*$/i, "");
  const isStreaming = session.status === "writing_stage1" || session.status === "writing_stage2";
  const canChoose = session.status === "choosing" || ((session.status === "stopped" || session.status === "failed") && session.choices.length > 0 && !session.selectedChoice);

  async function handleStop() {
    if (!session) return;
    setBusy(true);
    setError(null);
    try {
      const res = await stopBranchWriteApi(bookId, session.id, lineId);
      onSessionUpdated(res.session);
    } catch (err) {
      setError(errorMessage(err, "停止失败"));
    } finally {
      setBusy(false);
    }
  }

  async function handleContinue(payload: { choiceId?: string; customDirection?: string; skip?: boolean }) {
    if (!session) return;
    setBusy(true);
    setError(null);
    try {
      const res = await continueBranchWriteApi(bookId, session.id, payload, lineId);
      onSessionUpdated(res.session);
    } catch (err) {
      setError(errorMessage(err, "发起续写失败"));
    } finally {
      setBusy(false);
    }
  }

  async function handleAdoptPartial() {
    if (!session) return;
    setBusy(true);
    setError(null);
    try {
      const res = await adoptPartialBranchApi(bookId, session.id, lineId);
      onSessionUpdated(res.session);
      onProposalCreated();
    } catch (err) {
      setError(errorMessage(err, "转为未完成草稿失败"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="branch-panel" aria-label="边写边选分段写作">
      <div className="branch-panel-head">
        <strong>
          {session.status === "writing_stage1"
            ? "边写边选 · 正在写前半段…"
            : session.status === "choosing"
              ? "边写边选 · 请选择后续剧情走向"
              : session.status === "writing_stage2"
                ? `边写边选 · 正在按「${session.selectedChoice || "选定方向"}」续写完本章…`
                : "边写边选 · 已保留当前片段"}
        </strong>
        {isStreaming ? (
          <button type="button" className="btn btn-sm btn-danger" disabled={busy} onClick={() => void handleStop()}>
            停止写作
          </button>
        ) : null}
      </div>

      {error || session.errorMessage ? (
        <p className="error-text" role="alert">{error || session.errorMessage}</p>
      ) : null}

      {displayedText ? (
        <div className="branch-partial-preview">
          {displayedText}
        </div>
      ) : null}

      {canChoose ? (
        <>
          <div className="branch-choices">
            {session.choices.map((choice) => (
              <button
                key={choice.id}
                type="button"
                className="branch-choice-card"
                disabled={busy}
                onClick={() => void handleContinue({ choiceId: choice.id })}
              >
                <span className="branch-choice-title">{choice.title}</span>
                <span className="branch-choice-summary">{choice.summary}</span>
              </button>
            ))}
          </div>
          <div className="branch-custom-row">
            <input
              className="input"
              value={customDirection}
              onChange={(e) => setCustomDirection(e.target.value)}
              placeholder="或输入你的自定义后续走向…"
              disabled={busy}
            />
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy || !customDirection.trim()}
              onClick={() => void handleContinue({ customDirection: customDirection.trim() })}
            >
              按自定义方向续写
            </button>
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => void handleContinue({ skip: true })}
            >
              跳过选择直接写完
            </button>
          </div>
        </>
      ) : null}

      {(session.status === "stopped" || session.status === "failed") ? (
        <div className="diag-choice-row">
          {session.selectedChoice || !session.choices.length ? (
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={() => void handleContinue({ customDirection: session.customDirection || undefined, skip: !session.customDirection })}
            >
              继续续写完本章
            </button>
          ) : null}
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={onRestartStage1}
          >
            从头重写前半段
          </button>
          {session.partialText.trim() ? (
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => void handleAdoptPartial()}
            >
              保留已写片段拟采纳
            </button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
