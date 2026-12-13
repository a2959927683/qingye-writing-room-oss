import { useState, type ReactNode } from "react";
import type { Proposal } from "../../../shared/types";
import { ParagraphDiff } from "./ParagraphDiff";
import "./proposals.css";

interface Props {
  versions: readonly Proposal[];
  current?: Proposal | null;
  onSelect(id: string): void;
}

const labels = {
  pending: "待采纳", approved: "已采纳", rejected: "已拒绝", superseded: "未选用", rolled_back: "已回退",
};

export function DraftVersions({ versions, current, onSelect }: Props): ReactNode {
  const [compareId, setCompareId] = useState("");
  if (versions.length < 2) return null;
  const alternative = versions.find((proposal) => proposal.id === compareId);

  return (
    <details className="draft-versions">
      <summary>草稿版本（{versions.length}）</summary>
      {versions.map((proposal, index) => (
        <div className="proposal-version" key={proposal.id}>
          <span>第 {versions.length - index} 版 · {labels[proposal.status]}</span>
          <button type="button" className="btn btn-outline" aria-pressed={compareId === proposal.id}
            onClick={() => setCompareId(proposal.id)}>{current ? "对比" : "查看"}</button>
          {proposal.status === "pending" && current?.id !== proposal.id &&
            <button type="button" className="btn btn-outline" onClick={() => onSelect(proposal.id)}>选这版</button>}
        </div>
      ))}
      {alternative?.draft && <ParagraphDiff before={current?.draft?.text ?? ""} after={alternative.draft.text} />}
    </details>
  );
}
