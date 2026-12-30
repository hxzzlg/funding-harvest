// Sandbox entry point.
//
// The only job of this file is to publish the binding proof: copy
// PREDICTED.json (written by bot/bind.mjs into the repository root)
// to /output/PREDICTED.json, creating /output if needed.
//
// No network access, no secrets, no trading happens here. The trading
// bot itself (bot/bot.mjs) runs separately with its own credentials.
//
// Source lookup order: PREDICTED.json next to this file first, then
// /bot/PREDICTED.json. The output directory defaults to /output and can
// be overridden with PREDICTED_OUTPUT_DIR (used by the local tests).

import { copyFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here: string = dirname(fileURLToPath(import.meta.url));
const candidates: string[] = [join(here, "PREDICTED.json"), "/bot/PREDICTED.json"];
const source: string | undefined = candidates.find((p: string) => existsSync(p));

if (!source) {
  console.error(
    "PREDICTED.json not found (looked in: " + candidates.join(", ") + ")"
  );
  process.exit(1);
}

const outputDir: string = process.env.PREDICTED_OUTPUT_DIR || "/output";
mkdirSync(outputDir, { recursive: true });
const destination: string = join(outputDir, "PREDICTED.json");
copyFileSync(source, destination);
console.log(`copied ${source} -> ${destination}`);
