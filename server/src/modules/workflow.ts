import type {
  WorkflowActionLink,
  WorkflowStepId,
  WorkflowSummaryView,
} from "../../../shared/types.js";
import { countPendingProposals } from "../db.js";
import { getActiveBatchWriteJob } from "./batch-write.js";
import { allChapters, chapterNumber, readFramework } from "./framework.js";
import { countCards } from "./lore.js";
import { loadMemory, statusOf } from "./memory.js";
import { getReadyPrewriteChapterId } from "./prewrite.js";
import { pendingDraftForChapter } from "./proposals.js";
import { MAIN_LINE, assertBookId, assertLineId } from "./storage.js";

const STEP_INDEX: Record<WorkflowStepId, number> = {
  "new-book": 1,
  lore: 2,
  framework: 3,
  write: 4,
  memory: 5,
  read: 6,
};

export async function getBookWorkflowSummary(
  bookId: string,
  lineId: string = MAIN_LINE,
): Promise<WorkflowSummaryView> {
  assertBookId(bookId);
  assertLineId(lineId);

  const [loreCards, framework] = await Promise.all([
    countCards(bookId, lineId),
    readFramework(bookId, lineId),
  ]);
  const memorySnap = await loadMemory(bookId, framework, lineId);

  const chapters = allChapters(framework);
  const totalChapters = chapters.length;
  const outlinedChapters = chapters.filter((ch) => ch.outline.trim().length > 0).length;
  const doneChapters = chapters.filter((ch) => ch.status === "done").length;

  const pendingLoreProposals = countPendingProposals(bookId, lineId, "lore");
  const pendingDraftProposals = countPendingProposals(bookId, lineId, "chapter_draft");
  const pendingMemoryRecords = memorySnap.all.filter((rec) => statusOf(rec) === "pending_review").length;

  const activeBatch = getActiveBatchWriteJob(bookId, lineId).job;
  const activeBatchJobId = activeBatch?.id ?? null;
  const readyPrewriteChapterId = getReadyPrewriteChapterId(bookId, lineId);

  const counts: WorkflowSummaryView["counts"] = {
    loreCards,
    pendingLoreProposals,
    totalChapters,
    outlinedChapters,
    doneChapters,
    pendingDraftProposals,
    pendingMemoryRecords,
    activeBatchJobId,
    readyPrewriteChapterId,
  };

  if (pendingLoreProposals > 0) {
    return {
      bookId,
      lineId,
      currentStep: "lore",
      stepIndex: STEP_INDEX.lore,
      totalSteps: 6,
      statusLabel: `还有 ${pendingLoreProposals} 张资料卡初稿待审批`,
      nextAction: {
        label: "去审批资料库",
        route: `/books/${bookId}/approval`,
        step: "lore",
      },
      secondaryAction:
        loreCards > 0
          ? {
              label: "查看资料库",
              route: `/books/${bookId}/lore`,
              step: "lore",
            }
          : null,
      counts,
    };
  }

  if (loreCards === 0) {
    return {
      bookId,
      lineId,
      currentStep: "lore",
      stepIndex: STEP_INDEX.lore,
      totalSteps: 6,
      statusLabel: "资料库还是空的，先建立核心人物与设定卡",
      nextAction: {
        label: "去建资料卡",
        route: `/books/${bookId}/lore`,
        step: "lore",
      },
      secondaryAction:
        totalChapters > 0
          ? {
              label: "去写作室",
              route: `/books/${bookId}/write`,
              step: "write",
            }
          : {
              label: "先搭大纲框架",
              route: `/books/${bookId}/framework`,
              step: "framework",
            },
      counts,
    };
  }

  if (totalChapters === 0 || outlinedChapters === 0) {
    return {
      bookId,
      lineId,
      currentStep: "framework",
      stepIndex: STEP_INDEX.framework,
      totalSteps: 6,
      statusLabel:
        totalChapters === 0
          ? "还没有章节大纲，先搭建全书框架"
          : `已有 ${totalChapters} 章但都缺少章纲，请先补齐章纲`,
      nextAction: {
        label: "去搭大纲框架",
        route: `/books/${bookId}/framework`,
        step: "framework",
      },
      secondaryAction: {
        label: "查看资料库",
        route: `/books/${bookId}/lore`,
        step: "lore",
      },
      counts,
    };
  }

  if (doneChapters < totalChapters || pendingDraftProposals > 0 || activeBatchJobId !== null) {
    const chapterWithPendingDraft = pendingDraftProposals > 0 ? chapters.find((ch) => Boolean(pendingDraftForChapter(bookId, ch.id, lineId))) : undefined;
    const nextUnwrittenOutlined = chapters.find((ch) => ch.status !== "done" && ch.outline.trim().length > 0);
    const nextUnwritten = chapters.find((ch) => ch.status !== "done");
    const targetChapter = chapterWithPendingDraft ?? nextUnwrittenOutlined ?? nextUnwritten ?? chapters[0]!;
    const targetNo = chapterNumber(framework, targetChapter.id);

    let statusLabel: string;
    if (activeBatchJobId) {
      statusLabel = `正在后台连续生成多章（已完成 ${doneChapters}/${totalChapters} 章）`;
    } else if (pendingDraftProposals > 0) {
      statusLabel = `已完成 ${doneChapters}/${totalChapters} 章，有 ${pendingDraftProposals} 份草稿待采纳`;
    } else {
      statusLabel = `已完成 ${doneChapters}/${totalChapters} 章，下一步写第 ${targetNo} 章`;
    }

    let secondaryAction: WorkflowActionLink | null = null;
    if (pendingMemoryRecords > 0) {
      secondaryAction = {
        label: `去核对 ${pendingMemoryRecords} 条记忆`,
        route: `/books/${bookId}/memory`,
        step: "memory",
      };
    } else if (readyPrewriteChapterId) {
      const prewriteNo = chapterNumber(framework, readyPrewriteChapterId);
      secondaryAction = {
        label: prewriteNo > 0 ? `查看第 ${prewriteNo} 章预写稿` : "查看预写稿",
        route: `/books/${bookId}/write?chapter=${readyPrewriteChapterId}`,
        step: "write",
      };
    }

    return {
      bookId,
      lineId,
      currentStep: "write",
      stepIndex: STEP_INDEX.write,
      totalSteps: 6,
      statusLabel,
      nextAction: {
        label: `去写作室写第 ${targetNo} 章`,
        route: `/books/${bookId}/write?chapter=${targetChapter.id}`,
        step: "write",
      },
      secondaryAction,
      counts,
    };
  }

  if (pendingMemoryRecords > 0) {
    return {
      bookId,
      lineId,
      currentStep: "memory",
      stepIndex: STEP_INDEX.memory,
      totalSteps: 6,
      statusLabel: `全书章节已写完，还有 ${pendingMemoryRecords} 条记忆待核对`,
      nextAction: {
        label: `去核对 ${pendingMemoryRecords} 条记忆`,
        route: `/books/${bookId}/memory`,
        step: "memory",
      },
      secondaryAction: {
        label: "去阅读与导出成书",
        route: `/books/${bookId}/read`,
        step: "read",
      },
      counts,
    };
  }

  return {
    bookId,
    lineId,
    currentStep: "read",
    stepIndex: STEP_INDEX.read,
    totalSteps: 6,
    statusLabel: `全书 ${doneChapters} 章已全部完成，可以通读与导出成书`,
    nextAction: {
      label: "去阅读与导出成书",
      route: `/books/${bookId}/read`,
      step: "read",
    },
    secondaryAction: {
      label: "回到写作室",
      route: `/books/${bookId}/write`,
      step: "write",
    },
    counts,
  };
}
