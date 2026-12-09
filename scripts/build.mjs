import { build } from "esbuild";
import { mkdir } from "node:fs/promises";
import path from "node:path";

const actionOnly = process.argv.includes("--action-only");

async function main() {
  await mkdir(path.resolve("dist/action"), { recursive: true });

  await build({
    entryPoints: ["src/action/index.ts"],
    bundle: true,
    platform: "node",
    target: "node20",
    format: "cjs",
    outfile: "dist/action/index.cjs",
    sourcemap: true,
    minify: false,
    logLevel: "info",
  });

  if (!actionOnly) {
    console.log("Action bundle built at dist/action/index.cjs");
  }
}

main().catch((err) => {
  console.error("Build failed:", err);
  process.exit(1);
});
