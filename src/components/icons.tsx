import type { ReactNode, SVGProps } from "react";

export type IconSize = "xs" | "sm" | "md" | "lg" | "xl" | "2xl";

type IconProps = Omit<SVGProps<SVGSVGElement>, "children"> & {
  size?: IconSize;
};

function Svg({
  size = "lg",
  className,
  children,
  ...rest
}: IconProps & { children: ReactNode }): ReactNode {
  return (
    <svg
      className={`icon icon-${size}${className ? ` ${className}` : ""}`}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
      {...rest}
    >
      {children}
    </svg>
  );
}

export function LeafIcon(props: IconProps): ReactNode {
  return (
    <Svg {...props}>
      <path d="M5 19c0-7 5-12 14-13-1 9-6 14-13 14" />
      <path d="M5 19c2-4 5-7 9-9" />
    </Svg>
  );
}

export function GearIcon(props: IconProps): ReactNode {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="3.2" />
      <path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.7 1.7 0 0 0-1.87-.34 1.7 1.7 0 0 0-1.03 1.56V21a2 2 0 1 1-4 0v-.09A1.7 1.7 0 0 0 8.9 19.3a1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.7 15a1.7 1.7 0 0 0-1.56-1.03H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.7 8.9a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.7 1.7 0 0 0 9 4.7h.01A1.7 1.7 0 0 0 10.04 3.14V3a2 2 0 1 1 4 0v.09A1.7 1.7 0 0 0 15.1 4.7a1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.7 1.7 0 0 0 19.3 9v.01a1.7 1.7 0 0 0 1.56 1.03H21a2 2 0 1 1 0 4h-.09A1.7 1.7 0 0 0 19.4 15Z" />
    </Svg>
  );
}

export function PlusIcon(props: IconProps): ReactNode {
  return (
    <Svg {...props}>
      <path d="M12 5v14M5 12h14" />
    </Svg>
  );
}

export function ArrowLeftIcon(props: IconProps): ReactNode {
  return (
    <Svg {...props}>
      <path d="M19 12H5" />
      <path d="m11 18-6-6 6-6" />
    </Svg>
  );
}

export function ArrowRightIcon(props: IconProps): ReactNode {
  return (
    <Svg {...props}>
      <path d="M5 12h14" />
      <path d="m13 6 6 6-6 6" />
    </Svg>
  );
}

export function CheckIcon(props: IconProps): ReactNode {
  return (
    <Svg {...props}>
      <path d="m5 12 4.5 4.5L19 7" />
    </Svg>
  );
}

export function CloseIcon(props: IconProps): ReactNode {
  return (
    <Svg {...props}>
      <path d="M6 6l12 12M18 6 6 18" />
    </Svg>
  );
}

export function RefreshIcon(props: IconProps): ReactNode {
  return (
    <Svg {...props}>
      <path d="M20 11a8 8 0 0 0-14.9-3.8L3 10" />
      <path d="M3 5v5h5" />
      <path d="M4 13a8 8 0 0 0 14.9 3.8L21 14" />
      <path d="M21 19v-5h-5" />
    </Svg>
  );
}

export function SparkleIcon(props: IconProps): ReactNode {
  return (
    <Svg {...props}>
      <path d="M12 3c.7 4.7 2.3 6.3 7 7-4.7.7-6.3 2.3-7 7-.7-4.7-2.3-6.3-7-7 4.7-.7 6.3-2.3 7-7Z" />
      <path d="M19 16c.3 2 1 2.7 3 3-2 .3-2.7 1-3 3-.3-2-1-2.7-3-3 2-.3 2.7-1 3-3Z" />
    </Svg>
  );
}

export function BookIcon(props: IconProps): ReactNode {
  return (
    <Svg {...props}>
      <path d="M5 4.5A2.5 2.5 0 0 1 7.5 2H19v18H7.5A2.5 2.5 0 0 0 5 22V4.5Z" />
      <path d="M5 19.5A2.5 2.5 0 0 1 7.5 17H19" />
      <path d="M9 6h6" />
    </Svg>
  );
}

export function ChapterIcon(props: IconProps): ReactNode {
  return (
    <Svg {...props}>
      <path d="M4 5h16M4 10h10M4 15h16M4 20h10" />
    </Svg>
  );
}

export function LoreIcon(props: IconProps): ReactNode {
  return (
    <Svg {...props}>
      <rect x="4" y="4" width="7" height="7" rx="1.4" />
      <rect x="13" y="4" width="7" height="7" rx="1.4" />
      <rect x="4" y="13" width="7" height="7" rx="1.4" />
      <rect x="13" y="13" width="7" height="7" rx="1.4" />
    </Svg>
  );
}

export function FrameIcon(props: IconProps): ReactNode {
  return (
    <Svg {...props}>
      <path d="M4 5h7v6H4zM13 5h7v6h-7zM4 13h7v6H4zM13 13h7v6h-7z" />
    </Svg>
  );
}

export function StopIcon(props: IconProps): ReactNode {
  return (
    <Svg {...props}>
      <rect x="7" y="7" width="10" height="10" rx="1.5" />
    </Svg>
  );
}

export function PenIcon(props: IconProps): ReactNode {
  return (
    <Svg {...props}>
      <path d="m4 20 4.5-1 10-10a2.1 2.1 0 0 0-3-3l-10 10L4 20Z" />
      <path d="m14 6 3 3" />
    </Svg>
  );
}

export function EyeIcon(props: IconProps): ReactNode {
  return (
    <Svg {...props}>
      <path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12Z" />
      <circle cx="12" cy="12" r="3" />
    </Svg>
  );
}

export function WarningIcon(props: IconProps): ReactNode {
  return (
    <Svg {...props}>
      <path d="M10.3 4.2 2.6 18a1.7 1.7 0 0 0 1.5 2.5h15.8a1.7 1.7 0 0 0 1.5-2.5L13.7 4.2a2 2 0 0 0-3.4 0Z" />
      <path d="M12 9v4.5M12 17h.01" />
    </Svg>
  );
}

export function ClockIcon(props: IconProps): ReactNode {
  return (
    <Svg {...props}>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M12 7.5V12l3 2" />
    </Svg>
  );
}

export function KeyIcon(props: IconProps): ReactNode {
  return (
    <Svg {...props}>
      <circle cx="8" cy="15" r="4" />
      <path d="m11 12 8-8M16 7l2 2M18 5l2 2" />
    </Svg>
  );
}

export function LockIcon(props: IconProps): ReactNode {
  return (
    <Svg {...props}>
      <rect x="4.5" y="10" width="15" height="10" rx="2" />
      <path d="M8 10V7.5a4 4 0 0 1 8 0V10" />
    </Svg>
  );
}

export function ChevronDownIcon(props: IconProps): ReactNode {
  return (
    <Svg {...props}>
      <path d="m6 9 6 6 6-6" />
    </Svg>
  );
}

export function MenuIcon(props: IconProps): ReactNode {
  return (
    <Svg {...props}>
      <path d="M4 7h16M4 12h16M4 17h16" />
    </Svg>
  );
}

export function SidebarIcon(props: IconProps): ReactNode {
  return (
    <Svg {...props}>
      <rect x="3.5" y="4" width="17" height="16" rx="2" />
      <path d="M9 4v16" />
    </Svg>
  );
}

export function MemoryIcon(props: IconProps): ReactNode {
  return (
    <Svg {...props}>
      <path d="M6 4.5A2.5 2.5 0 0 1 8.5 2H19v20H8.5A2.5 2.5 0 0 1 6 19.5v-15Z" />
      <path d="M6 17.5A2.5 2.5 0 0 1 8.5 15H19" />
      <path d="M10 7h5M10 10.5h4" />
    </Svg>
  );
}

export function ContextIcon(props: IconProps): ReactNode {
  return (
    <Svg {...props}>
      <path d="M4 7.5 12 3l8 4.5v9L12 21l-8-4.5v-9Z" />
      <path d="m4 7.5 8 4.5 8-4.5M12 12v9" />
    </Svg>
  );
}

export function BookOpenIcon(props: IconProps): ReactNode {
  return (
    <Svg {...props}>
      <path d="M12 6c-2-1.8-4.6-2.4-8-2v14c3.4-.4 6 .2 8 2 2-1.8 4.6-2.4 8-2V4c-3.4-.4-6 .2-8 2Z" />
      <path d="M12 6v14" />
    </Svg>
  );
}

export function DownloadIcon(props: IconProps): ReactNode {
  return (
    <Svg {...props}>
      <path d="M12 4v11" />
      <path d="m7.5 11.5 4.5 4.5 4.5-4.5" />
      <path d="M5 19.5h14" />
    </Svg>
  );
}

export function FileTextIcon(props: IconProps): ReactNode {
  return (
    <Svg {...props}>
      <path d="M7 3.5h7l4 4v12a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 6 19.5v-14A2 2 0 0 1 8 3.5Z" />
      <path d="M14 3.5v4h4" />
      <path d="M9.5 12h5M9.5 15.5h5" />
    </Svg>
  );
}

export function DeconstructIcon(props: IconProps): ReactNode {
  return (
    <Svg {...props}>
      <path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H12v18H6.5A2.5 2.5 0 0 1 4 18.5v-13Z" />
      <path d="M12 3h5.5A2.5 2.5 0 0 1 20 5.5V10" />
      <path d="M12 21h2.5" />
      <circle cx="17.5" cy="15.5" r="3" />
      <path d="m19.7 17.7 1.8 1.8" />
    </Svg>
  );
}

export function SeriesIcon(props: IconProps): ReactNode {
  return (
    <Svg {...props}>
      <path d="M4 6.5A2 2 0 0 1 6 4.5h9a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-10Z" />
      <path d="M8 18.5v1a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2v-10a2 2 0 0 0-2-2h-1" />
      <path d="M7.5 9h6M7.5 12.5h4.5" />
    </Svg>
  );
}
