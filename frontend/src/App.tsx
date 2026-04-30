import { Route, Routes } from "react-router-dom";

import IncidentsList from "./pages/IncidentsList";
import CaseBoard from "./pages/CaseBoard";
import Deliver from "./pages/Deliver";
import SearchPage from "./pages/Search";
import Settings from "./pages/Settings";
import VideoReview from "./pages/VideoReview";
import SyncReview from "./pages/SyncReview";
import AssemblyBuilder from "./pages/AssemblyBuilder";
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
        <Route path="/incidents/:id" element={<CaseBoard />} />
        <Route path="/incidents/:id/deliver" element={<Deliver />} />
        <Route path="/incidents/:id/videos/:videoId" element={<VideoReview />} />
        <Route path="/incidents/:id/sync-groups/:sgId" element={<SyncReview />} />
        <Route path="/incidents/:id/assemblies/:aid" element={<AssemblyBuilder />} />
      </Routes>
    </TooltipProvider>
  );
}
