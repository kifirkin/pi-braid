/**
 * state-paths-cases-hostile.ts — the hostile-HOME refusal cases of
 * state-paths.test.ts (cases 5 and 5b): a hostile HOME ("" / "." / relative)
 * refuses every default in a child, and a relative BRAID_HOME with an
 * absolute HOME refuses the same way without creating the default tree.
 *
 * Called from state-paths.test.ts; not a runnable entry point.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

export interface HostileHomeDeps {
  check: (name: string, cond: boolean, detail?: string) => void;
  REGISTER: string;
  HOSTILE_DRIVER: string;
}

export function runHostileHomeCases(deps: HostileHomeDeps): void {
  const { check, REGISTER, HOSTILE_DRIVER } = deps;

  // 5. a hostile HOME refuses every default (and the real writer refuses)
  for (const hostile of ["", ".", "rel-home"]) {
    const hostileCwd = fs.mkdtempSync(
      path.join(os.tmpdir(), "contrib-hostile-cwd-"),
    );
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: hostile };
    delete env.BRAID_HOME;
    try {
      const r = spawnSync(
        "node",
        ["--experimental-strip-types", "--import", REGISTER, HOSTILE_DRIVER],
        { cwd: hostileCwd, env, encoding: "utf8", timeout: 120_000 },
      );
      const lines = (r.stdout ?? "").trim().split("\n").filter(Boolean);
      let json: any = null;
      if (lines.length > 0) {
        try {
          json = JSON.parse(lines[lines.length - 1]);
        } catch {
          // leave json null
        }
      }
      const label = `hostile HOME ${JSON.stringify(hostile)}`;
      check(
        `${label}: child exits 0`,
        r.status === 0,
        (r.stderr ?? "").slice(0, 400),
      );
      for (const [name, value] of Object.entries(json?.paths ?? {})) {
        check(
          `${label}: ${name} refuses (null)`,
          value === null,
          String(value),
        );
      }
      check(
        `${label}: the real writer refuses`,
        json?.saved === null,
        JSON.stringify(json?.saved),
      );
      check(
        `${label}: the cwd gained nothing`,
        fs.readdirSync(hostileCwd).length === 0,
        fs.readdirSync(hostileCwd).join(","),
      );
    } finally {
      fs.rmSync(hostileCwd, { recursive: true, force: true });
    }
  }

  // 5b. the override leg carries the same rule, and this is the writer-level
  // half of the mirror suite's matrix: the suite pins the accessor's refusal,
  // this drives the writer that consumes it. HOME is absolute here, so a
  // writer folded to the module-load default writes the default tree under
  // that HOME rather than into the cwd - hence the extra tree check.
  {
    const relCwd = fs.mkdtempSync(
      path.join(os.tmpdir(), "contrib-relpin-cwd-"),
    );
    const relHome = fs.mkdtempSync(
      path.join(os.tmpdir(), "contrib-relpin-home-"),
    );
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: relHome,
      BRAID_HOME: "rel-pin",
    };
    try {
      const r = spawnSync(
        "node",
        ["--experimental-strip-types", "--import", REGISTER, HOSTILE_DRIVER],
        { cwd: relCwd, env, encoding: "utf8", timeout: 120_000 },
      );
      const lines = (r.stdout ?? "").trim().split("\n").filter(Boolean);
      let json: any = null;
      if (lines.length > 0) {
        try {
          json = JSON.parse(lines[lines.length - 1]);
        } catch {
          // leave json null
        }
      }
      check(
        "BRAID_HOME=rel-pin: child exits 0",
        r.status === 0,
        (r.stderr ?? "").slice(0, 400),
      );
      for (const [name, value] of Object.entries(json?.paths ?? {})) {
        check(
          `BRAID_HOME=rel-pin: ${name} refuses (null)`,
          value === null,
          String(value),
        );
      }
      check(
        "BRAID_HOME=rel-pin: the real writer refuses",
        json?.saved === null,
        JSON.stringify(json?.saved),
      );
      check(
        "BRAID_HOME=rel-pin: the cwd gained nothing",
        fs.readdirSync(relCwd).length === 0,
        fs.readdirSync(relCwd).join(","),
      );
      check(
        "BRAID_HOME=rel-pin: the default tree under HOME was not created",
        !fs.existsSync(path.join(relHome, ".pi", "agent", "braid")),
        path.join(relHome, ".pi", "agent", "braid"),
      );
    } finally {
      fs.rmSync(relCwd, { recursive: true, force: true });
      fs.rmSync(relHome, { recursive: true, force: true });
    }
  }
}
