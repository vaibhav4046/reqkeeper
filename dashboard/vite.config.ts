import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react()],
  // The service listens on 8200. In the built form it serves these files itself.
  server: { port: 8220, proxy: { "/api": "http://127.0.0.1:8200" } },
});
