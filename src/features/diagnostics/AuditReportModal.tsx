import { useEffect, useRef, useState, type ReactNode } from "react";
import type { DiagnosticReportView, Framework } from "../../../shared/types";
import { Modal } from "../../components/Modal";
import { errorMessage } from "../../lib/api";
import {
  fetchDiagnosticReports,
  runBookAuditApi,
  runFrameworkAuditApi,
  runPartAuditApi,
} from "./diagnostics-api";
import "./diagnostics.css";

interface AuditReportModalProps {
  open: boolean;
  bookId: string;
  lineId?: string;
  framework: Framework;
  initialKind?: "framework_audit" | "part_audit" | "book_audit";
  initialPartId?: string;
  partLabel?: string;
  onJumpPart?: (partId: string) => void;
  onJumpChapter?: (chapterId: string, auditKind?: "framework_audit" | "part_audit" | "book_audit") => void;
  onClose: () => void;
}

const AUDIT_LABELS: Record<"framework_audit" | "part_audit" | "book_audit", string> = {
  framework_audit: "框架体检",
  part_audit: "分部体检",
  book_audit: "全书体检",
};

export function AuditReportModal(props: AuditReportModalProps): ReactNode {

  if (!props.open) return null;
  return <OpenAuditReport key={JSON.stringify([props.bookId, props.lineId])} {...props} />;
}

function OpenAuditReport({
  bookId,
  lineId,
  framework,
  initialKind = "framework_audit",
  initialPartId,
  partLabel = "部",
  onJumpPart,
  onJumpChapter,
  onClose,
}: AuditReportModalProps): ReactNode {
  const [kind, setKind] = useState<"framework_audit" | "part_audit" | "book_audit">(initialKind);
  const [partId, setPartId] = useState<string>(initialPartId || framework.parts[0]?.id || "");
  const [savedReport, setReport] = useState<DiagnosticReportView | null>(null);
  const [loading, setLoading] = useState(true);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const activeRequest = useRef<symbol | null>(null);
  const targetId = kind === "part_audit" ? partId : "";
  const report = savedReport?.kind === kind && (!targetId || savedReport.targetId === targetId) ? savedReport : null;

  useEffect(() => {
    if (!partId || !framework.parts.some((part) => part.id === partId)) {
      const fallback = initialPartId && framework.parts.some((part) => part.id === initialPartId)
        ? initialPartId
        : framework.parts[0]?.id || "";
      if (fallback !== partId) setPartId(fallback);
    }
  }, [partId, initialPartId, framework.parts]);

  useEffect(() => {
    const request = Symbol("history");
    activeRequest.current = request;
    setReport(null);
    setLoading(true);
    setRunning(false);
    setError(null);
    void fetchDiagnosticReports(bookId, kind, targetId, lineId).then(({ latest }) => {
      if (activeRequest.current === request) setReport(latest);
    }).catch((err: unknown) => {
      if (activeRequest.current === request) setError(errorMessage(err, "读取历史体检报告失败"));
    }).finally(() => {
      if (activeRequest.current === request) setLoading(false);
    });
    return () => { activeRequest.current = null; };
  }, [bookId, kind, lineId, targetId]);

  async function handleRunAudit() {
    if (running) return;
    const request = Symbol("audit");
    activeRequest.current = request;
    setLoading(false);
    setRunning(true);
    setError(null);
    try {
      const next = kind === "framework_audit"
        ? await runFrameworkAuditApi(bookId, lineId)
        : kind === "part_audit"
          ? await runPartAuditApi(bookId, partId, lineId)
          : await runBookAuditApi(bookId, lineId);
      if (activeRequest.current === request) setReport(next);
    } catch (err) {
      if (activeRequest.current === request) setError(errorMessage(err, `${AUDIT_LABELS[kind]}运行失败，请重试`));
    } finally {
      if (activeRequest.current === request) setRunning(false);
    }
  }

  return (
    <Modal open title={AUDIT_LABELS[kind]} onClose={onClose}>
      <div className="diag-panel">
        <div className="diag-tabs" role="tablist" aria-label="体检维度">
          {(["framework_audit", "part_audit", "book_audit"] as const).map((tab) => (
            <button
              key={tab}
              type="button"
              className={`diag-tab ${kind === tab ? "is-active" : ""}`}
              onClick={() => setKind(tab)}
            >
              {tab === "part_audit" ? `${partLabel}体检` : AUDIT_LABELS[tab]}
            </button>
          ))}
        </div>

        <div className="diag-header-actions">
          {kind === "part_audit" && framework.parts.length > 0 ? (
            <select
              className="select"
              aria-label={`选择要体检的${partLabel}`}
              value={partId}
              onChange={(e) => setPartId(e.target.value)}
            >
              {framework.parts.map((part, idx) => (
                <option key={part.id} value={part.id}>
                  第 {idx + 1} {partLabel} · {part.title}
                </option>
              ))}
            </select>
          ) : null}
          <button
            type="button"
            className="btn btn-primary"
            disabled={running || (kind === "part_audit" && !partId)}
            onClick={() => void handleRunAudit()}
          >
            {running ? "体检中…" : `运行${kind === "part_audit" ? `${partLabel}体检` : AUDIT_LABELS[kind]}`}
          </button>
        </div>

        {error ? <p className="error-text" role="alert">{error}</p> : null}
        {loading ? <p className="meta-text" role="status">正在读取历史体检报告…</p> : null}
        {running ? <p className="meta-text" role="status">正在生成新的{AUDIT_LABELS[kind]}报告…</p> : null}

        {!loading && !running && !error && !report ? (
          <p className="meta-text">
            还没有保存的{AUDIT_LABELS[kind]}报告，点击上方按钮即可生成并保存。
          </p>
        ) : null}

        {report && !running ? (
          <>
            <div className="diag-summary">
              <strong>{report.status === "empty" ? "提示" : "体检结论"}：</strong>
              {report.summary}
            </div>
            {report.errorMessage || report.rawOutputPreview ? (
              <div className="diag-raw-preview">
                {report.errorMessage ? <div>{report.errorMessage}</div> : null}
                {report.rawOutputPreview ? <pre>{report.rawOutputPreview}</pre> : null}
              </div>
            ) : null}
            {report.sections.length > 0 ? (
              <div className="diag-sections">
                {report.sections.map((sec, i) => (
                  <div key={`${sec.title}-${i}`} className="diag-box">
                    <div className="diag-box-title">{sec.title}</div>
                    <div className="meta-text">{sec.summary}</div>
                  </div>
                ))}
              </div>
            ) : null}
            {report.issues.length > 0 ? (
              <div className="diag-issue-list">
                {report.issues.map((issue) => (
                  <div key={issue.id} className="diag-issue">
                    <div className="diag-issue-head">
                      <strong>{issue.title}</strong>
                      <span className={`diag-severity is-${issue.severity}`}>
                        {issue.severity === "high" ? "重要" : issue.severity === "low" ? "提示" : "建议"}
                      </span>
                    </div>
                    <p className="meta-text">{issue.detail}</p>
                    {issue.suggestion ? (
                      <p className="meta-text">建议：{issue.suggestion}</p>
                    ) : null}
                    <div className="diag-choice-row">
                      {issue.chapterId && onJumpChapter ? (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => {
                            onJumpChapter(issue.chapterId!, kind);
                            onClose();
                          }}
                        >
                          {kind === "framework_audit" ? "跳转到对应章纲" : "跳转到对应章"}
                        </button>
                      ) : null}
                      {issue.partId && onJumpPart ? (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => {
                            onJumpPart(issue.partId!);
                            onClose();
                          }}
                        >
                          定位到对应{partLabel}
                        </button>
                      ) : null}
                    </div>
                  </div>
                ))}
              </div>
            ) : null}
          </>
        ) : null}
      </div>
    </Modal>
  );
}
