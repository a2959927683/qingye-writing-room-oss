import { useId, useLayoutEffect, useRef, type MouseEvent, type ReactNode } from "react";

interface BookSidebarProps {
  directory: ReactNode;
  references: ReactNode;
  showReferences: boolean;
  onChange: (references: boolean) => void;
}

export function DesktopBookSidebar({ directory, references, showReferences, onChange }: BookSidebarProps) {
  const viewport = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const slide = useRef<Animation | null>(null);
  const fromPointer = useRef(false);
  const id = useId();

  useLayoutEffect(() => {
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
    const stop = () => slide.current?.cancel();
    reduce.addEventListener("change", stop);
    return () => { stop(); reduce.removeEventListener("change", stop); };
  }, []);

  useLayoutEffect(() => {
    const node = viewport.current;
    const track = strip.current;
    if (!node || !track) return;
    const target = showReferences ? node.clientWidth : 0;
    const animate = fromPointer.current && !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    fromPointer.current = false;

    const distance = animate ? track.getBoundingClientRect().left - node.getBoundingClientRect().left + target : 0;
    slide.current?.cancel();
    node.scrollTo({ left: target, behavior: "instant" });
    if (Math.abs(distance) >= 1) {
      const style = getComputedStyle(track);
      slide.current = track.animate([{ transform: `translateX(${distance}px)` }, { transform: "none" }], {
        duration: Number(style.getPropertyValue("--motion-duration-ms")),
        easing: style.getPropertyValue("--ease-out").trim(),
      });
    }
  }, [showReferences]);

  function select(event: MouseEvent<HTMLButtonElement>, references: boolean) {
    if (references === showReferences) return;
    fromPointer.current = event.detail > 0;
    onChange(references);
  }

  return <>
    <div className="book-sidebar-switch" role="group" aria-label="切换左栏">
      <button type="button" aria-pressed={!showReferences} aria-controls={id + "-directory"} onClick={(event) => select(event, false)}>章节目录</button>
      <button type="button" aria-pressed={showReferences} aria-controls={id + "-references"} onClick={(event) => select(event, true)}>资料与记忆</button>
    </div>
    <div className="book-sidebar-pages" ref={viewport}
      onWheel={() => slide.current?.cancel()} onFocusCapture={() => slide.current?.cancel()}
      onScrollEnd={({ currentTarget: node, target }) => {
        if (node !== target || !node.clientWidth) return;
        const references = node.scrollLeft > node.clientWidth / 2;
        if (references !== showReferences) onChange(references);
      }}>
      <div className="book-sidebar-spread">
        <div className="book-sidebar-strip" ref={strip}>
          <section id={id + "-directory"} className="book-sidebar-page" aria-label="章节目录">{directory}</section>
          <section id={id + "-references"} className="book-sidebar-page" aria-label="本书资料">{references}</section>
        </div>
      </div>
    </div>
  </>;
}
