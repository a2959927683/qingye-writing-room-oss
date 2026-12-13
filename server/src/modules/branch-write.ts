import { randomBytes } from "node:crypto";
import type {
  BranchChoice,
  BranchWriteSessionView,
  BranchWriteStatus,
  Proposal,
  StartWritingResponse,
  WriteTask,
} from "../../../shared/types.js";
import { joinContinuation } from "../../../shared/text.js";
import {
  getBranchSession,
  getLatestBranchSession,
  insertBranchSession,
  listRunningBranchSessions,
  updateBranchSession,
  type WritingBranchSessionRow,
} from "../db.js";
import { AppError } from "../errors.js";
import { streamComplete, type ChatMessage } from "./ai.js";
import { genreProseGuidance, verifiedBranchSources } from "./chapter-generation.js";
import { buildContext, saveSnapshotSync, type ContextPackage } from "./context.js";
import { publish } from "./events.js";
import { chapterContext, finishChapter, readFramework } from "./framework.js";
import { normalizeChapterText, readChapterBody } from "./manuscript.js";
import {
  createChapterDraftProposal,
  finishChapterDraftProposal,
  getPendingProposal,
  listChapterDrafts,
} from "./proposals.js";
import { assertBookId, assertChapterId, assertLineId, MAIN_LINE, withLineLock } from "./storage.js";
import { startWriteTask, stopWriteTask, writeTaskConflict } from "./tasks.js";

const BRANCH_FULL_TAG = /<branch_choices\b[^>]*>([\s\S]*?)<\/branch_choices>/i;

const BRANCH_STAGE1_SYSTEM_PROMPT = `你是中文长篇小说写作助手。当前开启了「边写边选」分段写作模式。
写作要求：
1. 先紧扣本章章纲与前情上下文，以具体动作、对话和感官细节写完本章前半段，写到适合剧情分岔的关键节点时自然收束；
2. 不要写成提纲或总结，要写可直接阅读的小说正文；
3. 在正文末尾紧接着输出 <branch_choices>...</branch_choices> 标签，内含 2 到 3 个彼此有真实差异的后续走向 JSON 数组：
<branch_choices>
[{"title":"短标题（4-10字）","summary":"25-55字的具体剧情推进方向"}]
</branch_choices>`;

const BRANCH_STAGE2_SYSTEM_PROMPT = `你是中文长篇小说写作助手。现在继续「边写边选」的第二阶段续写。
要求：
1. 严密承接已有前段的最后一个字或最后一段场景与动作，不要重复前文、不要另起空行断开半句话；
2. 严格按照用户选定（或自定义）的剧情方向往下写，直到圆满收束这一章并达成目标字数；
3. 直接输出接续正文，不要输出任何标签、解释或选项 JSON。`;

function branchSystemPrompt(pack: ContextPackage, stage: 1 | 2): string {
  const genre = pack.writingGenre;
  if (genre.id === "novel") return stage === 1 ? BRANCH_STAGE1_SYSTEM_PROMPT : BRANCH_STAGE2_SYSTEM_PROMPT;
  const task = stage === 1
    ? `当前开启了「边写边选」分段写作模式。先写可直接阅读的前段正文，然后停在材料可以自然继续展开的地方。
最后用 <branch_choices>[{"title":"短标题","summary":"具体展开方向"}]</branch_choices> 给出 2 至 3 个确有差别、均有材料支持的后续写法。`
    : "现在继续「边写边选」的第二阶段续写。承接前段与选定方向，把本节写完整；不要复述或另起空行切断半句。只输出接续正文，不加标签或说明。";
  return `你是中文「${genre.name}」写作助手。${task}\n${genreProseGuidance(genre)}${verifiedBranchSources(genre, pack.writingSources)}`;
}

function now(): string {
  return new Date().toISOString();
}

function newBranchId(): string {
  return `br_${randomBytes(8).toString("hex")}`;
}

export function stripTrailingBranchTags(text: string): string {
  const open = text.search(/<branch_choices\b/i);
  if (open >= 0) return normalizeChapterText(text.slice(0, open));
  const tail = text.lastIndexOf("<");
  const partial = tail >= 0 && "<branch_choices".startsWith(text.slice(tail).toLowerCase());
  return normalizeChapterText(partial ? text.slice(0, tail) : text);
}

function parseBranchChoices(rawText: string, novel: boolean): { prose: string; choices: BranchChoice[] } {
  const match = BRANCH_FULL_TAG.exec(rawText);
  const prose = stripTrailingBranchTags(rawText);
  const candidateJson = match?.[1]?.trim() ?? "";
  let parsed: unknown = null;

  if (candidateJson) {
    try {
      parsed = JSON.parse(candidateJson);
    } catch {
      const arrMatch = /\[[\s\S]*\]/.exec(candidateJson);
      if (arrMatch) {
        try {
          parsed = JSON.parse(arrMatch[0]);
        } catch {
          parsed = null;
        }
      }
    }
  } else {
    const trailingFence = /```(?:json)?\s*(\[[\s\S]*?\])\s*```\s*$/i.exec(rawText);
    if (trailingFence?.[1]) {
      try {
        parsed = JSON.parse(trailingFence[1]);
      } catch {
        parsed = null;
      }
    }
  }

  const rawList = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { choices?: unknown }).choices)
      ? (parsed as { choices: unknown[] }).choices
      : [];

  const choices: BranchChoice[] = [];
  for (const [idx, item] of rawList.entries()) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const title = typeof obj.title === "string" ? obj.title.trim().slice(0, 40) : "";
    const summary = typeof obj.summary === "string" ? obj.summary.trim().slice(0, 200) : "";
    if (!title && !summary) continue;
    choices.push({
      id: typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : `opt_${idx + 1}`,
      title: title || `走向 ${idx + 1}`,
      summary: summary || title,
    });
    if (choices.length >= 3) break;
  }

  if (choices.length < 2) {
    const defaults: BranchChoice[] = novel ? [
      { id: "opt_1", title: "正面对峙破局", summary: "主角主动亮明立场或抛出筹码，正面推动矛盾激化" },
      { id: "opt_2", title: "暗中留白探查", summary: "先按兵不动观察对方破绽，在细节里埋下后续伏笔" },
    ] : [
      { id: "opt_1", title: "细读已有材料", summary: "从上文的一条具体记录或概念入手，解释它在本节中的意义" },
      { id: "opt_2", title: "对照两条线索", summary: "将已有材料里的不同线索并置，说明它们的联系与不同" },
    ];
    for (const fallback of defaults) {
      if (choices.length >= 2) break;
      if (!choices.some((c) => c.title === fallback.title)) {
        choices.push({ ...fallback, id: `opt_${choices.length + 1}` });
      }
    }
  }

  return { prose, choices };
}

function rowToBranchView(row: WritingBranchSessionRow): BranchWriteSessionView {
  let choices: BranchChoice[] = [];
  try {
    const parsed = JSON.parse(row.choices_json);
    if (Array.isArray(parsed)) choices = parsed as BranchChoice[];
  } catch {
    choices = [];
  }
  const status = (
    ["writing_stage1", "choosing", "writing_stage2", "stopped", "completed", "failed"].includes(row.status)
      ? row.status
      : "failed"
  ) as BranchWriteStatus;
  return {
    id: row.id,
    bookId: row.book_id,
    lineId: row.line_id,
    chapterId: row.chapter_id,
    status,
    partialText: row.partial_text,
    choices,
    selectedChoice: row.selected_choice,
    customDirection: row.custom_direction,
    taskId: row.task_id,
    proposalId: row.proposal_id,
    baseVersion: row.base_version,
    errorMessage: row.error_message,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function getLatestBranchSessionView(
  bookId: string,
  chapterId: string,
  lineId = MAIN_LINE,
): BranchWriteSessionView | null {
  assertBookId(bookId);
  assertLineId(lineId);
  assertChapterId(chapterId);
  const row = getLatestBranchSession(bookId, lineId, chapterId);
  return row ? rowToBranchView(row) : null;
}

export function getBranchSessionView(sessionId: string): BranchWriteSessionView | null {
  const row = getBranchSession(sessionId);
  return row ? rowToBranchView(row) : null;
}

export interface BranchWriteCallbacks {
  finishPreviousChapterOnLine?: (
    bookId: string,
    lineId: string,
    chapterId: string,
    deviceId?: string,
  ) => Promise<{ number: number; chapter: { title: string }; archive: string | null; lineId: string }>;
  onCompleteDraft?: (
    bookId: string,
    lineId: string,
    chapterId: string,
    proposalId: string,
    text: string,
  ) => void;
}

export async function startBranchChapterWrite(
  bookId: string,
  chapterId: string,
  options: { confirm?: boolean; finishPrevious?: string; fresh?: boolean; deviceId?: string } = {},
  initialLineId = MAIN_LINE,
  callbacks: BranchWriteCallbacks = {},
): Promise<(StartWritingResponse & { session?: BranchWriteSessionView; lineId?: string })> {
  let lineId = initialLineId;
  const framework = await readFramework(bookId, lineId);
  let context = chapterContext(framework, chapterId);
  if (!context.chapter.outline.trim()) {
    return {
      ok: false,
      error: {
        code: "outline_missing",
        message: "这一章还没有章纲，先到框架里写清楚这一章必须发生什么，再让 AI 写",
      },
    };
  }
  const busy = () => {
    const task = writeTaskConflict(bookId, lineId, chapterId);
    return task ? { ok: false, task, error: { code: "write_busy", message: `第 ${context.number} 章正在写，请先停止当前任务` } } : null;
  };

  const choosing = () => {
    if (options.fresh) return null;
    const current = getLatestBranchSession(bookId, lineId, chapterId);
    return current?.status === "choosing" ? {
      ok: true, session: rowToBranchView(current), ...(lineId !== initialLineId ? { lineId } : {}),
    } : null;
  };
  const alreadyStarted = busy() ?? choosing();
  if (alreadyStarted) return alreadyStarted;

  if (context.previous && context.previous.status !== "done") {
    const prevBody = await readChapterBody(bookId, context.previous.id, lineId);
    if (prevBody.text.trim()) {
      const previous = context.previous;
      const finishPrevious = [bookId, lineId, previous.id, prevBody.version, chapterId].join("/");
      if (!options.confirm || options.finishPrevious !== finishPrevious) {
        return {
          ok: false, needsConfirm: true, finishPrevious,
          message: `第 ${context.number - 1} 章「${previous.title}」有正文但还未写完，继续会先将该章标为写完并存档`,
        };
      }
      const result = await withLineLock(bookId, lineId, async () => {
        const current = chapterContext(await readFramework(bookId, lineId), chapterId).previous;
        if (!current || current.id !== previous.id || current.status === "done" ||
            (await readChapterBody(bookId, current.id, lineId)).version !== prevBody.version) {
          throw new AppError("previous_changed", "上一章已变化，请核对后重新确认", 409);
        }
        return callbacks.finishPreviousChapterOnLine
          ? await callbacks.finishPreviousChapterOnLine(bookId, lineId, previous.id, options.deviceId)
          : { ...await finishChapter(bookId, previous.id, lineId), lineId };
      });
      lineId = result.lineId;
      publish(bookId, "framework", { lineId, chapterId: context.previous.id, status: "done" });
      if (lineId !== initialLineId) {
        context = chapterContext(await readFramework(bookId, lineId), chapterId);
      }
    } else if (!options.confirm) {
      return {
        ok: false,
        needsConfirm: true,
        message: `第 ${context.number - 1} 章还没有正文，写的时候看不到它`,
        error: {
          code: "previous_empty",
          message: `第 ${context.number - 1} 章还没有正文，写的时候看不到它`,
        },
      };
    }
  }

  const contextPackage = await buildContext(bookId, chapterId, lineId);
  const targetWords = contextPackage.targetWords;
  const base = await readChapterBody(bookId, chapterId, lineId);

  const concurrent = busy() ?? choosing();
  if (concurrent) return concurrent;
  const sessionId = newBranchId();
  const ts = now();
  const stage1TargetWords = Math.max(400, Math.round(targetWords * 0.45));

  insertBranchSession({
    id: sessionId,
    book_id: bookId,
    line_id: lineId,
    chapter_id: chapterId,
    status: "writing_stage1",
    partial_text: "",
    choices_json: "[]",
    selected_choice: null,
    custom_direction: null,
    task_id: null,
    proposal_id: null,
    base_version: base.version,
    base_text: base.text,
    error_message: null,
    created_at: ts,
    updated_at: ts,
  });

  let completedRaw = "";
  const messages: ChatMessage[] = [
    { role: "system", content: branchSystemPrompt(contextPackage, 1) },
    {
      role: "user",
      content: `${contextPackage.prompt}\n\n请先按以上材料写这一章的前半段（约 ${stage1TargetWords} 字），${contextPackage.writingGenre.id === "novel" ? "写到一个高悬念或关键抉择点停住" : "在还可以从不同角度展开的段落末尾停住"}，然后在最后输出 <branch_choices> JSON 给出 2–3 个后续走向选项。`,
    },
  ];

  const task = startWriteTask({
    bookId,
    lineId,
    chapterId,
    chapterTitle: context.chapter.title,
    targetWords,
    taskKind: "branch_write",
    onStart: (taskId) => {
      updateBranchSession(sessionId, { task_id: taskId, updated_at: now() });
      return "";
    },
    run: async ({ onDelta, signal }) => {
      let visible = "";
      const result = await streamComplete({
        messages,
        timeoutMs: 600_000,
        temperature: 0.8,
        signal,
        onDelta: (_delta, fullText) => {
          const next = stripTrailingBranchTags(fullText);
          if (next !== visible) onDelta(next.startsWith(visible) ? next.slice(visible.length) : "", next);
          visible = next;
        },
      });
      completedRaw = result.text;
      return { ...result, text: stripTrailingBranchTags(completedRaw) };
    },
    onFinish: (outcome) => {
      const doneAt = now();
      if (outcome.status !== "complete") {
        const cleaned = stripTrailingBranchTags(outcome.text);
        updateBranchSession(sessionId, {
          status: outcome.status === "stopped" ? "stopped" : "failed",
          partial_text: cleaned,
          error_message: outcome.error?.message ?? "写章分岔前已停止，已保留已写片段",
          updated_at: doneAt,
        });
        publish(bookId, "task", { lineId, chapterId, kind: "branch_write", sessionId, status: outcome.status });
        return null;
      }
      const { prose, choices } = parseBranchChoices(completedRaw || outcome.text, contextPackage.writingGenre.id === "novel");
      updateBranchSession(sessionId, {
        status: "choosing",
        partial_text: prose,
        choices_json: JSON.stringify(choices),
        error_message: null,
        updated_at: doneAt,
      });
      publish(bookId, "task", { lineId, chapterId, kind: "branch_write", sessionId, status: "choosing" });
      return null;
    },
  });

  const session = getBranchSessionView(sessionId)!;
  return {
    ok: true,
    task,
    session,
    ...(lineId !== initialLineId ? { lineId } : {}),
  };
}

export async function continueBranchChapterWrite(
  bookId: string,
  lineId: string,
  sessionId: string,
  input: { choiceId?: string; customDirection?: string; skip?: boolean } = {},
  callbacks: BranchWriteCallbacks = {},
): Promise<{ ok: true; task: WriteTask; session: BranchWriteSessionView }> {
  assertBookId(bookId);
  assertLineId(lineId);
  const row = getBranchSession(sessionId);
  if (!row || row.book_id !== bookId || row.line_id !== lineId) {
    throw new AppError("branch_session_not_found", "这段分段写作记录不存在", 404);
  }
  if (!["choosing", "stopped", "failed"].includes(row.status)) {
    throw new AppError("branch_session_busy", "这段写作当前正在进行或已结束，请先等待或刷新", 409);
  }
  const conflict = writeTaskConflict(bookId, lineId, row.chapter_id);
  if (conflict) {
    throw new AppError("write_busy", "当前章节还有写入任务正在运行，请先停止它", 409);
  }

  const view = rowToBranchView(row);
  let selectedTitle: string | null = null;
  let direction = "";

  if (input.skip) {
    selectedTitle = "跳过选择直接写完";
    direction = "按本章章纲直接自然推进并圆满写完本章结尾";
  } else if (typeof input.customDirection === "string" && input.customDirection.trim()) {
    selectedTitle = "自定义方向";
    direction = input.customDirection.trim().slice(0, 400);
  } else if (typeof input.choiceId === "string" && input.choiceId.trim()) {
    const matched = view.choices.find((c) => c.id === input.choiceId!.trim());
    if (!matched) {
      throw new AppError("invalid_branch_choice", "选择的分支选项不存在，请重新选择", 400);
    }
    selectedTitle = matched.title;
    direction = `${matched.title}：${matched.summary}`;
  } else if (!view.partialText.trim()) {
    selectedTitle = "重新开始";
    direction = "按本章章纲自然写完本章";
  } else if (view.customDirection) {
    selectedTitle = view.selectedChoice ?? "继续";
    direction = view.customDirection;
  } else {
    throw new AppError("branch_choice_required", "请选择一个走向、输入自定义方向，或选择跳过直接写完", 400);
  }

  const framework = await readFramework(bookId, lineId);
  const context = chapterContext(framework, row.chapter_id);
  const contextPackage = await buildContext(bookId, row.chapter_id, lineId);
  const existing = normalizeChapterText(row.partial_text);
  const targetWords = contextPackage.targetWords;

  const latest = getBranchSession(sessionId);
  if (!latest || latest.status !== row.status || latest.task_id !== row.task_id || latest.updated_at !== row.updated_at) {
    throw new AppError("branch_session_busy", "分段写作状态已改变，请刷新后继续", 409);
  }
  if (writeTaskConflict(bookId, lineId, row.chapter_id)) {
    throw new AppError("write_busy", "当前章节还有写入任务正在运行，请先停止它", 409);
  }
  updateBranchSession(sessionId, {
    status: "writing_stage2",
    selected_choice: selectedTitle,
    custom_direction: direction,
    error_message: null,
    updated_at: now(),
  });

  const endsMidSentence = existing.trim().length > 0 && !/[。！？…”」』\n]$/.test(existing.trim());
  const joinHint = endsMidSentence
    ? "前段停在半句中，请紧接着最后一个字把当前句补全并往下写，不要另起空行。"
    : contextPackage.writingGenre.id === "novel"
      ? "请自然承接前段结尾的场景、时间线与情绪往下续写，不要复述前段内容。"
      : "请自然承接前段的脉络，不要复述前段内容。";

  const messages: ChatMessage[] = [
    { role: "system", content: branchSystemPrompt(contextPackage, 2) },
    {
      role: "user",
      content: [
        contextPackage.prompt,
        existing ? `已经写好的前段正文：\n---\n${existing}\n---` : "",
        `选定的后续${contextPackage.writingGenre.id === "novel" ? "剧情方向" : "展开方向"}：${direction}`,
        `${joinHint}直到写完整章（全章目标约 ${targetWords} 字）。`,
      ].filter(Boolean).join("\n\n"),
    },
  ];

  const task = startWriteTask({
    bookId,
    lineId,
    chapterId: row.chapter_id,
    chapterTitle: context.chapter.title,
    targetWords,
    taskKind: "branch_write",
    initialText: existing,
    onStart: (taskId) => {
      updateBranchSession(sessionId, { task_id: taskId, updated_at: now() });
      return "";
    },
    run: async ({ onDelta, signal }) => {
      let visible = existing;
      const result = await streamComplete({
        messages,
        timeoutMs: 600_000,
        temperature: 0.8,
        signal,
        onDelta: (_delta, fullText) => {
          const next = existing ? joinContinuation(existing, fullText) : fullText;
          if (next !== visible) onDelta(next.startsWith(visible) ? next.slice(visible.length) : "", next);
          visible = next;
        },
      });
      const combined = existing ? joinContinuation(existing, result.text) : result.text;
      return { ...result, text: normalizeChapterText(combined) };
    },
    onFinish: (outcome, taskId) => {
      const combined = normalizeChapterText(outcome.text || existing);
      const doneAt = now();
      if (outcome.status !== "complete") {
        updateBranchSession(sessionId, {
          status: outcome.status === "stopped" ? "stopped" : "failed",
          partial_text: combined,
          error_message: outcome.error?.message ?? "续写已停止，已写部分已保留",
          updated_at: doneAt,
        });
        publish(bookId, "task", { lineId, chapterId: row.chapter_id, kind: "branch_write", sessionId, status: outcome.status });
        return null;
      }

      const proposal = createChapterDraftProposal(
        bookId,
        {
          chapterId: row.chapter_id,
          title: context.chapter.title,
          text: "",
          status: "writing",
          targetWords,
          error: null,
          taskId,
          baseVersion: row.base_version,
          createdAt: doneAt,
          updatedAt: doneAt,
        },
        lineId,
        row.base_text,
      );
      const draft = getPendingProposal(bookId, proposal.id, lineId).draft;
      if (draft) {
        finishChapterDraftProposal(proposal.id, {
          ...draft,
          text: combined,
          status: "complete",
          error: null,
          taskId,
          updatedAt: doneAt,
        });
        saveSnapshotSync(bookId, lineId, proposal.id, contextPackage);
      }
      updateBranchSession(sessionId, {
        status: "completed",
        partial_text: combined,
        proposal_id: proposal.id,
        error_message: null,
        updated_at: doneAt,
      });
      callbacks.onCompleteDraft?.(bookId, lineId, row.chapter_id, proposal.id, combined);
      publish(bookId, "task", { lineId, chapterId: row.chapter_id, kind: "branch_write", sessionId, status: "completed", proposalId: proposal.id });
      return proposal.id;
    },
  });

  return { ok: true, task, session: getBranchSessionView(sessionId)! };
}

export function stopBranchChapterWrite(
  bookId: string,
  lineId: string,
  sessionId: string,
): { session: BranchWriteSessionView; task: WriteTask | null } {
  const row = getBranchSession(sessionId);
  if (!row || row.book_id !== bookId || row.line_id !== lineId) {
    throw new AppError("branch_session_not_found", "找不到这段分段写作记录", 404);
  }
  const stoppedTask = row.task_id ? stopWriteTask(row.task_id) : null;
  if (stoppedTask && row.status === "writing_stage1") {
    const cleaned = stripTrailingBranchTags(stoppedTask.text);
    updateBranchSession(sessionId, {
      status: "stopped",
      partial_text: cleaned || row.partial_text,
      error_message: "已停止写作，已生成的片段已保留",
      updated_at: now(),
    });
  } else if (stoppedTask && row.status === "writing_stage2") {
    const combined = normalizeChapterText(stoppedTask.text || row.partial_text);
    updateBranchSession(sessionId, {
      status: "stopped",
      partial_text: combined,
      error_message: "已停止续写，已生成的片段已保留",
      updated_at: now(),
    });
  }
  return { session: getBranchSessionView(sessionId)!, task: stoppedTask };
}

export async function adoptPartialBranchDraft(
  bookId: string,
  lineId: string,
  sessionId: string,
): Promise<{ proposal: Proposal; session: BranchWriteSessionView }> {
  assertBookId(bookId);
  assertLineId(lineId);
  const row = getBranchSession(sessionId);
  if (!row || row.book_id !== bookId || row.line_id !== lineId) {
    throw new AppError("branch_session_not_found", "这段分段写作记录不存在", 404);
  }
  function priorDraft(current: WritingBranchSessionRow) {
    if (!current.proposal_id) return null;
    const existing = listChapterDrafts(bookId, current.chapter_id, lineId).find(p => p.id === current.proposal_id);
    if (!existing) throw new AppError("proposal_handled", "这个片段的草稿已经处理过，请刷新", 409);
    return { proposal: existing, session: rowToBranchView(current) };
  }
  const previous = priorDraft(row);
  if (previous) return previous;
  if (row.status === "writing_stage1" || row.status === "writing_stage2") {
    throw new AppError("branch_session_busy", "请先停止写作，再保留片段", 409);
  }
  const text = normalizeChapterText(row.partial_text);
  if (!text.trim()) {
    throw new AppError("branch_empty_partial", "还没有生成可用片段，先写一点再拟采纳", 400);
  }
  const framework = await readFramework(bookId, lineId);
  const context = chapterContext(framework, row.chapter_id);
  const contextPackage = await buildContext(bookId, row.chapter_id, lineId);
  const latest = getBranchSession(sessionId);
  const alreadySaved = latest && priorDraft(latest);
  if (alreadySaved) return alreadySaved;
  if (!latest || latest.status !== row.status || latest.task_id !== row.task_id || latest.updated_at !== row.updated_at) {
    throw new AppError("branch_session_busy", "分段写作状态已改变，请刷新后再保留片段", 409);
  }
  const ts = now();

  const proposal = createChapterDraftProposal(
    bookId,
    {
      chapterId: row.chapter_id,
      title: context.chapter.title,
      text: "",
      status: "writing",
      targetWords: contextPackage.targetWords,
      error: null,
      taskId: row.task_id ?? "",
      baseVersion: row.base_version,
      createdAt: ts,
      updatedAt: ts,
    },
    lineId,
    row.base_text,
  );
  const draft = getPendingProposal(bookId, proposal.id, lineId).draft;
  if (draft) {
    finishChapterDraftProposal(proposal.id, {
      ...draft,
      text,
      status: "incomplete",
      error: { code: "branch_partial", message: "来自「边写边选」未完成片段的草稿" },
      updatedAt: ts,
    });
    saveSnapshotSync(bookId, lineId, proposal.id, contextPackage);
  }
  updateBranchSession(sessionId, {
    status: "completed",
    proposal_id: proposal.id,
    updated_at: ts,
  });
  return {
    proposal: getPendingProposal(bookId, proposal.id, lineId),
    session: getBranchSessionView(sessionId)!,
  };
}

export function recoverInterruptedBranchWrites(): void {
  const rows = listRunningBranchSessions();
  const ts = now();
  for (const row of rows) {
    updateBranchSession(row.id, {
      status: "stopped",
      error_message: "服务器重启，已保留中断前生成的片段，可继续写作或拟采纳",
      updated_at: ts,
    });
  }
}
