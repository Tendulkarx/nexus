import { errorMessage } from "@shared/error-message";
import { ErrorState } from "./error-state";

interface ErrorBoundaryViewProps {
  error?: unknown;
  reset?: () => void;
}

/** Route-level error fallback. */
export function ErrorBoundaryView({ error, reset }: ErrorBoundaryViewProps) {
  return (
    <ErrorState
      title="Something went wrong"
      detail={error === undefined ? undefined : errorMessage(error)}
      onRetry={reset}
    />
  );
}
