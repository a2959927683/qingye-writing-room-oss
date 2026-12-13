export interface DesktopShortcutItem {
  readonly id: string;
  readonly keys: string;
  readonly macKeys: string;
  readonly label: string;
  readonly scope: string;
}

export const DESKTOP_SHORTCUTS: readonly DesktopShortcutItem[] = [
  {
    id: "search-replace",
    keys: "Ctrl+K / Ctrl+F",
    macKeys: "⌘K / ⌘F",
    label: "打开全书查找与替换",
    scope: "写作室",
  },
  {
    id: "save-archive",
    keys: "Ctrl+S",
    macKeys: "⌘S",
    label: "新建手动存档快照",
    scope: "写作室",
  },
  {
    id: "stop-or-close",
    keys: "Esc",
    macKeys: "Esc",
    label: "停止当前生成 / 关闭顶层浮层",
    scope: "写作室",
  },
  {
    id: "switch-panel",
    keys: "Alt+1 / Alt+2 / Alt+3",
    macKeys: "⌥1 / ⌥2 / ⌥3",
    label: "切换右侧面板（对话 / 清单 / 批注）",
    scope: "写作室",
  },
  {
    id: "accept-proposal",
    keys: "Ctrl+Enter",
    macKeys: "⌘Enter",
    label: "采纳当前待审批提案（焦点在清单/审批区时）",
    scope: "待审批清单",
  },
] as const;

export function shouldIgnoreShortcutEvent(
  event: { isComposing?: boolean; keyCode?: number },
  composing = false,
): boolean {
  return Boolean(composing || event.isComposing || event.keyCode === 229);
}
