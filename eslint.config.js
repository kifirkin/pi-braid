// Root lint entry. The rule set is defined once in packages/core/eslint.config.js
// (re-exported here) and shared by every package. That config pins core's
// tsconfig via parserOptions.project; each sibling package gets a later,
// files-scoped block with its own tsconfig — flat config merges languageOptions,
// so the later block wins for the files it matches.
import { readFileSync } from "node:fs";
import coreConfig from "./packages/core/eslint.config.js";

const lineBudgetAllowlist = JSON.parse(
  readFileSync(
    new URL("./scripts/line-budget-allowlist.json", import.meta.url),
    "utf8",
  ),
);

const packageScope = (glob, packageDir) => ({
  files: [glob],
  languageOptions: {
    parserOptions: {
      project: "./tsconfig.json",
      tsconfigRootDir: `${import.meta.dirname}/packages/${packageDir}`,
    },
  },
});

export default [
  ...coreConfig,
  packageScope("packages/providers/**/*.ts", "providers"),
  packageScope("packages/contrib/**/*.ts", "contrib"),
  packageScope("packages/telegram/src/**/*.ts", "telegram"),
  {
    // Console transports: the contrib logger's console sink and the two
    // manual smoke scripts print to stdout/stderr by design — they are not
    // TUI code paths (see packages/core/src/AGENTS.md delivery channels).
    files: [
      "packages/contrib/logger.ts",
      "packages/contrib/network-monitor/test/**/*.ts",
      "packages/contrib/test-repl.ts",
    ],
    rules: { "no-console": "off" },
  },
  {
    // Generated catalog data modules, rewritten whole by
    // packages/providers/scripts/generate-model-snapshots.mjs and never hand-edited:
    // their line count tracks how many models upstream serves, not code complexity.
    // Prettier still checks their formatting through prettier/prettier.
    files: [
      "packages/providers/venice-models-snapshot.ts",
      "packages/providers/commandcode-models-snapshot.ts",
    ],
    rules: { "max-lines": "off" },
  },
  ...(Object.keys(lineBudgetAllowlist).length > 0
    ? [
        {
          // Files already over the cap when the rule landed keep linting until
          // they are split. check-line-budget.mjs holds each entry to its
          // recorded count and retires it once the file is at or under its cap.
          files: Object.keys(lineBudgetAllowlist),
          rules: { "max-lines": "off" },
        },
      ]
    : []),
];
