import type { ReactNode } from "react";
import { DESKTOP_SHORTCUTS } from "./useDesktopShortcuts";
import "./shortcuts.css";

export function ShortcutsHelpCard(): ReactNode {
  return (
    <section className="glass-strong settings-card shortcuts-card" aria-label="桌面端快捷键说明">
      <header className="shortcuts-card-head">
        <h2 className="section-title">快捷键指南</h2>
        <p className="section-note">
          适用于桌面端键盘操作；中文输入法（IME）组字期间自动退让，不会误触发保存、搜索或关闭动作。
        </p>
      </header>

      <div className="shortcuts-table-wrap">
        <table className="shortcuts-table">
          <thead>
            <tr>
              <th scope="col">功能</th>
              <th scope="col">Windows / Linux</th>
              <th scope="col">macOS</th>
              <th scope="col">适用范围</th>
            </tr>
          </thead>
          <tbody>
            {DESKTOP_SHORTCUTS.map((item) => (
              <tr key={item.id}>
                <td className="shortcuts-cell-label">{item.label}</td>
                <td className="shortcuts-cell-keys">
                  <kbd className="shortcut-kbd">{item.keys}</kbd>
                </td>
                <td className="shortcuts-cell-keys">
                  <kbd className="shortcut-kbd">{item.macKeys}</kbd>
                </td>
                <td className="shortcuts-cell-scope">
                  <span className="chip chip-muted">{item.scope}</span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <ul className="shortcuts-mobile-list" aria-label="快捷键列表">
        {DESKTOP_SHORTCUTS.map((item) => (
          <li key={item.id} className="shortcuts-mobile-item">
            <div className="shortcuts-mobile-top">
              <span className="shortcuts-cell-label">{item.label}</span>
              <span className="chip chip-muted">{item.scope}</span>
            </div>
            <div className="shortcuts-mobile-keys">
              <kbd className="shortcut-kbd">{item.keys}</kbd>
              <span className="meta-text">/</span>
              <kbd className="shortcut-kbd">{item.macKeys}</kbd>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
