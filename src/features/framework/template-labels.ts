export interface FrameworkTemplateField {
  id: string;
  label: string;
  type: "text" | "long-text" | "names" | "number";
}

export interface FrameworkTemplateMeta {
  partLabel?: string;
  chapterLabel?: string;
  partFields: FrameworkTemplateField[] | null;
  chapterFields: FrameworkTemplateField[];
  foreshadowingEnabled?: boolean;
  foreshadowingLabel?: string;
  consistencyChecks?: readonly string[];
  auditDimensions?: readonly string[];
}

export interface FrameworkLabels {
  hasParts: boolean;
  partLabel: string;
  chapterLabel: string;
  isDefaultPart: boolean;
  isDefaultChapter: boolean;
  partUnit: string;
  chapterUnit: string;
  outlineUnit: string;
  thisPart: string;
  createPartButton: string;
  editPartButton: string;
  createPartModalTitle: string;
  editPartModalTitle: string;
  addChapterToPartButton: string;
  addChapterButton: string;
  insertBeforeModalTitle: string;
  moveChapterModalTitle: string;
  deleteChapterModalTitle: string;
  insertBeforeAction: string;
  moveOrderAction: string;
  moveUpAction: string;
  moveDownAction: string;
  deleteAction: string;
  editOutlineButton: string;
  saveOutlineButton: string;
  partTitleLabel: string;
  partSummaryLabel: string;
  partClimaxLabel: string;
  chapterTitleLabel: string;
  chapterOutlineLabel: string;
  chapterEmotionLabel: string;
  chapterCharactersLabel: string;
  chapterHookLabel: string;
  formatChapterNumber: (n: number) => string;
  formatChapterCount: (n: number) => string;
  includeChaptersSummary: (n: number) => string;
  moveTargetPartLabel: string;
  placeBeforeLabel: string;
  partEndOption: string;
  removedFromPartLabel: string;
  chooseOtherPartOption: string;
}

export function getFrameworkLabels(template?: FrameworkTemplateMeta | null): FrameworkLabels {
  const hasParts = template?.partFields != null;
  const partLabel = template?.partLabel?.trim() || "部";
  const chapterLabel = template?.chapterLabel?.trim() || "章";
  const isDefaultPart = partLabel === "部";
  const isDefaultChapter = chapterLabel === "章";

  const partFields = template?.partFields ?? [];
  const chapterFields = template?.chapterFields ?? [];
  const findPartField = (id: string) => partFields.find((field) => field.id === id);
  const findChapterField = (id: string) => chapterFields.find((field) => field.id === id);

  const rawPartTitle = findPartField("title")?.label.trim();
  const partTitleLabel = rawPartTitle && rawPartTitle !== "标题" ? rawPartTitle : `${partLabel}标题`;
  const partSummaryLabel = findPartField("summary")?.label.trim() || `本${partLabel}讲什么`;
  const partClimaxLabel = findPartField("climax")?.label.trim() || `本${partLabel}高潮与结尾`;

  const rawChapterTitle = findChapterField("title")?.label.trim();
  const chapterTitleLabel = rawChapterTitle && rawChapterTitle !== "标题"
    ? rawChapterTitle
    : isDefaultChapter ? "章节标题" : `${chapterLabel}标题`;
  const chapterOutlineLabel = findChapterField("outline")?.label.trim() || "必须发生的事";
  const chapterEmotionLabel = findChapterField("emotion")?.label.trim() || `本${chapterLabel}情绪走向`;
  const chapterCharactersLabel = findChapterField("characters")?.label.trim() || "出场人物";
  const chapterHookLabel = findChapterField("hook")?.label.trim() || `${chapterLabel}末钩子`;

  const partUnit = isDefaultPart ? "分部" : partLabel;
  const chapterUnit = isDefaultChapter ? "章节" : chapterLabel;
  const outlineUnit = `${chapterLabel}纲`;

  return {
    hasParts,
    partLabel,
    chapterLabel,
    isDefaultPart,
    isDefaultChapter,
    partUnit,
    chapterUnit,
    outlineUnit,
    thisPart: `本${partLabel}`,
    createPartButton: `新建${partUnit}`,
    editPartButton: `编辑${partUnit}`,
    createPartModalTitle: `新建${partUnit}`,
    editPartModalTitle: `编辑${partUnit}`,
    addChapterToPartButton: `向本${partLabel}加${chapterLabel}`,
    addChapterButton: `添加${chapterUnit}`,
    insertBeforeModalTitle: isDefaultChapter ? "在这一章前插入" : `在这一${chapterLabel}前插入`,
    moveChapterModalTitle: `调整${chapterUnit}顺序`,
    deleteChapterModalTitle: `从目录删除${chapterUnit}`,
    insertBeforeAction: isDefaultChapter ? "在前面插章" : `在前面插${chapterLabel}`,
    moveOrderAction: "调整顺序",
    moveUpAction: isDefaultChapter ? "上移一章" : `上移一${chapterLabel}`,
    moveDownAction: isDefaultChapter ? "下移一章" : `下移一${chapterLabel}`,
    deleteAction: `删除${chapterUnit}`,
    editOutlineButton: `编辑${outlineUnit}`,
    saveOutlineButton: `保存${outlineUnit}`,
    partTitleLabel,
    partSummaryLabel,
    partClimaxLabel,
    chapterTitleLabel,
    chapterOutlineLabel,
    chapterEmotionLabel,
    chapterCharactersLabel,
    chapterHookLabel,
    formatChapterNumber: (n: number) => `第 ${n} ${chapterLabel}`,
    formatChapterCount: (n: number) => `${n} ${chapterLabel}`,
    includeChaptersSummary: (n: number) => `包含哪些${chapterLabel} · ${n} ${chapterLabel}`,
    moveTargetPartLabel: `移到哪一${partLabel}`,
    placeBeforeLabel: isDefaultChapter ? "放在这一章前" : `放在这一${chapterLabel}前`,
    partEndOption: hasParts ? `放到${partLabel}末` : "放到最后",
    removedFromPartLabel: `把移出的${chapterUnit}放到哪一${partLabel}`,
    chooseOtherPartOption: `选择另一${partLabel}`,
  };
}
