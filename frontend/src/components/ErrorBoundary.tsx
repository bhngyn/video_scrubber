import { Component, type ErrorInfo, type ReactNode } from "react";

type Props = {
  /** Human label for the boundary, surfaced to the user when it trips. */
  label: string;
  /** Optional override for the fallback UI. */
  fallback?: (error: Error, reset: () => void) => ReactNode;
  /** Reset key — when it changes, the boundary clears its error state.
   *  Use this to recover automatically on route / video / mode change. */
  resetKey?: unknown;
  children: ReactNode;
};

type State = { error: Error | null };

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    // Log to console — investigators can attach DevTools console output to
    // a bug report. CLAUDE.md hard rule 5 forbids remote telemetry.
    console.error(`[ErrorBoundary:${this.props.label}]`, error, info);
  }

  componentDidUpdate(prev: Props) {
    if (this.state.error && prev.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  reset = () => this.setState({ error: null });

  render() {
    if (!this.state.error) return this.props.children;
    if (this.props.fallback) {
      return this.props.fallback(this.state.error, this.reset);
    }
    return (
      <div
        role="alert"
        className="flex h-full w-full items-center justify-center p-8"
      >
        <div className="max-w-md space-y-3 rounded-md border border-red-300 bg-red-50 p-4 text-sm">
          <div className="font-medium text-red-900">
            {this.props.label} crashed
          </div>
          <div className="font-mono text-xs text-red-800 break-words">
            {this.state.error.message}
          </div>
          <button
            type="button"
            onClick={this.reset}
            className="rounded border border-red-300 bg-white px-3 py-1 text-xs hover:bg-red-100"
          >
            Reload this section
          </button>
        </div>
      </div>
    );
  }
}
