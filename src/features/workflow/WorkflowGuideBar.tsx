import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { ArrowRightIcon, CheckIcon, ChevronDownIcon, CloseIcon, PlusIcon } from "../../components/icons";
import { Link, useLocation } from "../../lib/router";
import { useWritingGuideVisibility } from "./useWritingGuideVisibility";
import { useBookWorkflow, WORKFLOW_STEPS } from "./workflow-api";
import "./workflow.css";

interface WorkflowGuideBarProps {
  bookId?: string;
  lineId?: string;
}

export function WorkflowGuideBar({ bookId, lineId }: WorkflowGuideBarProps): ReactNode {
  const { guideHidden, changeGuideVisibility } = useWritingGuideVisibility(bookId ?? "new-book");
  const [open, setOpen] = useState(false);
  const container = useRef<HTMLElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panelId = useId();
  const location = useLocation();
  const { workflow, error, refresh } = useBookWorkflow(guideHidden ? null : bookId, lineId);
  const step = workflow ? WORKFLOW_STEPS.find((item) => item.id === workflow.currentStep)
    : !bookId ? WORKFLOW_STEPS[0] : undefined;
  const stepIndex = workflow?.stepIndex ?? step?.index;
  const totalSteps = workflow?.totalSteps ?? WORKFLOW_STEPS.length;
  const progress = step ? `第 ${stepIndex}/${totalSteps} 步 · ${step.label}` : "";
  const title = guideHidden ? "恢复创作流程引导" : `${open ? "收起" : "展开"}创作流程${progress ? `：${progress}` : ""}`;
  const otherPage = (route?: string): boolean => Boolean(route && route.split("?")[0] !== location.split("?")[0]);
  const next = workflow?.nextAction;
  const secondary = workflow?.secondaryAction;

  useEffect(() => {
    if (!open) return;
    function outside(event: PointerEvent): void {
      if (event.target instanceof Node && !container.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener("pointerdown", outside);
    return () => document.removeEventListener("pointerdown", outside);
  }, [open]);

  return (
    <nav className="workflow-guide-bar" data-hidden={guideHidden} aria-label="创作流程引导" ref={container}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !open) return;
        event.stopPropagation();
        setOpen(false);
        trigger.current?.focus();
      }}>
      {!guideHidden && (
        <span className="workflow-guide-summary">
          {progress && <strong className="workflow-step-badge">{progress}</strong>}
          <span>{workflow?.statusLabel ?? error ?? "正在读取进度…"}</span>
        </span>
      )}
      <button ref={trigger} className="workflow-guide-trigger" type="button"
        aria-label={title} title={title} aria-controls={panelId} aria-expanded={open}
        onClick={() => {
          if (guideHidden) changeGuideVisibility(false);
          setOpen(!open);
        }}>
        {guideHidden ? <><PlusIcon size="sm" /> 恢复流程</> : <>
          <span>流程</span>
          {step && <span className="workflow-guide-meter">{stepIndex}/{totalSteps}</span>}
          <ChevronDownIcon size="sm" />
        </>}
      </button>
      {!guideHidden && (
        <button className="workflow-guide-hide" type="button" title="隐藏创作流程引导" aria-label="隐藏创作流程引导"
          onClick={() => {
            setOpen(false);
            changeGuideVisibility(true);
            trigger.current?.focus();
          }}><CloseIcon size="sm" /></button>
      )}
      <section id={panelId} className="workflow-guide-panel" aria-label="流程详情" hidden={!open}>
        <div className="workflow-guide-heading">
          <span>创作流程</span>
          {progress && <strong className="workflow-step-badge">{progress}</strong>}
        </div>
        <p className="workflow-status-text" role="status">
          {workflow?.statusLabel ?? (!bookId ? "设定书名、文体与开篇方向" : error ?? "正在读取进度…")}
        </p>
        {step && <ol className="workflow-steps" aria-label="六步主线进度">
          {WORKFLOW_STEPS.map((item) => {
            const done = item.index < step.index;
            const active = item.id === step.id;
            return <li key={item.id} className={`workflow-step-item${active ? " is-active" : done ? " is-done" : ""}`}
              aria-current={active ? "step" : undefined}>
              <span className="workflow-step-dot" aria-hidden="true">{done ? <CheckIcon size="xs" /> : item.index}</span>
              {item.label}
            </li>;
          })}
        </ol>}
        {(otherPage(secondary?.route) || otherPage(next?.route)) && <div className="workflow-guide-actions">
          {secondary && otherPage(secondary.route) && <Link to={secondary.route} title={secondary.hint}
            className="btn btn-sm btn-outline" onClick={() => setOpen(false)}>{secondary.label}</Link>}
          {next && otherPage(next.route) && <Link to={next.route} title={next.hint}
            className="btn btn-sm btn-primary workflow-cta-btn" onClick={() => setOpen(false)}>
            {next.label}<ArrowRightIcon size="sm" /></Link>}
        </div>}
        {error && <button type="button" className="btn btn-sm btn-outline" onClick={() => void refresh()}>重新读取</button>}
      </section>
    </nav>
  );
}
