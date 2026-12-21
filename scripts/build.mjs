// Bundles the Nexus server into ONE self-contained file (no node_modules needed at runtime).
import { build } from "esbuild";
import fs from "node:fs";

fs.mkdirSync("dist", { recursive: true });
await build({
  entryPoints: ["src/integrations/cli.ts"],
  outfile: "dist/nexus-server.mjs",
  bundle: true, platform: "node", target: "node22", format: "esm", minify: false, sourcemap: false, legalComments: "none",
  banner: { js: "#!/usr/bin/env node\nimport { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
  logLevel: "info",
});
const size = fs.statSync("dist/nexus-server.mjs").size;
console.log(`built dist/nexus-server.mjs (${(size / 1024).toFixed(0)} KiB)`);
