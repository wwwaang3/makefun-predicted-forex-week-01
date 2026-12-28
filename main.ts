// Offline sandbox entrypoint for predicted-forex-week-01 (program/v1, Node 22).
// Copies PREDICTED.json from the repository root to /output/PREDICTED.json.
// Live FX execution runs outside the sandbox via bot/runner.mjs with no committed secrets.

import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

mkdirSync(outputDir, { recursive: true });
try {
  copyFileSync(join(botDir, 'PREDICTED.json'), join(outputDir, 'PREDICTED.json'));
} catch (err) {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`Failed to copy PREDICTED.json from ${botDir}: ${msg}`);
  process.exit(1);
}
