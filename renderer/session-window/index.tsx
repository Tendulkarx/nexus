import React from "react";
import ReactDOM from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { TooltipProvider, Toaster } from "@renderer/lib/ui";
import { SessionWindowView } from "./session-window-view";
import { QUERY_DEFAULTS } from "@renderer/lib/query-defaults";
import "../styles.css";

const queryClient = new QueryClient({ defaultOptions: { queries: QUERY_DEFAULTS } });

const rootElement = document.getElementById("root");
if (!rootElement) {
  throw new Error("Root element not found");
}

const root = ReactDOM.createRoot(rootElement);
root.render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <SessionWindowView />
      </TooltipProvider>
      <Toaster statusBar={false} />
    </QueryClientProvider>
  </React.StrictMode>,
);

if (import.meta.hot) {
  import.meta.hot.accept();
}
