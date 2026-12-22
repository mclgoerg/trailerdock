import type { ReactNode } from 'react';
import { Icon } from './Icon';

/**
 * A closed-by-default disclosure (native `<details>`): a title, an optional short summary on the right and a chevron.
 * Used for everything that is debug data or rarely touched.
 */
export function Fold({
  title,
  summary,
  id,
  open,
  className = '',
  children,
}: {
  title: ReactNode;
  summary?: ReactNode;
  id?: string;
  open?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <details className={`fold ${className}`.trim()} id={id} open={open}>
      <summary>
        <span className="fold-title">{title}</span>
        {summary !== undefined && <small className="fold-summary">{summary}</small>}
        <Icon name="down" className="down" />
      </summary>
      <div className="fold-body">{children}</div>
    </details>
  );
}

/** Opens every `<details>` around the element with this id, then scrolls to it (hash links into closed folds). */
export function revealId(id: string): boolean {
  const node = id ? document.getElementById(id) : null;
  if (!node) return false;
  for (let el: HTMLElement | null = node; el; el = el.parentElement)
    if (el instanceof HTMLDetailsElement) el.open = true;
  node.scrollIntoView();
  return true;
}
