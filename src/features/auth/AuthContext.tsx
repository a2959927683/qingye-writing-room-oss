import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { api, errorMessage, jsonBody, resetApiSession, subscribeUnauthorized } from "../../lib/api";
import { clearBookCache } from "../../lib/book-cache";
import { navigate } from "../../lib/router";
import { announceSessionChange, SESSION_CHANGE_KEY } from "./account-storage";
import { closeAllBookEvents } from "../../lib/events";
import { closeDeconstructEvents } from "../deconstruct/deconstruct-events";

export interface AuthUser {
  id: string;
  username: string;
  displayName: string;
  role: "admin" | "member";
  createdAt: string;
}

interface AuthMeResponse {
  authEnabled: boolean;
  user: AuthUser | null;
  hasAnyUser: boolean;
  registrationOpen?: boolean;
  inviteRequired?: boolean;
}

interface AuthContextValue {
  authEnabled: boolean;
  loading: boolean;
  authError: string | null;
  user: AuthUser | null;
  hasAnyUser: boolean;
  registrationOpen: boolean;
  inviteRequired: boolean;
  login: (username: string, password: string) => Promise<void>;
  register: (username: string, password: string, displayName?: string, inviteCode?: string) => Promise<void>;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

function clearSessionState(): void {
  resetApiSession();
  clearBookCache();
  closeAllBookEvents();
  closeDeconstructEvents();
}

export function AuthProvider({ children }: { children: ReactNode }): ReactNode {
  const [authEnabled, setAuthEnabled] = useState(false);
  const [loading, setLoading] = useState(true);
  const [authError, setAuthError] = useState<string | null>(null);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [hasAnyUser, setHasAnyUser] = useState(true);
  const [registrationOpen, setRegistrationOpen] = useState(true);
  const [inviteRequired, setInviteRequired] = useState(false);

  const revision = useRef(0);

  const refresh = useCallback(async () => {
    const version = ++revision.current;
    setAuthError(null);
    setLoading(true);
    try {
      const data = await api<AuthMeResponse>("/api/auth/me", { cache: "no-store" });
      if (version !== revision.current) return;
      setAuthEnabled(Boolean(data.authEnabled));
      setUser(data.user ?? null);
      setHasAnyUser(data.hasAnyUser !== false);
      setRegistrationOpen(data.registrationOpen !== false);
      setInviteRequired(Boolean(data.inviteRequired));
    } catch (caught) {
      if (version === revision.current) setAuthError(errorMessage(caught, "暂时连不上服务器，请稍后重试"));
    } finally {
      if (version === revision.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const reset = () => {
      ++revision.current;
      clearSessionState();
      setAuthEnabled(true);
      setUser(null);
      setLoading(false);
    };

    const onStorage = (event: StorageEvent) => {
      if (event.key !== SESSION_CHANGE_KEY) return;
      reset();
      navigate("/", { replace: true });
      void refresh();
    };
    const unsubscribe = subscribeUnauthorized(reset);
    window.addEventListener("storage", onStorage);
    return () => {
      unsubscribe();
      window.removeEventListener("storage", onStorage);
    };
  }, [refresh]);

  const signedIn = useCallback((account: AuthUser) => {
    ++revision.current;
    clearSessionState();
    setUser(account);
    setHasAnyUser(true);
    setAuthError(null);
    setLoading(false);
    announceSessionChange();
  }, []);

  const login = useCallback(async (username: string, password: string) => {
    const res = await api<{ ok: boolean; user: AuthUser }>("/api/auth/login", {
      method: "POST",
      body: jsonBody({ username, password }),
    });
    signedIn(res.user);
  }, [signedIn]);

  const register = useCallback(
    async (username: string, password: string, displayName?: string, inviteCode?: string) => {
      const res = await api<{ ok: boolean; user: AuthUser }>("/api/auth/register", {
        method: "POST",
        body: jsonBody({ username, password, displayName, inviteCode }),
      });
      signedIn(res.user);
    },
    [signedIn],
  );

  const logout = useCallback(async () => {
    const result = await api<{ ok: boolean }>("/api/auth/logout", { method: "POST" });
    if (!result?.ok) throw new Error("服务器未确认退出");
    clearSessionState();
    setUser(null);
    navigate("/", { replace: true });
    announceSessionChange();
    await refresh();
  }, [refresh]);

  const value = useMemo<AuthContextValue>(
    () => ({
      authEnabled,
      loading,
      authError,
      user,
      hasAnyUser,
      registrationOpen,
      inviteRequired,
      login,
      register,
      logout,
      refresh,
    }),
    [authEnabled, authError, hasAnyUser, inviteRequired, loading, login, logout, refresh, register, registrationOpen, user],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error("useAuth must be used inside AuthProvider");
  }
  return ctx;
}
