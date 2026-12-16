/**
 * paths.mjs — the repository root every write-scope part resolves against.
 */

import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
// Modules live at packages/core/scripts/lib/write-scope/ — monorepo root is 5 levels up.
export const root = resolve(__dirname, "..", "..", "..", "..", "..");
