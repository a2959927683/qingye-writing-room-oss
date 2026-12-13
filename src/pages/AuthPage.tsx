import { useState, type FormEvent, type KeyboardEvent, type ReactNode } from "react";
import { LeafIcon } from "../components/icons";
import { useAuth } from "../features/auth/AuthContext";
import "./auth.css";

type AuthMode = "login" | "register";

export function AuthPage(): ReactNode {
  const { hasAnyUser, registrationOpen, inviteRequired, login, register } = useAuth();
  const canRegister = !hasAnyUser || registrationOpen;
  const [mode, setMode] = useState<AuthMode>(() => (hasAnyUser ? "login" : "register"));
  const activeMode: AuthMode = canRegister ? mode : "login";
  const [username, setUsername] = useState("");
  const [displayName, setDisplayName] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function switchMode(next: AuthMode): void {
    if (submitting || (next === "register" && !canRegister)) return;
    setShowPassword(false);
    setMode(next);
    setError(null);
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (event.key === "Enter" && (event.nativeEvent.isComposing || event.keyCode === 229)) {
      event.preventDefault();
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (submitting) return;
    setError(null);

    const trimmedUser = username.trim();
    if (trimmedUser.length < 2 || trimmedUser.length > 32) {
      setError("请输入 2 到 32 个字符的账号");
      return;
    }
    if (password.length < 6 || password.length > 128) {
      setError("密码长度需在 6 到 128 位之间");
      return;
    }
    if (activeMode === "register" && password !== confirmPassword) {
      setError("两次输入的密码不一致");
      return;
    }
    if (activeMode === "register" && inviteRequired && !inviteCode.trim()) {
      setError("请填写注册邀请码");
      return;
    }

    setSubmitting(true);
    try {
      if (activeMode === "register") {
        await register(
          trimmedUser,
          password,
          displayName.trim() || undefined,
          inviteCode.trim() || undefined,
        );
      } else {
        await login(trimmedUser, password);
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "操作失败，请稍后重试");
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="auth-shell">
      <main className="auth-card" aria-label={activeMode === "login" ? "登录青野写作室" : "注册青野写作室账号"}>
        <div className="auth-brand">
          <div className="auth-brand-mark" aria-hidden="true">
            <LeafIcon size="lg" />
          </div>
          <h1 className="auth-brand-title">青野 · 长文写作室</h1>
          <p className="auth-brand-sub">把故事种在纸上 · 登录后自动记住会话直接进入</p>
        </div>

        {canRegister ? (
          <div className="auth-tabs" role="tablist" aria-label="登录或注册"
            onKeyDown={(event) => {
              if (submitting || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
              event.preventDefault();
              const next = event.key === "Home" ? "login" : event.key === "End" ? "register"
                : activeMode === "login" ? "register" : "login";
              switchMode(next);
              event.currentTarget.querySelector<HTMLButtonElement>(`#auth-tab-${next}`)?.focus();
            }}>
            <button
              type="button"
              role="tab"
              id="auth-tab-login"
              aria-controls="auth-panel"
              tabIndex={activeMode === "login" ? 0 : -1}
              disabled={submitting}
              aria-selected={activeMode === "login"}
              className={`auth-tab${activeMode === "login" ? " is-active" : ""}`}
              onClick={() => switchMode("login")}
            >
              登录账号
            </button>
            <button
              type="button"
              role="tab"
              id="auth-tab-register"
              aria-controls="auth-panel"
              tabIndex={activeMode === "register" ? 0 : -1}
              disabled={submitting}
              aria-selected={activeMode === "register"}
              className={`auth-tab${activeMode === "register" ? " is-active" : ""}`}
              onClick={() => switchMode("register")}
            >
              注册新账号
            </button>
          </div>
        ) : null}

        {!hasAnyUser && activeMode === "register" ? (
          <div className="auth-first-tip" role="status">
            首次使用：第一个账号将成为管理员。{inviteRequired ? "请先填写站点配置的邀请码。" : "注册完成后会直接进入你的书架。"}
          </div>
        ) : null}

        <form className="auth-form" id="auth-panel" role={canRegister ? "tabpanel" : undefined}
          aria-labelledby={canRegister ? `auth-tab-${activeMode}` : undefined}
          aria-busy={submitting} onSubmit={(e) => void handleSubmit(e)}>
          <div className="auth-field">
            <label className="auth-label" htmlFor="auth-username">
              账号
            </label>
            <input
              id="auth-username"
              className="input"
              type="text"
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              placeholder="2–32 位中文、字母、数字或 _ . -"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              onKeyDown={handleKeyDown}
              disabled={submitting}
              required
            />
          </div>

          {activeMode === "register" ? (
            <div className="auth-field">
              <label className="auth-label" htmlFor="auth-display-name">
                笔名 / 昵称（可选）
              </label>
              <input
                id="auth-display-name"
                className="input"
                type="text"
                autoComplete="nickname"
                maxLength={32}
                placeholder="默认与账号相同"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                onKeyDown={handleKeyDown}
                disabled={submitting}
              />
            </div>
          ) : null}

          {activeMode === "register" && inviteRequired ? (
            <div className="auth-field">
              <label className="auth-label" htmlFor="auth-invite-code">
                邀请码
              </label>
              <input
                id="auth-invite-code"
                className="input"
                type="text"
                autoComplete="off"
                placeholder="输入站点管理员提供的邀请码"
                value={inviteCode}
                onChange={(e) => setInviteCode(e.target.value)}
                onKeyDown={handleKeyDown}
                disabled={submitting}
                required
              />
            </div>
          ) : null}

          <div className="auth-field">
            <label className="auth-label" htmlFor="auth-password">
              密码
            </label>
            <div className="auth-password-wrap">
              <input
                id="auth-password"
                className="input"
                type={showPassword ? "text" : "password"}
                autoComplete={activeMode === "login" ? "current-password" : "new-password"}
                placeholder="至少 6 位密码"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                onKeyDown={handleKeyDown}
                disabled={submitting}
                required
              />
              <button
                type="button"
                className="auth-password-toggle"
                onClick={() => setShowPassword((v) => !v)}
                disabled={submitting}
                aria-pressed={showPassword}
                aria-label={showPassword ? "隐藏密码" : "显示密码"}
              >
                {showPassword ? "隐藏" : "显示"}
              </button>
            </div>
          </div>

          {activeMode === "register" ? (
            <div className="auth-field">
              <label className="auth-label" htmlFor="auth-confirm-password">
                确认密码
              </label>
              <input
                id="auth-confirm-password"
                className="input"
                type={showPassword ? "text" : "password"}
                autoComplete="new-password"
                placeholder="再次输入密码"
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                onKeyDown={handleKeyDown}
                disabled={submitting}
                required
              />
            </div>
          ) : null}

          {error ? (
            <div className="auth-error" role="alert">
              {error}
            </div>
          ) : null}

          <button type="submit" className="btn btn-primary auth-submit" disabled={submitting}>
            {submitting ? "正在处理…" : activeMode === "login" ? "登录并进入写作室" : "注册并直接进入"}
          </button>
        </form>

        <p className="auth-foot">
          {canRegister
            ? "此浏览器会保留登录状态，使用共享设备后请退出登录。"
            : "当前站点已关闭公开注册 · 仅支持已有账号登录"}
        </p>
      </main>
    </div>
  );
}
