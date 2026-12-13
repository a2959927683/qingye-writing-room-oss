import type { ReactNode } from "react";
import {
  ArrowRightIcon,
  FileTextIcon,
  LoreIcon,
  PenIcon,
  PlusIcon,
} from "../../components/icons";
import { Link } from "../../lib/router";
import "./onboarding.css";

const START_MODES = [
  {
    id: "sentence",
    title: "随句扩写",
    desc: "写一句开场白，AI 先写出第 1 章再反推设定，适合想立刻进入正文手感的时候。",
    to: "/books/new?mode=sentence",
    cta: "用开场白起头",
    icon: "pen" as const,
  },
  {
    id: "synopsis",
    title: "梗概建资料库",
    desc: "一句梗概或填表，AI 先整理世界观、人物与核心冲突初稿，你逐条审批再落笔。",
    to: "/books/new",
    cta: "从梗概建书",
    icon: "lore" as const,
  },
  {
    id: "outline",
    title: "粘贴大纲起头",
    desc: "已有现成章纲或提纲？建书后在框架页一键粘贴整理为待审批结构提案。",
    to: "/books/new",
    cta: "建书后粘贴大纲",
    icon: "file" as const,
  },
] as const;

export function EmptyShelfOnboarding(): ReactNode {
  return (
    <section className="empty-shelf-onboarding glass" aria-label="开始写第一本书">
      <div className="onboarding-hero">
        <span className="deco deco-shelf empty-deco" aria-hidden="true" />
        <div className="stack">
          <h2 className="empty-title">还没有书</h2>
          <p className="empty-text">
            可以从一句梗概、一句开场白或已有大纲开始。无需配置 AI 中转站，也可以手写正文、整理资料和规划章节。
          </p>
          <div className="onboarding-primary-actions">
            <Link to="/books/new" className="btn btn-primary">
              <PlusIcon size="lg" />
              新建第一本书
            </Link>
          </div>
        </div>
      </div>

      <div className="onboarding-modes-head">
        <h3 className="onboarding-modes-title">三种起头方式，按你的习惯来</h3>
        <p className="onboarding-modes-sub">无论先有灵感、先有设定，还是已经写好大纲，都能直接接上。</p>
      </div>

      <div className="onboarding-mode-grid">
        {START_MODES.map((mode) => (
          <article key={mode.id} className="onboarding-mode-card">
            <div className="onboarding-mode-top">
              <span className="onboarding-mode-badge" aria-hidden="true">
                {mode.icon === "pen" ? (
                  <PenIcon size="md" />
                ) : mode.icon === "lore" ? (
                  <LoreIcon size="md" />
                ) : (
                  <FileTextIcon size="md" />
                )}
              </span>
              <h4 className="onboarding-mode-name">{mode.title}</h4>
            </div>
            <p className="onboarding-mode-desc">{mode.desc}</p>
            <div className="onboarding-mode-foot">
              <Link to={mode.to} className="btn btn-sm btn-outline">
                {mode.cta}
                <ArrowRightIcon size="sm" />
              </Link>
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}
