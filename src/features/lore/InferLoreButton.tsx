import { useState, type ReactNode } from "react";
import { api, errorMessage } from "../../lib/api";
import { Link } from "../../lib/router";

interface InferLoreResultView {
  proposals: Array<{ id: string }>;
  skippedDuplicateCount: number;
  empty: boolean;
  emptyMessage?: string;
  diagnostics: string[];
}

interface InferLoreButtonProps {
  bookId: string;
  lineId?: string;
  onInferred?: () => void;
}

export function InferLoreButton({ bookId, lineId, onInferred }: InferLoreButtonProps): ReactNode {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ text: string; createdCount: number; error?: boolean } | null>(null);

  async function handleInfer() {
    setBusy(true);
    setNotice(null);
    try {
      const qs = lineId ? `?line=${encodeURIComponent(lineId)}` : "";
      const res = await api<InferLoreResultView>(`/api/books/${bookId}/lore/infer${qs}`, {
        method: "POST",
      });
      if (res.empty || res.proposals.length === 0) {
        setNotice({
          text: res.emptyMessage || "还没有可供反推的已写正文，或设定已在资料库中完整记录。",
          createdCount: 0,
        });
        return;
      }
      setNotice({
        text: `已从已写正文归纳出 ${res.proposals.length} 条设定提案${res.skippedDuplicateCount ? `（已跳过 ${res.skippedDuplicateCount} 条重复设定）` : ""}，请到审批页直编或一键全部采纳。`,
        createdCount: res.proposals.length,
      });
      onInferred?.();
    } catch (err) {
      setNotice({
        text: errorMessage(err, "从正文反推设定失败，请重试"),
        createdCount: 0,
        error: true,
      });
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <button
        type="button"
        className="btn btn-sm btn-outline"
        disabled={busy}
        onClick={() => void handleInfer()}
      >
        {busy ? "正在反推设定…" : "从正文反推设定"}
      </button>
      {notice ? (
        <div
          className={`${notice.error ? "error-text" : "meta-text"} lore-infer-notice`}
          role={notice.error ? "alert" : "status"}
        >
          <span>{notice.text}</span>{" "}
          {notice.createdCount > 0 ? (
            <Link to={`/books/${bookId}/approval`} className="btn btn-sm btn-primary">
              去审批页查看采纳
            </Link>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
