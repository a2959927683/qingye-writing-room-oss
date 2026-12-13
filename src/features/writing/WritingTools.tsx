import { useState, type ReactNode } from "react";
import type { ChapterFreedom } from "../../../shared/types";
import type { BookConfirmMode } from "../../../shared/writing-review";
import { GearIcon, ContextIcon, ArrowRightIcon } from "../../components/icons";
import { Modal } from "../../components/Modal";
import { Link } from "../../lib/router";
import { ConfirmModeControl } from "../proposals/ConfirmModeControl";
import { BranchModeToggle } from "./BranchWritingControls";
import { ChapterFreedomSelector } from "./ChapterFreedomSelector";
import "./writing-tools.css";

export interface WritingToolsProps {
  inline?: boolean;
  bookId: string;
  chapterId: string;
  lineId: string;
  pendingDraftId?: string | null;
  freedom?: ChapterFreedom;
  onFreedomChanged: () => void;
  onFreedomError: (message: string) => void;
  confirmMode: BookConfirmMode;
  onConfirmModeChange: (next: BookConfirmMode) => void;
  branchEnabled: boolean;
  branchDisabled: boolean;
  onBranchToggle: (next: boolean) => void;
  foreshadowingEnabled: boolean;
  foreshadowingLabel: string;
  foreshadowingOverdue: number;
  onOpenForeshadowing: () => void;
  onOpenConsistency: () => void;
  onOpenBatch: () => void;
  onOpenOriginality: () => void;
  onOpenBetaReader: () => void;
  onOpenAiTrace: () => void;
}

export function WritingTools({
  inline = false,
  bookId,
  chapterId,
  lineId,
  pendingDraftId,
  freedom,
  onFreedomChanged,
  onFreedomError,
  confirmMode,
  onConfirmModeChange,
  branchEnabled,
  branchDisabled,
  onBranchToggle,
  foreshadowingEnabled,
  foreshadowingLabel,
  foreshadowingOverdue,
  onOpenForeshadowing,
  onOpenConsistency,
  onOpenBatch,
  onOpenOriginality,
  onOpenBetaReader,
  onOpenAiTrace,
}: WritingToolsProps): ReactNode {
  const [open, setOpen] = useState(false);
  const tools: { label: string; run: () => void; overdue?: number }[] = [
    { label: "连写多章", run: onOpenBatch },
    { label: "AI 试读", run: onOpenBetaReader },
    { label: "AI 痕迹自查", run: onOpenAiTrace },
    { label: "原创自检", run: onOpenOriginality },
    { label: "一致性检查", run: onOpenConsistency },
    ...(foreshadowingEnabled ? [{ label: foreshadowingLabel, run: onOpenForeshadowing, overdue: foreshadowingOverdue }] : []),
  ];

  const preferences = (
    <section aria-label="写作偏好" className="chapter-preferences">
      {inline && <h3>写作偏好</h3>}
      <ChapterFreedomSelector bookId={bookId} chapterId={chapterId} lineId={lineId}
        value={freedom} compact={!open} onChange={onFreedomChanged} onError={onFreedomError} />
      <div>
        <h3>提案确认方式</h3>
        <ConfirmModeControl value={confirmMode} compact={!open} onChange={onConfirmModeChange} />
      </div>
      <BranchModeToggle enabled={branchEnabled} disabled={branchDisabled} onToggle={onBranchToggle} />
    </section>
  );
  const commands = (
    <section aria-label="章节工具">
      <h3>章节工具</h3>
      <div className="chapter-tool-commands">
        {tools.map(tool => (
          <button key={tool.label} type="button" className="btn btn-quiet" onClick={() => {
            setOpen(false);
            tool.run();
          }}>
            {tool.label}
            {(tool.overdue ?? 0) > 0 && <span className="toolbar-badge is-warning">{tool.overdue} 超期</span>}
            <ArrowRightIcon size="sm" />
          </button>
        ))}
      </div>
    </section>
  );

  const settings = <div className="chapter-tools-settings">
    <Link className="rail-link" to={`/books/${bookId}/settings`}><GearIcon size="sm" />本书设置</Link>
  </div>;

  if (inline) return (
    <nav className="chapter-tools-nav chapter-tools-panel" aria-label="章节工具">
      {commands}
      {preferences}
      {settings}
    </nav>
  );

  return (
    <nav className="chapter-tools-nav" aria-label="章节工具">
      <div className="chapter-tools-shortcuts" role="group" aria-label="快捷工具">
        <Link className="btn btn-sm btn-quiet context-entry"
          to={`/books/${bookId}/context/${chapterId}${pendingDraftId ? `?draft=${pendingDraftId}` : ""}`}>
          <ContextIcon size="sm" />资料包
        </Link>
        <button type="button" className="btn btn-quiet chapter-tools-trigger" aria-haspopup="dialog"
          aria-expanded={open} onClick={() => setOpen(true)}>
          <GearIcon size="md" />写作偏好与工具<ArrowRightIcon size="sm" />
        </button>
        {!open && <>{preferences}{commands}</>}
      </div>
      <Modal open={open} onClose={() => setOpen(false)} title="写作偏好与工具">
        <div className="chapter-tools-body">
          {preferences}
          {commands}
          {settings}
        </div>
      </Modal>
    </nav>
  );
}
