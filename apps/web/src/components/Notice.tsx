import type { ReactNode } from "react";
import { describeError } from "../lib/errors";
import { Icon } from "./Icon";

export type NoticeTone = "error" | "warning" | "info" | "success";

const toneIcon: Record<NoticeTone, "alert" | "warning" | "info" | "check"> = {
  error: "alert",
  warning: "warning",
  info: "info",
  success: "check",
};

export interface NoticeProps {
  tone?: NoticeTone;
  title?: ReactNode;
  children?: ReactNode;
  /** Technical text (status, JSON, stderr) shown behind a disclosure. */
  detail?: string;
  /** Buttons rendered after the message. */
  actions?: ReactNode;
  onDismiss?: () => void;
  /** Tighter spacing for toolbars, menus and table rows. */
  compact?: boolean;
  className?: string;
}

/**
 * The one way the interface reports a problem or an outcome: an icon, an optional title, the
 * message in body-size text, optional technical details and actions.
 */
export function Notice({
  tone = "error",
  title,
  children,
  detail,
  actions,
  onDismiss,
  compact = false,
  className = "",
}: NoticeProps) {
  const urgent = tone === "error" || tone === "warning";
  return (
    <div
      role={urgent ? "alert" : "status"}
      className={`notice ${compact ? "notice-compact" : ""} ${className}`.trim()}
      data-tone={tone}
    >
      <span className="notice-icon">
        <Icon name={toneIcon[tone]} />
      </span>
      <div className="notice-body">
        {title ? <p className="notice-title">{title}</p> : null}
        {children ? <div className="notice-message">{children}</div> : null}
        {detail ? (
          <details className="notice-detail">
            <summary>Show details</summary>
            <pre>{detail}</pre>
          </details>
        ) : null}
        {actions ? <div className="notice-actions">{actions}</div> : null}
      </div>
      {onDismiss ? (
        <button type="button" className="notice-dismiss" aria-label="Dismiss" onClick={onDismiss}>
          <Icon name="close" />
        </button>
      ) : null}
    </div>
  );
}

/** Renders any thrown value or error string as a readable error notice. */
export function ErrorNotice({
  error,
  fallback,
  tone = "error",
  ...props
}: Omit<NoticeProps, "children" | "detail" | "tone"> & {
  error: unknown;
  fallback?: string;
  tone?: "error" | "warning";
}) {
  const readable = describeError(error, fallback);
  return (
    <Notice tone={tone} detail={readable.detail} {...props}>
      {readable.message}
    </Notice>
  );
}
