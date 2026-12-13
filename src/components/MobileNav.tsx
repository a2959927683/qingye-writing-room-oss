import type { ReactNode } from "react";
import { LoreIcon, PenIcon } from "./icons";

export type WritingPhonePane = "paper" | "chat" | "references";

const panes = [
  { id: "paper", label: "正文", Icon: PenIcon },
  { id: "chat", label: "对话", Icon: ChatIcon },
  { id: "references", label: "资料", Icon: LoreIcon },
] as const;

function ChatIcon(): ReactNode {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7}
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M20 11a7 7 0 0 1-7 7H9l-5 3v-5.5A7 7 0 0 1 9 4h4a7 7 0 0 1 7 7Z" />
      <path d="M8 10h8m-8 4h5" />
    </svg>
  );
}

export function MobileNav({ current, panelIds, select }: {
  current: WritingPhonePane;
  panelIds: Record<WritingPhonePane, string>;
  select: (pane: WritingPhonePane) => void;
}): ReactNode {
  return (
    <nav className="writing-phone-nav glass" aria-label="写作室视图">
      {panes.map(({ id, label, Icon }) => (
        <button key={id} className="btn btn-quiet" type="button"
          aria-pressed={current === id} aria-controls={panelIds[id]} onClick={() => select(id)}>
          <Icon />
          {label}
        </button>
      ))}
    </nav>
  );
}
