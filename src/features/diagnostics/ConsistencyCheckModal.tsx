import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { DiagnosticReportView } from "../../../shared/types";
import { Modal } from "../../components/Modal";
import { errorMessage } from "../../lib/api";
import {
  ProposalChecklistPanel,
  type ChecklistView,
} from "../proposals/ProposalChecklistPanel";
import {
  acceptChecklistApi,
  fetchDiagnosticReports,
  ignoreConsistencyIssueApi,
  proposeConsistencyFixApi,
  rejectChecklistApi,
  runConsistencyCheckApi,
} from "./diagnostics-api";
import "./diagnostics.css";

interface ConsistencyCheckModalProps {
  open: boolean;
  bookId: string;
  lineId?: string;
  onJumpChapter?: (chapterId: string) => void;
  onChanged?: () => void;
  onClose: () => void;
}

export function ConsistencyCheckModal({
  open,
  bookId,
  lineId,
  onJumpChapter,
  onChanged,
  onClose,
}: ConsistencyCheckModalProps): ReactNode {
  const [report, setReport] = useState<DiagnosticReportView | null>(null);
  const [loading, setLoading] = useState(false);
  const [running, setRunning] = useState(false);
  const [busyIssueId, setBusyIssueId] = useState<string | null>(null);
  const [fixChecklist, setFixChecklist] = useState<ChecklistView | null>(null);
  const [forkNotice, setForkNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const openScopeRef = useRef<{ open: boolean; bookId: string; lineId?: string }>({
    open: false,
    bookId,
    lineId,
  });

  const loadLatest = useCallback(async (preserveIfEmpty = false) => {
    setLoading(true);
    setError(null);
    try {
      const { latest } = await fetchDiagnosticReports(bookId, "consistency", "", lineId);
      setReport((prev) => (latest === null && preserveIfEmpty ? prev : latest));
    } catch (err) {
      setError(errorMessage(err, "读取一致性检查报告失败"));
    } finally {
      setLoading(false);
    }
  }, [bookId, lineId]);

  useEffect(() => {
    const prev = openScopeRef.current;
    openScopeRef.current = { open, bookId, lineId };
    if (!open) return;

    const justOpened = !prev.open || prev.bookId !== bookId;
    if (justOpened) {
      setFixChecklist(null);
      setForkNotice(null);
      void loadLatest(false);
      return;
    }

    if (prev.lineId !== lineId) {
      void loadLatest(true);
    }
  }, [open, bookId, lineId, loadLatest]);

  async function handleRun() {
    setRunning(true);
    setError(null);
    setFixChecklist(null);
    setForkNotice(null);
    try {
      const next = await runConsistencyCheckApi(bookId, lineId);
      setReport(next);
      onChanged?.();
    } catch (err) {
      setError(errorMessage(err, "运行全书一致性检查失败，请重试"));
    } finally {
      setRunning(false);
    }
  }

  async function handleIgnore(issueId: string, ignored: boolean) {
    if (!report) return;
    setBusyIssueId(issueId);
    setError(null);
    try {
      const next = await ignoreConsistencyIssueApi(bookId, report.id, issueId, ignored, lineId);
      setReport(next);
    } catch (err) {
      setError(errorMessage(err, "操作失败"));
    } finally {
      setBusyIssueId(null);
    }
  }

  async function handleProposeFix(issueId: string) {
    if (!report) return;
    setBusyIssueId(issueId);
    setError(null);
    try {
      const res = await proposeConsistencyFixApi(bookId, report.id, issueId, lineId);
      setReport(res.report);
      setFixChecklist(res.proposal);
    } catch (err) {
      setError(errorMessage(err, "生成修正提案失败"));
    } finally {
      setBusyIssueId(null);
    }
  }

  return (
    <Modal open={open} title="全书一致性检查" onClose={onClose}>
      <div className="diag-panel">
        <div className="diag-header-actions">
          <button
            type="button"
            className="btn btn-primary"
            disabled={running}
            onClick={() => void handleRun()}
          >
            {running ? "正在检查全书…" : "运行全书一致性检查"}
          </button>
        </div>

        {error ? <p className="error-text" role="alert">{error}</p> : null}
        {loading && !report ? <p className="meta-text">正在读取历史检查报告…</p> : null}

        {!loading && !report ? (
          <p className="meta-text">
            还没有运行过全书一致性检查。写出正文后，点击上方按钮即可对照设定、记忆本和未回收线索检查矛盾。
          </p>
        ) : null}

        {fixChecklist ? (
          <div className="diag-box">
            <div className="diag-box-title">一键修正提案（审阅对比后再采纳，不会跳过审批直改正文）</div>
            {forkNotice ? (
              <div className="diag-summary" role="status">{forkNotice}</div>
            ) : null}
            <ProposalChecklistPanel
              checklist={fixChecklist}
              onAccept={async (input) => {
                const res = await acceptChecklistApi(bookId, fixChecklist.id, input);
                if ("checklist" in res && res.targetLineId && res.targetLineId !== lineId) {
                  setForkNotice("已采纳一键修正并自动开启新剧情线，原剧情线仍完整保留。");
                }
                return res;
              }}
              onReject={(ids) => rejectChecklistApi(bookId, fixChecklist.id, ids)}
              onChange={(updated) => {
                setFixChecklist(updated);
                if (updated.items.every((item) => item.status !== "pending")) {
                  onChanged?.();
                }
              }}
            />
          </div>
        ) : null}

        {report ? (
          <>
            <div className="diag-summary">
              <strong>{report.status === "empty" ? "提示" : "检查摘要"}：</strong>
              {report.summary}
            </div>
            {report.errorMessage || report.rawOutputPreview ? (
              <div className="diag-raw-preview">
                {report.errorMessage ? <div>{report.errorMessage}</div> : null}
                {report.rawOutputPreview ? <pre>{report.rawOutputPreview}</pre> : null}
              </div>
            ) : null}
            {report.issues.length > 0 ? (
              <div className="diag-issue-list">
                {report.issues.map((issue) => (
                  <article
                    key={issue.id}
                    className={`diag-issue ${issue.ignored ? "is-ignored" : ""}`}
                  >
                    <div className="diag-issue-head">
                      <strong>
                        {issue.title}
                        {issue.ignored ? "（已忽略）" : ""}
                      </strong>
                      <span className={`diag-severity is-${issue.severity}`}>
                        {issue.severity === "high" ? "高优先级" : issue.severity === "low" ? "提示" : "需关注"}
                      </span>
                    </div>
                    <p className="meta-text">{issue.detail}</p>
                    {issue.quote ? <div className="diag-quote">原文：{issue.quote}</div> : null}
                    {issue.suggestion ? <p className="meta-text">建议：{issue.suggestion}</p> : null}
                    <div className="diag-choice-row">
                      {!issue.ignored && issue.chapterId && issue.quote ? (
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          disabled={busyIssueId === issue.id}
                          onClick={() => void handleProposeFix(issue.id)}
                        >
                          {busyIssueId === issue.id ? "生成中…" : "一键修正"}
                        </button>
                      ) : null}
                      {issue.chapterId && onJumpChapter ? (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => {
                            onJumpChapter(issue.chapterId!);
                            onClose();
                          }}
                        >
                          跳转到对应章
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="btn btn-sm btn-quiet"
                        disabled={busyIssueId === issue.id}
                        onClick={() => void handleIgnore(issue.id, !issue.ignored)}
                      >
                        {issue.ignored ? "恢复显示" : "忽略"}
                      </button>
                    </div>
                  </article>
                ))}
              </div>
            ) : null}
          </>
        ) : null}
      </div>
    </Modal>
  );
}
