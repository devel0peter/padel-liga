import { reactRouter } from "@react-router/dev/vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { readFileSync } from "node:fs";
import { defineConfig } from "vite";

import { resolveAppVersion } from "./app/lib/app-version";

function readPackageVersion(): string | undefined {
  try {
    const raw = readFileSync(new URL("../package.json", import.meta.url), "utf8");
    return (JSON.parse(raw) as { version?: string }).version;
  } catch {
    return undefined;
  }
}

export default defineConfig(({ command }) => ({
  define: { __APP_VERSION__: JSON.stringify(resolveAppVersion({ command, pkgVersion: readPackageVersion() })) },
  plugins: [
    cloudflare({
      viteEnvironment: { name: "ssr" },
      // The end-to-end suite (e2e/server.ts) keeps its own local D1, apart
      // from the developer's .wrangler/state.
      persistState: process.env.E2E_PERSIST_DIR ? { path: process.env.E2E_PERSIST_DIR } : true,
    }),
    tailwindcss(),
    reactRouter(),
  ],
  resolve: {
    tsconfigPaths: true,
  },
}));
