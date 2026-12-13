import { useCallback, useEffect, useRef, useState } from "react";
import type { BookSettings } from "../../../shared/types";
import type { BookConfirmMode } from "../../../shared/writing-review";
import { api, errorMessage, jsonBody } from "../../lib/api";

type Notify = (message: string, kind: "success" | "error") => void;

export function useWritingPreferences(bookId: string | undefined, lineId: string, revision: number, notify: Notify) {
  const path = `/api/books/${bookId}/settings?line=${encodeURIComponent(lineId)}`;
  const [settings, setSettings] = useState<BookSettings | null>(null);
  const request = useRef<symbol | null>(null);
  useEffect(() => {
    if (!bookId) return;
    const id = Symbol();
    request.current = id;
    api<{ settings: BookSettings }>(path)
      .then(({ settings }) => { if (request.current === id) setSettings(settings); })
      .catch((error: unknown) => {
        if (request.current === id) notify(errorMessage(error, "写作偏好读取失败"), "error");
      });
    return () => { request.current = null; };
  }, [bookId, path, revision, notify]);

  const updateConfirmMode = useCallback(async (confirmMode: BookConfirmMode) => {
    const id = Symbol();
    request.current = id;
    try {
      const result = await api<{ settings: BookSettings }>(path, {
        method: "PUT", body: jsonBody({ confirmMode }),
      });
      if (id !== request.current) return;
      setSettings(result.settings);
      notify(confirmMode === "auto_with_checkpoint" ? "已切至自动采纳并留存档点" : "已切至先看再采纳", "success");
    } catch (error) {
      if (id === request.current) notify(errorMessage(error, "切换档位失败"), "error");
    }
  }, [path, notify]);

  return {
    confirmMode: settings?.confirmMode ?? "checklist",
    prewriteEnabled: settings?.prewriteEnabled !== false,
    updateConfirmMode,
  };
}
