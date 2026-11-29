import { defineConfig } from "vite";
import preact from "@preact/preset-vite";
import path from "node:path";

export default defineConfig({
  plugins: [preact()],
  build: {
    outDir: path.resolve(__dirname, "../src/loglog/server/static"),
    emptyOutDir: false,
    rollupOptions: {
      input: path.resolve(__dirname, "index.html"),
    },
  },
  server: {
    proxy: {
      "/api": "http://127.0.0.1:6060",
      "/r": "http://127.0.0.1:6060",
    },
  },
});
