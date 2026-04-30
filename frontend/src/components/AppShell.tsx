import { Link, useLocation } from "react-router-dom";
import { Search as SearchIcon, Settings as SettingsIcon } from "lucide-react";
import type { ReactNode } from "react";

import { BackfillBanner } from "@/components/BackfillBanner";
import { QueueBadge } from "@/components/QueueBadge";
import { cn } from "@/lib/cn";

interface AppShellProps {
  children: ReactNode;
  rightSlot?: ReactNode;
}

export function AppShell({ children, rightSlot }: AppShellProps) {
  const location = useLocation();
  const onHome = location.pathname === "/";
  const onSettings = location.pathname === "/settings";

  return (
    <div className="h-screen flex flex-col overflow-hidden">
      <header className="h-12 border-b border-border bg-panel flex items-center px-4 justify-between sticky top-0 z-10">
        <div className="flex items-baseline gap-3">
          <Link
            to="/"
            className={cn(
              "text-xl font-semibold tracking-tight",
              onHome ? "text-ink-primary" : "text-ink-secondary hover:text-ink-primary"
            )}
          >
            Video Explorer
          </Link>
          <span className="text-xs text-ink-tertiary tracking-wider uppercase">
            video investigation
          </span>
        </div>
        <div className="flex items-center gap-3">
          {rightSlot}
          <QueueBadge />
          <Link
            to="/search"
            title="Search by image"
            aria-label="Search by image"
            className={cn(
              "p-1.5 rounded transition-colors",
              location.pathname === "/search"
                ? "text-ink-primary bg-card"
                : "text-ink-tertiary hover:text-ink-primary hover:bg-card",
            )}
          >
            <SearchIcon size={16} />
          </Link>
          <Link
            to="/settings"
            title="Settings"
            aria-label="Settings"
            className={cn(
              "p-1.5 rounded transition-colors",
              onSettings
                ? "text-ink-primary bg-card"
                : "text-ink-tertiary hover:text-ink-primary hover:bg-card"
            )}
          >
            <SettingsIcon size={16} />
          </Link>
        </div>
      </header>
      <BackfillBanner />
      <main className="flex-1 flex flex-col min-h-0 overflow-y-auto">{children}</main>
    </div>
  );
}
