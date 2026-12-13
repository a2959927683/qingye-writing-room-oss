import { useState } from "react";
import { useToast } from "../../context/Toast";

export function useWritingGuideVisibility(bookId: string) {
  const { showToast } = useToast();
  const guideKey = "qingye.workflow-hidden." + bookId;
  const [guideHidden, setGuideHidden] = useState(() => {
    try { return localStorage.getItem(guideKey) === "1"; } catch { return false; }
  });
  function changeGuideVisibility(hidden: boolean) {
    setGuideHidden(hidden);
    try {
      if (hidden) localStorage.setItem(guideKey, "1");
      else localStorage.removeItem(guideKey);
    } catch {
      showToast("浏览器无法保存显示偏好，本次切换仍然有效。", "info");
    }
  }
  return { guideHidden, changeGuideVisibility };
}
