import { Route, Routes } from "react-router-dom";

import IncidentsList from "./pages/IncidentsList";
import BrowseMode from "./pages/BrowseMode";
import DeliverMode from "./pages/Deliver";
import SearchPage from "./pages/Search";
import Settings from "./pages/Settings";
import MarkMode from "./pages/VideoReview";
import SyncMode from "./pages/SyncReview";
import ComposeMode from "./pages/AssemblyBuilder";
import ComposeIndex from "./pages/ComposeIndex";
import WorkspaceLayout from "./components/workspace/WorkspaceLayout";
import { CommandPalette } from "./components/CommandPalette";
import { TooltipProvider } from "./components/Tooltip";

export default function App() {
  return (
    <TooltipProvider delayDuration={200} skipDelayDuration={400}>
      <CommandPalette />
      <Routes>
        <Route path="/" element={<IncidentsList />} />
        <Route path="/search" element={<SearchPage />} />
        <Route path="/settings" element={<Settings />} />
        {/* v3 — single workspace per incident, modes selected by URL.
            WorkspaceLayout owns the chrome (header, mode strip, threshold,
            multi-angle dock); each child renders the active mode body. */}
        <Route path="/incidents/:id" element={<WorkspaceLayout />}>
          <Route index element={<BrowseMode />} />
          <Route path="videos/:videoId" element={<MarkMode />} />
          <Route path="sync-groups/:sgId" element={<SyncMode />} />
          <Route path="compose" element={<ComposeIndex />} />
          <Route path="assemblies/:aid" element={<ComposeMode />} />
          <Route path="deliver" element={<DeliverMode />} />
        </Route>
      </Routes>
    </TooltipProvider>
  );
}
