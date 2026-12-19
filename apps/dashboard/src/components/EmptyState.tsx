import type { ReactNode } from 'react';

export function EmptyState({
  icon,
  title,
  text,
  action,
}: {
  icon?: ReactNode;
  title: string;
  text: string;
  action?: ReactNode;
}) {
  return (
    <div className="empty-state">
      {icon && <div aria-hidden="true">{icon}</div>}
      <p className="empty-state-title">{title}</p>
      <p className="empty-state-text">{text}</p>
      {action}
    </div>
  );
}
