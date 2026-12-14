import type { ReactNode } from "react";
import type { ReadingCommitOption, ReadingLineOption } from "../../../shared/types";
import { EyeIcon, RefreshIcon } from "../../components/icons";
import "./reading-layout.css";

export interface ReadingVersionBarProps {
  lines: ReadingLineOption[];
  commits: ReadingCommitOption[];
  currentLineId: string;
  officialLineId: string | null;
  commitHash: string | null;
  viewSource: "official" | "active" | "line" | "commit";
  readOnly: boolean;
  onSelectLine: (lineId: string | null) => void;
  onSelectCommit: (hash: string | null) => void;
}

export function ReadingVersionBar({
  lines,
  commits,
  currentLineId,
  commitHash,
  viewSource,
  readOnly,
  onSelectLine,
  onSelectCommit,
}: ReadingVersionBarProps): ReactNode {
  const currentLine = lines.find((item) => item.id === currentLineId) ?? null;
  const currentCommit = commitHash ? commits.find((item) => item.hash === commitHash) ?? null : null;

  if (!readOnly) return null;

  const readonlyLabel =
    viewSource === "commit" || commitHash
      ? `正在只读浏览：历史存档「${currentCommit ? `${currentCommit.shortHash} · ${currentCommit.message}` : (commitHash?.slice(0, 7) ?? "指定版本")}」（不影响写作室当前所在线与进度）`
      : `正在只读浏览：剧情线「${currentLine?.name ?? currentLineId}」（不影响写作室当前所在线与进度）`;

  function handleResetDefault(): void {
    onSelectCommit(null);
    onSelectLine(null);
  }

  return (
    <div className="reading-version-wrap is-banner-only" aria-label="只读版本提示">
      <div className="reading-readonly-banner" role="status">
        <span className="reading-readonly-text">
          <EyeIcon size="sm" />
          <span>{readonlyLabel}。导出使用「导出剧情线」的最新已保存内容，不会打包历史存档。</span>
        </span>
        <button
          type="button"
          className="btn btn-sm btn-outline"
          onClick={handleResetDefault}
        >
          <RefreshIcon size="sm" />
          回到默认版本
        </button>
      </div>
    </div>
  );
}
