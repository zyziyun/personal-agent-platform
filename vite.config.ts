import fs from "node:fs";
import { defineConfig } from "vite";
import { API_VERSION } from "./src/common/version";

const version = (JSON.parse(fs.readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string }).version;

export default defineConfig({
  root: "src/ui",
  plugins: [
    {
      // What this build needs from the control plane; the UI edge checks it at startup.
      name: "pa-ui-build-info",
      generateBundle() {
        this.emitFile({ type: "asset", fileName: "pa-ui.json", source: JSON.stringify({ component: "ui", version, api: API_VERSION }) });
      },
    },
  ],
  esbuild: { jsx: "automatic" },
  // The console reports its build with app_open, so the dashboard shows which versions are still in use (an app's cached copy, say),
  // and shows it at the foot of the configuration page: the deployed tag (deploy/pa.mjs), else package.json's.
  define: { "import.meta.env.VITE_PA_UI_VERSION": JSON.stringify(process.env.PA_VERSION || version) },
  build: {
    outDir: "../../dist/ui",
    emptyOutDir: true,
    sourcemap: false,
  },
  server: {
    host: "127.0.0.1",
    port: 5199,
    proxy: {
      "/api": { target: "http://127.0.0.1:4992", changeOrigin: false },
    },
  },
});
