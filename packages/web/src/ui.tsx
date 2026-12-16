import { Component, useEffect, useId, useRef, type ErrorInfo, type ReactNode } from 'react';
import { ApiError, friendlyErrorMessage } from './api';

export function Button(props: {
  children: ReactNode;
  onClick?: () => void;
  type?: 'button' | 'submit';
  variant?: 'primary' | 'secondary' | 'danger' | 'ghost';
  disabled?: boolean;
  busy?: boolean;
  title?: string;
  className?: string;
  'aria-label'?: string;
  form?: string;
}) {
  const variant = props.variant ?? 'secondary';
  return (
    <button
      type={props.type ?? 'button'}
      className={`btn btn-${variant}${props.className ? ` ${props.className}` : ''}`}
      onClick={props.onClick}
      disabled={props.disabled || props.busy}
      aria-busy={props.busy || undefined}
      title={props.title}
      aria-label={props['aria-label']}
      form={props.form}
    >
      {props.busy ? <span className="spinner" aria-hidden="true" /> : null}
      {props.children}
    </button>
  );
}

export function Badge(props: { children: ReactNode; tone?: 'neutral' | 'good' | 'warn' | 'bad' | 'info'; title?: string }) {
  return (
    <span className={`badge badge-${props.tone ?? 'neutral'}`} title={props.title}>
      {props.children}
    </span>
  );
}

export function Spinner({ label = 'Loading' }: { label?: string }) {
  return (
    <span className="loading" role="status" aria-live="polite">
      <span className="spinner" aria-hidden="true" /> {label}…
    </span>
  );
}

export function EmptyState(props: { title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <section className="empty-state">
      <h3>{props.title}</h3>
      {props.children ? <div className="muted">{props.children}</div> : null}
      {props.action ? <div className="empty-action">{props.action}</div> : null}
    </section>
  );
}

export function ErrorBanner(props: { error: unknown; onRetry?: () => void; title?: string; messageOverride?: string }) {
  let message = props.messageOverride ?? 'Something went wrong.';
  let details: string[] = [];
  if (props.error instanceof ApiError) {
    message = props.messageOverride ?? friendlyErrorMessage(props.error);
    const d = props.error.details as
      | { issues?: Array<{ path?: string; message?: string }>; conflicts?: Array<{ key: string; blocks: Array<{ slug: string }> }>; missing?: string[] }
      | undefined;
    if (d?.issues) {
      details = d.issues.map((issue) => `${issue.path ? `${issue.path}: ` : ''}${issue.message ?? ''}`).slice(0, 8);
    }
    if (d?.conflicts) {
      details = d.conflicts.map((c) => `Key "${c.key}": ${c.blocks.map((b) => b.slug).join(', ')}`);
    }
    if (d?.missing) details = d.missing.map((name) => `Missing credential: ${name}`);
  } else if (props.error instanceof Error) {
    message = props.messageOverride ?? props.error.message;
  }
  return (
    <div className="error-banner" role="alert">
      <div>
        <strong>{props.title ?? 'Action failed'}</strong>
        <p>{message}</p>
        {details.length > 0 ? (
          <ul className="error-details">
            {details.map((line, index) => (
              <li key={index}>{line}</li>
            ))}
          </ul>
        ) : null}
      </div>
      {props.onRetry ? <Button onClick={props.onRetry}>Retry</Button> : null}
    </div>
  );
}

export function ErrorBoundary(props: { children: ReactNode }) {
  return <Boundary>{props.children}</Boundary>;
}

class Boundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  override state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Error state is rendered below; no stack is shown to the user.
  }

  override render(): ReactNode {
    if (this.state.error) {
      return (
        <div className="error-banner" role="alert">
          <div>
            <strong>This view encountered an error.</strong>
            <p>The page could not be rendered. Reload the page or choose a different destination.</p>
          </div>
          <Button onClick={() => window.location.reload()}>Reload</Button>
        </div>
      );
    }
    return this.props.children;
  }
}

export function Dialog(props: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
  wide?: boolean;
}) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const previousFocus = useRef<Element | null>(null);

  useEffect(() => {
    if (!props.open) return;
    previousFocus.current = document.activeElement;
    const dialog = dialogRef.current;
    const focusables = () =>
      dialog
        ? Array.from(
            dialog.querySelectorAll<HTMLElement>(
              'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
            ),
          ).filter((el) => el.getClientRects().length > 0 || el === document.activeElement)
        : [];
    const first = focusables()[0] ?? dialog;
    first?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        props.onClose();
        return;
      }
      if (event.key === 'Tab') {
        const items = focusables();
        if (items.length === 0) {
          event.preventDefault();
          return;
        }
        const currentIndex = items.indexOf(document.activeElement as HTMLElement);
        if (event.shiftKey && (currentIndex <= 0 || currentIndex === -1)) {
          event.preventDefault();
          items[items.length - 1]!.focus();
        } else if (!event.shiftKey && currentIndex === items.length - 1) {
          event.preventDefault();
          items[0]!.focus();
        }
      }
    };
    document.addEventListener('keydown', onKeyDown);
    const originalOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.body.style.overflow = originalOverflow;
      const previous = previousFocus.current;
      if (previous instanceof HTMLElement && document.contains(previous)) previous.focus();
    };
  }, [props.open, props.onClose]);

  if (!props.open) return null;
  return (
    <div
      className="dialog-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) props.onClose();
      }}
    >
      <div
        ref={dialogRef}
        className={`dialog${props.wide ? ' dialog-wide' : ''}`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <header className="dialog-header">
          <h2 id={titleId}>{props.title}</h2>
          <button type="button" className="icon-btn" onClick={props.onClose} aria-label="Close dialog">
            ✕
          </button>
        </header>
        <div className="dialog-body">{props.children}</div>
        {props.footer ? <footer className="dialog-footer">{props.footer}</footer> : null}
      </div>
    </div>
  );
}

export function Field(props: { label: string; children: ReactNode; hint?: string; error?: string; required?: boolean }) {
  return (
    <label className="field">
      <span className="field-label">
        {props.label}
        {props.required ? <span aria-hidden="true"> *</span> : null}
      </span>
      {props.children}
      {props.hint ? <span className="field-hint">{props.hint}</span> : null}
      {props.error ? (
        <span className="field-error" role="alert">
          {props.error}
        </span>
      ) : null}
    </label>
  );
}

export function Notice(props: { tone?: 'info' | 'warn' | 'good' | 'bad'; children: ReactNode; title?: string }) {
  return (
    <div className={`notice notice-${props.tone ?? 'info'}`} role={props.tone === 'bad' ? 'alert' : 'status'}>
      {props.title ? <strong>{props.title}</strong> : null}
      <div>{props.children}</div>
    </div>
  );
}
