import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import path from "node:path";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  server: {
    host: "0.0.0.0",
    port: 5173,
    strictPort: true,
    // We're behind nginx; Vite needs to know its public origin so HMR works.
    hmr: {
      // Connect from the browser back to nginx on :666, which proxies HMR.
      clientPort: 666,
    },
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
