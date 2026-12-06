// Tinted notice for warnings, rules and information (U02). Text always states the point; tone is extra.
import type { ReactNode } from 'react';

export function Notice({
  tone = 'info',
  role,
  title,
  className,
  'aria-label': ariaLabel,
  children,
}: {
  tone?: 'info' | 'warning' | 'danger';
  role?: 'note' | 'status' | 'alert' | 'alertdialog';
  title?: string;
  className?: string;
  'aria-label'?: string;
  children: ReactNode;
}) {
  const cls = ['notice', tone === 'info' ? '' : `notice--${tone}`, className ?? ''].filter(Boolean).join(' ');
  return (
    <div role={role} aria-label={ariaLabel} className={cls}>
      {title && <p className="notice__title">{title}</p>}
      {children}
    </div>
  );
}
