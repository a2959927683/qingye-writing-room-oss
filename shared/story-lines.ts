export interface StoryLine {
  id: string;
  bookId: string;
  name: string;
  sourceLineId: string | null;
  sourceCommit: string | null;
  forkChapterId: string | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface StoryLineSummary extends StoryLine {
  doneChapterCount: number;
  isOfficial?: boolean;
}

export type LineLifecycleAction = "opened" | "renamed" | "deleted";

export interface ForkedObject {
  kind: "manuscript" | "lore" | "framework" | "book_settings";
  id: string;

  path: string;

  baseVersion: string | null;

  forkedVersion: string | null;
}

export type LineStayStatus = "checking" | "files_written" | "memory_done" | "done" | "conflict";
export type LineDeleteStatus = "deleting" | "archived" | "marked" | "done";

export interface ChapterSaveMutation {
  targetLineId: string;
  editSessionId: string;
  clientMutationId: string;
  baseVersion: string;
  text: string;
}

export interface ChapterEditDeparture {
  chapterId: string;
  targetLineId: string;
  editSessionId: string;
  clientMutationId: string;
  version: string;
}
