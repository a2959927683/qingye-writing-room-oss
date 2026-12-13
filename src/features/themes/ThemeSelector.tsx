import type { CSSProperties, ReactNode } from "react";
import { WarningIcon } from "../../components/icons";
import { useTheme } from "../../context/ThemeContext";
import { THEMES } from "../../lib/theme";
import "./theme-selector.css";

export function ThemeSelector(): ReactNode {
  const { theme, setTheme, storageError } = useTheme();

  return (
    <section className="glass theme-panel stack" aria-labelledby="theme-panel-title">
      <div className="theme-panel-head">
        <div className="stack-xs">

          <h2 className="section-title theme-panel-title" id="theme-panel-title">
            界面主题
          </h2>
          <p className="theme-panel-desc">
            主题只在这台设备上生效。
          </p>
        </div>
      </div>

      {storageError ? (
        <div className="alert alert-warning" role="status">
          <WarningIcon size="lg" className="alert-icon" />
          <span>{storageError}</span>
        </div>
      ) : null}

      <div className="theme-grid" role="group" aria-label="选择界面主题">
        {THEMES.map((option) => {
          const active = option.id === theme;
          return (
            <button
              key={option.id}
              type="button"
              className={`theme-option${active ? " is-active" : ""}`}
              data-theme-option={option.id}
              style={{ "--preview-image": option.preview } as CSSProperties}
              aria-pressed={active}
              onClick={() => setTheme(option.id)}
            >
              <span className="theme-option-head">
                <span className="theme-option-name">{option.name}</span>
                {active ? <span className="theme-option-badge">当前</span> : null}
              </span>
              <span className="theme-option-desc">{option.description}</span>
            </button>
          );
        })}
      </div>
    </section>
  );
}
