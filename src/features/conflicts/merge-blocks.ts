
export type MergeBlockKind = "unchanged" | "conflict";
export type MergeChoiceKind = "local" | "remote" | "custom";

export interface MergeBlock {
  id: string;
  kind: MergeBlockKind;
  localText: string;
  remoteText: string;
  localParagraphs: string[];
  remoteParagraphs: string[];
}

export interface MergeBlockChoice {
  mode: MergeChoiceKind;
  customText?: string;
}

export type MergeChoiceEntry = MergeChoiceKind | MergeBlockChoice;
export type MergeChoices = Record<string, MergeChoiceEntry>;

export function normalizeMergeChoice(entry: MergeChoiceEntry | undefined): MergeBlockChoice {
  if (!entry) return { mode: "local" };
  if (typeof entry === "string") return { mode: entry };
  return entry;
}

export function buildMergeBlocks(localText: string, remoteText: string): MergeBlock[] {
  // Keep the separator with each raw line. Indentation, whitespace-only lines,
  // terminal newlines and the absence of a final separator are all content.
  const left = localText.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const right = remoteText.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  if (left.length === 0 && right.length === 0) return [];

  let prefix = 0;
  while (prefix < left.length && prefix < right.length && left[prefix] === right[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < left.length - prefix &&
    suffix < right.length - prefix &&
    left[left.length - 1 - suffix] === right[right.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const blocks: MergeBlock[] = [];
  let seq = 0;
  const pushUnchanged = (paragraph: string): void => {
    blocks.push({
      id: `block-${seq++}`,
      kind: "unchanged",
      localText: paragraph,
      remoteText: paragraph,
      localParagraphs: [paragraph],
      remoteParagraphs: [paragraph],
    });
  };
  const pushConflict = (localParagraphs: string[], remoteParagraphs: string[]): void => {
    blocks.push({
      id: `block-${seq++}`,
      kind: "conflict",
      localText: localParagraphs.join(""),
      remoteText: remoteParagraphs.join(""),
      localParagraphs,
      remoteParagraphs,
    });
  };

  for (let i = 0; i < prefix; i += 1) {
    pushUnchanged(left[i]!);
  }

  const midLeft = left.slice(prefix, left.length - suffix);
  const midRight = right.slice(prefix, right.length - suffix);

  type DiffOp = { kind: "same" | "delete" | "insert"; text: string };
  const ops: DiffOp[] = [];

  if ((midLeft.length + 1) * (midRight.length + 1) <= 160_000) {
    const width = midRight.length + 1;
    const dp = new Uint32Array((midLeft.length + 1) * width);
    for (let i = midLeft.length - 1; i >= 0; i -= 1) {
      for (let j = midRight.length - 1; j >= 0; j -= 1) {
        const idx = i * width + j;
        dp[idx] =
          midLeft[i] === midRight[j]
            ? 1 + dp[idx + width + 1]!
            : Math.max(dp[idx + width]!, dp[idx + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < midLeft.length || j < midRight.length) {
      if (i < midLeft.length && j < midRight.length && midLeft[i] === midRight[j]) {
        ops.push({ kind: "same", text: midLeft[i]! });
        i += 1;
        j += 1;
      } else if (
        i < midLeft.length &&
        (j === midRight.length || dp[(i + 1) * width + j]! >= dp[i * width + j + 1]!)
      ) {
        ops.push({ kind: "delete", text: midLeft[i]! });
        i += 1;
      } else {
        ops.push({ kind: "insert", text: midRight[j]! });
        j += 1;
      }
    }
  } else {
    for (const text of midLeft) ops.push({ kind: "delete", text });
    for (const text of midRight) ops.push({ kind: "insert", text });
  }

  let cursor = 0;
  while (cursor < ops.length) {
    const op = ops[cursor]!;
    if (op.kind === "same") {
      pushUnchanged(op.text);
      cursor += 1;
      continue;
    }
    const localChunk: string[] = [];
    const remoteChunk: string[] = [];
    while (cursor < ops.length && ops[cursor]!.kind !== "same") {
      const cur = ops[cursor]!;
      if (cur.kind === "delete") localChunk.push(cur.text);
      else remoteChunk.push(cur.text);
      cursor += 1;
    }
    if (localChunk.length > 0 || remoteChunk.length > 0) {
      pushConflict(localChunk, remoteChunk);
    }
  }

  for (let i = left.length - suffix; i < left.length; i += 1) {
    pushUnchanged(left[i]!);
  }

  return blocks;
}

export function assembleMergedText(
  blocks: readonly MergeBlock[],
  choices: MergeChoices,
): string {
  const segments: string[] = [];
  for (const block of blocks) {
    let text: string;
    if (block.kind === "unchanged") {
      text = block.localText;
    } else {
      const choice = normalizeMergeChoice(choices[block.id]);
      if (choice.mode === "remote") {
        text = block.remoteText;
      } else if (choice.mode === "custom") {
        text = choice.customText ?? "";
      } else {
        text = block.localText;
      }
    }
    segments.push(text);
  }
  return segments.join("");
}

// Never infer the user's choice by comparing two reconstructed strings.
export function mergeSelection(
  local: string, remote: string, blocks: readonly MergeBlock[], choices: MergeChoices,
  selectedSide: "local" | "remote", manual: string | null,
): { intent: MergeChoiceKind; text: string } {
  if (manual !== null) return { intent: "custom", text: manual };
  const modes = new Set(blocks.filter(b => b.kind === "conflict").map(b => normalizeMergeChoice(choices[b.id]).mode));
  const intent = modes.size === 0 ? selectedSide : modes.size === 1 ? [...modes][0]! : "custom";
  return { intent, text: intent === "local" ? local : intent === "remote" ? remote : assembleMergedText(blocks, choices) };
}
