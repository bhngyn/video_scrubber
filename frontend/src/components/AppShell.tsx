import { Link, useLocation } from "react-router-dom";
import type { ReactNode } from "react";
import { cn } from "@/lib/cn";

interface AppShellProps {
  children: ReactNode;
  rightSlot?: ReactNode;
}

export function AppShell({ children, rightSlot }: AppShellProps) {
  const location = useLocation();
  const onHome = location.pathname === "/";

  return (
    <div className="min-h-full flex flex-col">
      <header className="h-12 border-b border-border bg-panel flex items-center px-4 justify-between sticky top-0 z-10">
        <div className="flex items-baseline gap-3">
          <Link
            to="/"
            className={cn(
              "text-xl font-semibold tracking-tight",
              onHome ? "text-ink-primary" : "text-ink-secondary hover:text-ink-primary"
            )}
          >
            Sasha
          </Link>
          <span className="text-xs text-ink-tertiary tracking-wider uppercase">
            video investigation
          </span>
        </div>
        <div className="flex items-center gap-3">{rightSlot}</div>
      </header>
      <main className="flex-1 flex flex-col">{children}</main>
    </div>
  );
}
