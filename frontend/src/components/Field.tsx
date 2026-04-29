import type { InputHTMLAttributes, ReactNode, TextareaHTMLAttributes } from "react";
import { cn } from "@/lib/cn";

interface FieldProps {
  label: ReactNode;
  hint?: ReactNode;
  error?: ReactNode;
  children: ReactNode;
  className?: string;
}

export function Field({ label, hint, error, children, className }: FieldProps) {
  return (
    <label className={cn("block", className)}>
      <span className="block text-xs uppercase tracking-wider text-ink-secondary mb-1">
        {label}
      </span>
      {children}
      {hint && !error && (
        <span className="block mt-1 text-xs text-ink-tertiary">{hint}</span>
      )}
      {error && <span className="block mt-1 text-xs text-status-failed">{error}</span>}
    </label>
  );
}

export function TextInput({
  className,
  ...props
}: InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      type="text"
      className={cn(
        "w-full bg-panel border border-border rounded px-2.5 py-1.5 text-sm",
        "text-ink-primary placeholder-ink-tertiary",
        "focus:outline-none focus:border-accent-dim transition-colors",
        className
      )}
      {...props}
    />
  );
}

export function TextArea({
  className,
  ...props
}: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return (
    <textarea
      className={cn(
        "w-full bg-panel border border-border rounded px-2.5 py-1.5 text-sm",
        "text-ink-primary placeholder-ink-tertiary",
        "focus:outline-none focus:border-accent-dim transition-colors",
        "resize-y min-h-[80px]",
        className
      )}
      {...props}
    />
  );
}
