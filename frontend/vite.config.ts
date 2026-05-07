import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// VITE_STANDALONE=1 runs Vite outside the docker/nginx setup (e.g. for fast
// local UI iteration against a running stack on another port). When set,
// loosen the strict-port + HMR-clientPort assumptions and forward `/api` and
// SSE traffic to whatever VITE_API_PROXY points at (default :7777 to match
// the docker-served stack).
const STANDALONE = process.env.VITE_STANDALONE === "1";
const API_PROXY = process.env.VITE_API_PROXY ?? "http://localhost:7777";

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  server: {
    host: "0.0.0.0",
    port: STANDALONE ? Number(process.env.PORT ?? 5174) : 5173,
    strictPort: !STANDALONE,
    // We're behind nginx in the normal case; Vite needs to know its public
    // origin so HMR works. Standalone mode runs HMR on the same port as Vite.
    hmr: STANDALONE ? true : { clientPort: 7777 },
    proxy: STANDALONE
      ? {
          "/api": { target: API_PROXY, changeOrigin: true, ws: true },
          "/data": { target: API_PROXY, changeOrigin: true },
          // /proxy-data/ serves the encoded proxy.mp4 (separate alias so an
          // external SSD can host proxies independently of /data). Without
          // forwarding it the SPA fallback returns HTML for the proxy URL
          // and the browser tries to demux HTML — hence
          // DEMUXER_ERROR_COULD_NOT_OPEN.
          "/proxy-data": { target: API_PROXY, changeOrigin: true },
        }
      : undefined,
    watch: {
      // Bind-mounted volumes from host don't always emit fs events on macOS;
      // polling is reliable albeit slightly heavier.
      usePolling: true,
      interval: 250,
    },
  },
  test: {
    environment: "jsdom",
    globals: true,
    setupFiles: ["./src/test/setup.ts"],
  },
});
