import type { ReactNode } from "react";
import { ArrowLeftIcon } from "../../components/icons";

export function MobileDetailBack({ onBack, children, disabled }: {
  onBack: () => void;
  children: ReactNode;
  disabled?: boolean;
}): ReactNode {
  return (
    <button type="button" className="btn btn-sm btn-quiet mobile-detail-back"
      onClick={onBack} disabled={disabled}>
      <ArrowLeftIcon size="md" />
      {children}
    </button>
  );
}
