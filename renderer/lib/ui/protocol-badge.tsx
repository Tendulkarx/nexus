/**
 * One look for a protocol everywhere: its icon and short label in the
 * protocol's colour (data from shared/protocols.ts).
 */
import * as React from "react";
import {
  FolderSyncIcon,
  MonitorIcon,
  NetworkIcon,
  RadioTowerIcon,
  ScreenShareIcon,
  ServerIcon,
  ShieldCheckIcon,
  TerminalSquareIcon,
  UsbIcon,
  type LucideIcon,
} from "lucide-react";
import type { Protocol } from "@shared/ipc-contract";
import { protocolInfo, type ProtocolColor, type ProtocolIconKey } from "@shared/protocols";
import { cn } from "../cn";

const ICONS: Record<ProtocolIconKey, LucideIcon> = {
  terminal: TerminalSquareIcon,
  "folder-sync": FolderSyncIcon,
  "radio-tower": RadioTowerIcon,
  monitor: MonitorIcon,
  "screen-share": ScreenShareIcon,
  server: ServerIcon,
  "shield-check": ShieldCheckIcon,
  network: NetworkIcon,
  usb: UsbIcon,
};

/** Text colour per protocol colour (theme --support-* tokens). */
export const PROTOCOL_TEXT: Record<ProtocolColor, string> = {
  blue: "text-support-blue",
  green: "text-support-green",
  purple: "text-support-purple",
  orange: "text-support-orange",
  magenta: "text-support-magenta",
  red: "text-support-red",
  yellow: "text-support-yellow",
  teal: "text-support-teal",
  secondary: "text-secondary",
};

/** Tinted background per protocol colour. */
export const PROTOCOL_TINT: Record<ProtocolColor, string> = {
  blue: "bg-support-blue/15",
  green: "bg-support-green/15",
  purple: "bg-support-purple/15",
  orange: "bg-support-orange/15",
  magenta: "bg-support-magenta/15",
  red: "bg-support-red/15",
  yellow: "bg-support-yellow/15",
  teal: "bg-support-teal/15",
  secondary: "bg-control",
};

/** The Lucide icon component for a protocol (or "local" for a shell on this Mac). */
export function protocolIcon(protocol: Protocol | "local" | string): LucideIcon {
  if (protocol === "local") return TerminalSquareIcon;
  return ICONS[protocolInfo(protocol).icon];
}

interface ProtocolIconProps extends React.SVGAttributes<SVGSVGElement> {
  protocol: Protocol | "local" | string;
  /** Draw in the protocol's colour rather than the current text colour. */
  colored?: boolean;
}

/** Just the protocol's icon. */
export function ProtocolIcon({ protocol, colored, className, ...props }: ProtocolIconProps) {
  const Icon = protocolIcon(protocol);
  return (
    <Icon
      aria-hidden="true"
      className={cn("size-3.5 shrink-0", colored && PROTOCOL_TEXT[protocolInfo(protocol).color], className)}
      {...props}
    />
  );
}

interface ProtocolBadgeProps extends Omit<React.HTMLAttributes<HTMLSpanElement>, "children"> {
  protocol: Protocol | "local" | string;
  size?: "small" | "default";
  /** Hide the icon (dense lists) — the label and colour still identify it. */
  hideIcon?: boolean;
}

/** Icon + short label ("SSH", "VNC") on the protocol's tint. */
export function ProtocolBadge({ protocol, size = "default", hideIcon, className, ...props }: ProtocolBadgeProps) {
  const info = protocol === "local" ? { label: "Local", color: "secondary" as const } : protocolInfo(protocol);
  return (
    <span
      className={cn(
        "inline-flex shrink-0 items-center gap-1 rounded-full font-medium whitespace-nowrap",
        size === "small" ? "px-1.5 py-0.5 text-[10px] leading-3" : "px-2 py-0.5 text-xs",
        PROTOCOL_TINT[info.color],
        PROTOCOL_TEXT[info.color],
        className,
      )}
      {...props}
    >
      {!hideIcon && <ProtocolIcon protocol={protocol} className={size === "small" ? "size-2.5" : "size-3"} />}
      {info.label}
    </span>
  );
}
