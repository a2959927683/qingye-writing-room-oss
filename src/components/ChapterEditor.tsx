import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { EditorContent, useEditor, type Editor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { Extension, type JSONContent } from "@tiptap/core";
import { Fragment, Slice } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";

type SelectionHighlightRange = { from: number; to: number } | null;
const selectionHighlightKey = new PluginKey<SelectionHighlightRange>("selectionHighlight");
const selectionHoldHighlightName = "tiptap-selection-hold";

function buildDomRangeFromPm(view: EditorView, from: number, to: number): Range | null {
  try {
    const maxPos = view.state.doc.content.size;
    const safeFrom = Math.max(0, Math.min(maxPos, from));
    const safeTo = Math.max(0, Math.min(maxPos, to));
    if (safeFrom >= safeTo) return null;
    const start = view.domAtPos(safeFrom);
    const end = view.domAtPos(safeTo);
    const range = view.dom.ownerDocument.createRange();
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset);
    return range;
  } catch {
    return null;
  }
}

export interface SelectionRectMetrics {
  top: number;
  bottom: number;
  left: number;
  right: number;
  topCenterX: number;
  bottomCenterX: number;
}

function measureSelectionRect(view: EditorView, from: number, to: number): SelectionRectMetrics | null {
  const domSel = view.dom.ownerDocument.getSelection();
  const domRange =
    domSel && domSel.rangeCount > 0 && view.dom.contains(domSel.getRangeAt(0).commonAncestorContainer)
      ? domSel.getRangeAt(0)
      : buildDomRangeFromPm(view, from, to);

  if (domRange) {
    const full = domRange.getBoundingClientRect();
    const rects = Array.from(domRange.getClientRects()).filter((rect) => rect.width > 0 && rect.height > 0);
    if (rects.length > 0 && (full.width > 0 || full.height > 0)) {
      const first = rects[0]!;
      const last = rects[rects.length - 1]!;
      return {
        top: full.top,
        bottom: full.bottom,
        left: full.left,
        right: full.right,
        topCenterX: (first.left + first.right) / 2,
        bottomCenterX: (last.left + last.right) / 2,
      };
    }
  }

  try {
    const startCoords = view.coordsAtPos(from);
    const endCoords = view.coordsAtPos(to);
    const left = Math.min(startCoords.left, endCoords.left);
    const right = Math.max(startCoords.right, endCoords.right);
    return {
      top: Math.min(startCoords.top, endCoords.top),
      bottom: Math.max(startCoords.bottom, endCoords.bottom),
      left,
      right,
      topCenterX: (left + right) / 2,
      bottomCenterX: (left + right) / 2,
    };
  } catch {
    return null;
  }
}

const SelectionHighlightExtension = Extension.create({
  name: "selectionHighlight",
  addProseMirrorPlugins() {
    return [
      new Plugin<SelectionHighlightRange>({
        key: selectionHighlightKey,
        state: {
          init: () => null,
          apply(tr, prev) {
            const next = tr.getMeta(selectionHighlightKey) as SelectionHighlightRange | undefined;
            if (next !== undefined) return next;
            if (!prev || !tr.docChanged) return prev;
            const from = tr.mapping.map(prev.from, 1);
            const to = tr.mapping.map(prev.to, -1);
            return from < to ? { from, to } : null;
          },
        },
        props: {
          decorations(state) {
            const range = selectionHighlightKey.getState(state);
            if (!range) return null;
            const maxPos = state.doc.content.size;
            const from = Math.max(0, Math.min(maxPos, range.from));
            const to = Math.max(0, Math.min(maxPos, range.to));
            if (from >= to) return null;
            return DecorationSet.create(state.doc, [
              Decoration.inline(from, to, { class: "tiptap-selection-highlight" }),
            ]);
          },
        },
      }),
    ];
  },
});

const StoredParagraphSpacing = Extension.create({
  name: "storedParagraphSpacing",
  addGlobalAttributes() {
    return [{
      types: ["paragraph"],
      attributes: {
        preserveEmpty: { default: false, rendered: false, keepOnSplit: false },
      },
    }];
  },
});

function inlineText(node: JSONContent): string {
  if (typeof node.text === "string") return node.text;
  return node.content?.map(inlineText).join("") ?? "";
}

export function docToText(doc: JSONContent): string {
  const paragraphs: string[] = [];
  let blankCount = 0;
  let hasStoredBlank = false;
  for (const node of doc.content ?? []) {
    if (node.type !== "paragraph") continue;
    const text = inlineText(node);
    if (text === "") {
      blankCount++;
      hasStoredBlank ||= node.attrs?.preserveEmpty === true;
      continue;
    }

    if (paragraphs.length > 0 && blankCount > 0 && !hasStoredBlank) blankCount--;
    for (let index = 0; index < blankCount; index++) paragraphs.push("");
    paragraphs.push(text);
    blankCount = 0;
    hasStoredBlank = false;
  }
  for (let index = 0; index < blankCount; index++) paragraphs.push("");
  return paragraphs.join("\n\n");
}

export function textToDoc(text: string): JSONContent {
  return {
    type: "doc",
    content: text.replace(/\r\n?/g, "\n").split("\n\n").map((paragraph) => ({
      type: "paragraph",
      ...(paragraph ? { content: [{ type: "text", text: paragraph }] } : { attrs: { preserveEmpty: true } }),
    })),
  };
}

export interface EditorSelectionInfo {
  from: number;
  to: number;
  quote: string;
  before: string;
  after: string;
  top: number;
  bottom: number;
  left: number;
  right: number;
  topCenterX?: number;
  bottomCenterX?: number;
  getRect?: () => SelectionRectMetrics | null;
}

const chapterExtensions = [
  StoredParagraphSpacing,
  SelectionHighlightExtension,
  StarterKit.configure({
    blockquote: false,
    bold: false,
    bulletList: false,
    code: false,
    codeBlock: false,
    heading: false,
    horizontalRule: false,
    italic: false,
    link: false,
    listItem: false,
    listKeymap: false,
    orderedList: false,
    strike: false,
    underline: false,
    hardBreak: false,
    trailingNode: false,
  }),
];

interface ChapterEditorProps {
  composingRef?: { current: boolean };
  initialText: string;
  activeSelection?: { from: number; to: number } | null;
  onChange: (text: string) => void;
  onSelectionChange?: (selection: EditorSelectionInfo | null) => void;
}

export const ChapterEditor = memo(function ChapterEditor({
  initialText,
  composingRef,
  activeSelection = null,
  onChange,
  onSelectionChange,
}: ChapterEditorProps): ReactNode {
  const [isEmpty, setIsEmpty] = useState(initialText.length === 0);
  const [editorFocused, setEditorFocused] = useState(false);
  const composing = useRef(false);
  const pointerDownRef = useRef(false);
  const compositionFrame = useRef<number | null>(null);
  const lastEmitted = useRef(initialText);
  const activeSelectionRef = useRef(activeSelection);
  activeSelectionRef.current = activeSelection;
  const onChangeRef = useRef(onChange);
  const onSelectionRef = useRef(onSelectionChange);

  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  useEffect(() => {
    onSelectionRef.current = onSelectionChange;
  }, [onSelectionChange]);

  useEffect(() => () => {
    if (compositionFrame.current !== null) cancelAnimationFrame(compositionFrame.current);
    if (composingRef) composingRef.current = false;
  }, [composingRef]);

  function emitDocument(doc: JSONContent): void {
    const next = docToText(doc);
    if (lastEmitted.current === next) return;
    lastEmitted.current = next;
    setIsEmpty(next.length === 0);
    onChangeRef.current(next);
  }

  const emitSelection = useCallback((current: Editor): void => {
    if (!onSelectionRef.current || composing.current || current.view.composing) return;
    const { from, to } = current.state.selection;
    if (from >= to) {
      onSelectionRef.current(null);
      return;
    }
    const doc = current.state.doc;
    const rawQuote = doc.textBetween(from, to, "\n\n", "");
    if (!rawQuote.trim()) {
      onSelectionRef.current(null);
      return;
    }
    const before = doc.textBetween(Math.max(0, from - 45), from, "\n\n", "").slice(-40);
    const after = doc.textBetween(to, Math.min(doc.content.size, to + 45), "\n\n", "").slice(0, 40);
    const rect = measureSelectionRect(current.view, from, to);
    if (!rect) return;
    onSelectionRef.current({
      from,
      to,
      quote: rawQuote,
      before,
      after,
      top: rect.top,
      bottom: rect.bottom,
      left: rect.left,
      right: rect.right,
      topCenterX: rect.topCenterX,
      bottomCenterX: rect.bottomCenterX,
      getRect: () => (current.isDestroyed ? null : measureSelectionRect(current.view, from, to)),
    });
  }, []);

  const syncHoldHighlight = useCallback(
    (current: Editor, range: { from: number; to: number } | null, focused: boolean) => {
      const registry = globalThis.CSS?.highlights;
      if (!registry || !globalThis.Highlight) return;
      if (focused || !range || range.from >= range.to || current.isDestroyed) {
        registry.delete(selectionHoldHighlightName);
        return;
      }
      const domRange = buildDomRangeFromPm(current.view, range.from, range.to);
      if (!domRange) {
        registry.delete(selectionHoldHighlightName);
        return;
      }
      const mark = new Highlight(domRange);
      mark.priority = 1;
      registry.set(selectionHoldHighlightName, mark);
    },
    [],
  );

  const [initialDoc] = useState(() => textToDoc(initialText));
  const editor = useEditor({
    extensions: chapterExtensions,
    enableInputRules: false,
    enablePasteRules: false,
    shouldRerenderOnTransaction: false,
    content: initialDoc,
    editorProps: {
      attributes: {
        class: "tiptap",
        spellcheck: "false",
        "aria-label": "正文",
      },
      handlePaste(view, event) {
        const plain = event.clipboardData?.getData("text/plain") ?? "";
        if (!plain) return true;
        const { schema, tr } = view.state;
        const paragraphs = plain.replace(/\r\n?/g, "\n").split(/\n+/).map((line) => (
          schema.nodes.paragraph!.create(null, line ? schema.text(line) : null)
        ));
        view.dispatch(tr.replaceSelection(new Slice(Fragment.fromArray(paragraphs), 1, 1)).scrollIntoView());
        return true;
      },
      handleDOMEvents: {
        compositionstart() {
          if (compositionFrame.current !== null) cancelAnimationFrame(compositionFrame.current);
          compositionFrame.current = null;
          composing.current = true;
          if (composingRef) composingRef.current = true;
          return false;
        },
        compositionend(view) {

          compositionFrame.current = requestAnimationFrame(() => {
            compositionFrame.current = null;
            composing.current = false;
            if (composingRef) composingRef.current = false;
            if (!view.isDestroyed) emitDocument(view.state.doc.toJSON() as JSONContent);
          });
          return false;
        },
      },
    },
    onUpdate: ({ editor: current }) => {
      if (!composing.current && !current.view.composing) emitDocument(current.getJSON());
    },
    onSelectionUpdate: ({ editor: current }) => {
      if (!onSelectionRef.current || composing.current || current.view.composing) return;
      const { from, to } = current.state.selection;
      if (from >= to) {
        onSelectionRef.current(null);
        return;
      }
      if (pointerDownRef.current) return;
      emitSelection(current);
    },
  });

  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const dom = editor.view.dom;
    setEditorFocused(editor.isFocused);

    const handlePointerDown = () => {
      pointerDownRef.current = true;
    };
    const handlePointerFinish = () => {
      if (!pointerDownRef.current) return;
      pointerDownRef.current = false;
      window.requestAnimationFrame(() => {
        if (!editor.isDestroyed) emitSelection(editor);
      });
    };
    const handleFocus = () => {
      setEditorFocused(true);
      syncHoldHighlight(editor, activeSelectionRef.current, true);
    };
    const handleBlur = () => {
      setEditorFocused(false);
      syncHoldHighlight(editor, activeSelectionRef.current, false);
    };

    dom.addEventListener("pointerdown", handlePointerDown);
    dom.addEventListener("focus", handleFocus);
    dom.addEventListener("blur", handleBlur);
    window.addEventListener("pointerup", handlePointerFinish);
    window.addEventListener("pointercancel", handlePointerFinish);
    return () => {
      dom.removeEventListener("pointerdown", handlePointerDown);
      dom.removeEventListener("focus", handleFocus);
      dom.removeEventListener("blur", handleBlur);
      window.removeEventListener("pointerup", handlePointerFinish);
      window.removeEventListener("pointercancel", handlePointerFinish);
      globalThis.CSS?.highlights?.delete(selectionHoldHighlightName);
    };
  }, [editor, emitSelection, syncHoldHighlight]);

  const activeFrom = activeSelection?.from ?? null;
  const activeTo = activeSelection?.to ?? null;

  useLayoutEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const range =
      activeFrom !== null && activeTo !== null && activeFrom < activeTo
        ? { from: activeFrom, to: activeTo }
        : null;

    if (globalThis.CSS?.highlights && globalThis.Highlight) {
      syncHoldHighlight(editor, range, editorFocused);
      return;
    }

    const prev = selectionHighlightKey.getState(editor.state) ?? null;
    const same =
      (prev === null && range === null) ||
      (prev !== null && range !== null && prev.from === range.from && prev.to === range.to);
    if (same) return;
    editor.view.dispatch(
      editor.state.tr.setMeta(selectionHighlightKey, range).setMeta("addToHistory", false),
    );
  }, [activeFrom, activeTo, editor, editorFocused, syncHoldHighlight]);

  return (
    <div className="editor-shell">
      {isEmpty ? (
        <div className="editor-placeholder" aria-hidden="true">
          这一章还没有正文。直接在这里动笔，一段一行，段间空一行。
        </div>
      ) : null}
      <EditorContent editor={editor} />
    </div>
  );
});
