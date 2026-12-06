// Button and link-styled-as-button with the Dippr variants (U02). Classes only, no style attributes (SEC-044).
import type { ButtonHTMLAttributes } from 'react';
import { Link, type LinkProps } from 'react-router';

export type ButtonVariant = 'primary' | 'secondary' | 'danger';

const variantClass: Record<ButtonVariant, string> = {
  primary: '',
  secondary: 'btn-secondary',
  danger: 'btn-danger',
};

function classes(variant: ButtonVariant, extra?: string, link = false): string {
  return [link ? 'button' : '', variantClass[variant], extra ?? ''].filter(Boolean).join(' ');
}

/** Native button. The type is left to the caller (a plain button in a form still submits). */
export function Button({ variant = 'primary', className, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: ButtonVariant }) {
  return <button {...props} className={classes(variant, className) || undefined} />;
}

/** Navigation that looks like a button (a real link, so it keeps link semantics). */
export function ButtonLink({ variant = 'primary', className, ...props }: LinkProps & { variant?: ButtonVariant }) {
  return <Link {...props} className={classes(variant, className, true)} />;
}
