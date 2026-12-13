const parallaxMedia = "(prefers-reduced-motion: no-preference) and (any-hover: hover) and (any-pointer: fine)";

export function startSpaceParallax(): (() => void) | undefined {
  const root = document.documentElement;
  const limit = Number.parseFloat(getComputedStyle(root).getPropertyValue("--space-parallax-limit"));
  if (!Number.isFinite(limit) || limit <= 0) return;

  const media = window.matchMedia(parallaxMedia);
  let frame: number | null = null;
  let pointerX = 0;
  let pointerY = 0;

  const paint = () => {
    frame = null;
    const x = 2 * pointerX / window.innerWidth - 1;
    const y = 2 * pointerY / window.innerHeight - 1;

    const scale = limit / Math.max(1, Math.hypot(x, y));
    root.style.setProperty("--space-bg-x", `${Math.trunc(x * scale * 1000) / 1000}px`);
    root.style.setProperty("--space-bg-y", `${Math.trunc(y * scale * 1000) / 1000}px`);
  };

  const move = (event: PointerEvent) => {
    if (event.pointerType !== "mouse") return;
    pointerX = event.clientX;
    pointerY = event.clientY;
    frame ??= window.requestAnimationFrame(paint);
  };

  const reset = () => {
    if (frame !== null) window.cancelAnimationFrame(frame);
    frame = null;
    root.style.removeProperty("--space-bg-x");
    root.style.removeProperty("--space-bg-y");
  };

  const stop = () => {
    window.removeEventListener("pointermove", move);
    root.removeEventListener("pointerleave", reset);
    window.removeEventListener("blur", reset);
    reset();
  };

  const sync = () => {
    if (!media.matches) {
      stop();
      return;
    }
    window.addEventListener("pointermove", move, { passive: true });
    root.addEventListener("pointerleave", reset);
    window.addEventListener("blur", reset);
  };

  media.addEventListener("change", sync);
  sync();

  return () => {
    media.removeEventListener("change", sync);
    stop();
  };
}
