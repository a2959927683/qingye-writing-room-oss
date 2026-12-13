import { useId, useState, type ReactNode } from "react";
import { ChevronDownIcon, PlusIcon } from "../../components/icons";
import { SeriesLoreBanner, type SeriesLoreBannerProps } from "../series/SeriesLoreBanner";
import { InferLoreButton } from "./InferLoreButton";
import "./lore-workspace.css";

interface LoreLibraryHeaderProps extends SeriesLoreBannerProps {
  loading: boolean;
  onNew: () => void;
}

export function LoreLibraryHeader({ loading, onNew, ...library }: LoreLibraryHeaderProps): ReactNode {
  const [open, setOpen] = useState(false);
  const shelfId = useId();
  const name = library.series?.name || (library.sharedCards.length ? "共享设定" : "未加入");
  const updates = library.forks?.filter((fork) => fork.hasUpdate && fork.latestSharedVersion).length ?? 0;
  return (
    <>
      <header className="lore-page-head">
        <div className="lore-heading">
          <h1 className="page-title page-title-sm">资料库</h1>
          {!loading && (
            <button type="button" className="btn btn-sm btn-quiet lore-series-toggle"
              aria-expanded={open} aria-controls={shelfId} onClick={() => setOpen(!open)}>
              <span>系列资料</span>
              <span className="lore-series-name" title={name}>{name}</span>
              {updates > 0 && <span className="chip chip-warning">{updates} 项更新</span>}
              <ChevronDownIcon size="sm" />
            </button>
          )}
        </div>
        <div className="row row-wrap lore-page-actions">
          <InferLoreButton bookId={library.bookId} lineId={library.lineId} />
          <button type="button" className="btn btn-primary" onClick={onNew}>
            <PlusIcon size="md" /> 新建资料卡
          </button>
        </div>
      </header>
      {!loading && (
        <div id={shelfId} className="lore-series-shelf" hidden={!open}>
          <SeriesLoreBanner {...library} />
        </div>
      )}
    </>
  );
}
