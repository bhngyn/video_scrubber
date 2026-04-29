import { Route, Routes } from "react-router-dom";

import IncidentsList from "./pages/IncidentsList";
import IncidentDetail from "./pages/IncidentDetail";
import Settings from "./pages/Settings";
import VideoReview from "./pages/VideoReview";
import SyncReview from "./pages/SyncReview";

export default function App() {
  return (
    <Routes>
      <Route path="/" element={<IncidentsList />} />
      <Route path="/settings" element={<Settings />} />
      <Route path="/incidents/:id" element={<IncidentDetail />} />
      <Route path="/incidents/:id/videos/:videoId" element={<VideoReview />} />
      <Route path="/incidents/:id/sync-groups/:sgId" element={<SyncReview />} />
    </Routes>
  );
}
