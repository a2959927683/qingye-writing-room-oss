import "./desktop-rail.css";
import { useId, useRef, type CSSProperties, type ReactNode } from "react";
import { MobileNav, type WritingPhonePane } from "../../components/MobileNav";
import { SidebarIcon } from "../../components/icons";
import { useResizableRails } from "../writing/useResizableRails";
import { useWritingKeyboard } from "./useWritingKeyboard";

export type { WritingPhonePane } from "../../components/MobileNav";
export type WritingTabletRail = "chapters" | "chat" | "references";

const rails: ReadonlyArray<{ id: WritingTabletRail; label: string }> = [
  { id: "chapters", label: "章节" },
  { id: "chat", label: "对话" },
  { id: "references", label: "资料" },
];

interface ResponsiveWritingRoomProps {
  children: ReactNode;
  chapters: ReactNode;
  conversation: ReactNode;
  references: ReactNode;
  desktop: boolean;
  phonePane: WritingPhonePane;
  onPhonePaneChange: (pane: WritingPhonePane) => void;
  tabletRail: WritingTabletRail | null;
  onTabletRailChange: (rail: WritingTabletRail | null) => void;
  activeRightPanel?: "chat" | "checklist" | "review";
}

export function ResponsiveWritingRoom({
  children, chapters, conversation, references, desktop,
  phonePane, onPhonePaneChange, tabletRail, onTabletRailChange, activeRightPanel,
}: ResponsiveWritingRoomProps): ReactNode {
  const id = useId();
  const layoutRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const lastRail = useRef<WritingTabletRail>("chapters");
  const panelIds = { paper: `${id}-paper`, chat: `${id}-chat`, references: `${id}-references` };
  const chapterRailId = `${id}-chapters`;
  const rightRailId = `${id}-right-rail`;
  useWritingKeyboard(layoutRef);
  const { leftWidth, rightWidth, draggingSide, startResize, nudgeSide, resetSide } = useResizableRails();

  function toggleRail(): void {
    if (tabletRail) {
      lastRail.current = tabletRail;
      onTabletRailChange(null);
    } else {
      onTabletRailChange(lastRail.current);
    }
  }

  const gridStyle = {
    "--chapter-rail-w": `${leftWidth}px`,
    "--lore-rail-w": `${rightWidth}px`,
  } as CSSProperties;

  return (
    <div ref={layoutRef} className="responsive-writing" data-phone-pane={phonePane}
      data-tablet-rail={tabletRail ?? "closed"}>
      <div className="writing-tablet-bar glass">
        <button className="btn btn-sm btn-quiet" type="button" onClick={toggleRail}
          aria-expanded={tabletRail !== null} aria-controls={`${chapterRailId} ${rightRailId}`}>
          <SidebarIcon size="md" />
          {tabletRail ? "收起侧栏" : "展开侧栏"}
        </button>
        {tabletRail && (
          <div className="writing-tablet-options" role="group" aria-label="切换写作侧栏">
            {rails.map(({ id: rail, label }) => (
              <button key={rail} className="btn btn-sm btn-quiet" type="button"
                aria-pressed={tabletRail === rail} aria-controls={rail === "chapters" ? chapterRailId : panelIds[rail]}
                onClick={() => onTabletRailChange(rail)}>
                {label}
              </button>
            ))}
          </div>
        )}
      </div>

      { }
      <div ref={gridRef} className="writing-grid writing-grid-responsive" style={gridStyle}>
        <aside id={chapterRailId} className={`chapter-rail glass${desktop ? " lore-rail" : ""}`}
          aria-label={desktop ? "章节目录与资料" : "章节"} data-active-panel={desktop ? activeRightPanel : undefined}>
          {chapters}
        </aside>
        <div
          className="rail-resizer"
          role="separator"
          tabIndex={0}
          aria-label="调整左侧章节栏宽度（双击恢复默认）"
          aria-orientation="vertical"
          aria-valuenow={leftWidth}
          aria-valuemin={190}
          aria-valuemax={360}
          data-dragging={draggingSide === "left" ? "true" : undefined}
          onPointerDown={(event) => startResize("left", event, gridRef.current?.clientWidth ?? window.innerWidth)}
          onDoubleClick={() => resetSide("left")}
          onKeyDown={(e) => {
            if (e.key === "ArrowLeft") {
              e.preventDefault();
              nudgeSide("left", -12, gridRef.current?.clientWidth ?? window.innerWidth);
            } else if (e.key === "ArrowRight") {
              e.preventDefault();
              nudgeSide("left", 12, gridRef.current?.clientWidth ?? window.innerWidth);
            }
          }}
        />
        <div id={panelIds.paper} className="writing-paper-pane">{children}</div>
        <div
          className="rail-resizer"
          role="separator"
          tabIndex={0}
          aria-label="调整右侧 AI 对话栏宽度（双击恢复默认）"
          aria-orientation="vertical"
          aria-valuenow={rightWidth}
          aria-valuemin={280}
          aria-valuemax={560}
          data-dragging={draggingSide === "right" ? "true" : undefined}
          onPointerDown={(event) => startResize("right", event, gridRef.current?.clientWidth ?? window.innerWidth)}
          onDoubleClick={() => resetSide("right")}
          onKeyDown={(e) => {
            if (e.key === "ArrowLeft") {
              e.preventDefault();
              nudgeSide("right", -12, gridRef.current?.clientWidth ?? window.innerWidth);
            } else if (e.key === "ArrowRight") {
              e.preventDefault();
              nudgeSide("right", 12, gridRef.current?.clientWidth ?? window.innerWidth);
            }
          }}
        />
        <aside id={rightRailId} className={`writing-assistant-rail glass${desktop ? "" : " lore-rail"}`} aria-label={desktop ? "AI 对话" : "AI 对话与资料"} data-active-panel={activeRightPanel}>
          <div id={panelIds.chat} className="writing-conversation">
            {conversation}
          </div>
          {!desktop && <div id={panelIds.references} className="writing-references-pane">
            {references}
          </div>}
        </aside>
      </div>

      <MobileNav current={phonePane} panelIds={panelIds} select={onPhonePaneChange} />
    </div>
  );
}
