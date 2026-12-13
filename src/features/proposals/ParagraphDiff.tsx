import type { ReactNode } from "react";

type Difference = { kind: "same" | "insert" | "delete"; text: string };

function lines(text: string): string[] {
  return text ? text.replace(/\r\n?/g, "\n").split(/\n{2,}/) : [];
}

function compareSmall(before: string[], after: string[]): Difference[] {
  const width = after.length + 1;
  const matches = new Uint32Array((before.length + 1) * width);
  for (let i = before.length - 1; i >= 0; i--) {
    for (let j = after.length - 1; j >= 0; j--) {
      const n = i * width + j;
      matches[n] = before[i] === after[j]
        ? 1 + matches[n + width + 1]!
        : Math.max(matches[n + width]!, matches[n + 1]!);
    }
  }
  const result: Difference[] = [];
  let i = 0;
  let j = 0;
  while (i < before.length || j < after.length) {
    if (i < before.length && j < after.length && before[i] === after[j]) {
      result.push({ kind: "same", text: before[i++]! });
      j++;
    } else if (i < before.length && (j === after.length || matches[(i + 1) * width + j]! >= matches[i * width + j + 1]!)) {
      result.push({ kind: "delete", text: before[i++]! });
    } else {
      result.push({ kind: "insert", text: after[j++]! });
    }
  }
  return result;
}

function compare(before: string, after: string): Difference[] {
  const left = lines(before);
  const right = lines(after);
  let prefix = 0;
  while (prefix < left.length && prefix < right.length && left[prefix] === right[prefix]) prefix++;
  let suffix = 0;
  while (suffix < left.length - prefix && suffix < right.length - prefix &&
    left[left.length - suffix - 1] === right[right.length - suffix - 1]) suffix++;
  const removed = left.slice(prefix, left.length - suffix);
  const added = right.slice(prefix, right.length - suffix);
  const middle = (removed.length + 1) * (added.length + 1) <= 200_000
    ? compareSmall(removed, added)
    : [...removed.map((text): Difference => ({ kind: "delete", text })),
       ...added.map((text): Difference => ({ kind: "insert", text }))];
  return [
    ...left.slice(0, prefix).map((text): Difference => ({ kind: "same", text })),
    ...middle,
    ...left.slice(left.length - suffix).map((text): Difference => ({ kind: "same", text })),
  ];
}

export function ParagraphDiff({ before, after }: { before: string; after: string }): ReactNode {
  const paragraphs = compare(before, after);
  return (
    <div className="proposal-diff">
      {!paragraphs.length ? <p>没有正文。</p> : paragraphs.map(({ kind, text }, index) => (
        <p key={index}>
          {kind === "delete" ? <del><span className="sr-only">删除：</span>{text}</del> :
           kind === "insert" ? <ins><span className="sr-only">新增：</span>{text}</ins> : text}
        </p>
      ))}
    </div>
  );
}
