import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import {
  CURATED_GAMES,
  DEFAULT_GAMES_DIR,
  buildDosboxConfig,
  discoverGames,
  dosboxBinary,
  launchGame,
  matchGame,
  normalizeGameName,
  prepareGameSession,
  stopGame,
} from "../games.mjs";

function tempRoot(t, prefix = "jev-games-test-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function putFile(root, relPath, content = "x") {
  const full = join(root, relPath);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
  return full;
}

function buildSyntheticLibrary(t) {
  const root = tempRoot(t, "jev-games-lib-");
  putFile(root, "PERSIA/PRINCE.EXE", "prince");
  putFile(root, "PERSIA/INSTALL.EXE", "installer bait");
  putFile(root, "PERSIA/SETUP.EXE", "setup bait");

  putFile(root, "DUNE2/DUNE2.EXE", "dune-big");
  putFile(root, "DUNE2/SETUP.EXE", "setup bait");
  putFile(root, "DUNE2/dunefix.exe", "fix");

  putFile(root, "CIVIL/CIV.EXE", "civ");

  putFile(root, "SUPLX/SUPAPL.BAT", "spfix");
  putFile(root, "SUPLX/SUPAPLEX/spfix63.exe", "nested-exe");

  putFile(root, "NFS/NFS.BAT", "TNFS SB");
  putFile(root, "NFS/TNFS.EXE", "tnfs");

  putFile(root, "Z/Z.BAT", "ZD");
  putFile(root, "Z/ZED.EXE", "zed");

  putFile(
    root,
    "MANIFEST/game.json",
    JSON.stringify({
      title: "Custom Game",
      exe: "custom.exe",
      aliases: ["cg"],
      cycles: 1234,
    }),
  );
  putFile(root, "MANIFEST/CUSTOM.EXE", "custom");
  putFile(root, "MANIFEST/BIGGER.EXE", "bigger");

  putFile(root, "RACER/a.exe", "small");
  putFile(root, "RACER/b.exe", "this is the larger executable");

  putFile(root, "SINGLE/runme.bat", "batch");
  putFile(root, "SINGLE/GAME.EXE", "exe");

  putFile(root, "BAIT/SETUP.EXE", "setup");
  putFile(root, "BAIT/INSTALL.EXE", "install");
  putFile(root, "EMPTY/.keep", "");
  putFile(root, ".HIDDEN/PRINCE.EXE", "hidden");
  putFile(root, "notadir.exe", "file");
  return root;
}

test("normalizeGameName collapses case, accents, punctuation and spacing", () => {
  assert.equal(normalizeGameName("  Prince of Persia! "), "prince of persia");
  assert.equal(normalizeGameName("Dune  II"), "dune ii");
  assert.equal(normalizeGameName("Café_Supaplex"), "cafe supaplex");
  assert.equal(normalizeGameName("DUNE-2"), "dune 2");
  assert.equal(normalizeGameName(""), "");
  assert.equal(normalizeGameName(null), "");
  assert.equal(normalizeGameName(undefined), "");
  assert.equal(normalizeGameName(42), "");
});

test("discoverGames finds synthetic games, honours manifest, curates and heuristics", (t) => {
  const root = buildSyntheticLibrary(t);
  const games = discoverGames({ rootDir: root, env: { HOME: root } });
  const byId = new Map(games.map((game) => [game.id, game]));

  assert.equal(DEFAULT_GAMES_DIR, "~/projects/dosbox");

  // Skipped entries
  assert.equal(byId.has("BAIT"), false);
  assert.equal(byId.has("EMPTY"), false);
  assert.equal(byId.has(".HIDDEN"), false);
  assert.equal(byId.has("notadir.exe"), false);
  assert.equal(
    byId.has("SUPAPLEX"),
    false,
    "only immediate subdirectories are scanned",
  );

  // Curated PERSIA
  const persia = byId.get("PERSIA");
  assert.ok(persia);
  assert.equal(persia.source, "curated");
  assert.equal(persia.title, "Prince of Persia");
  assert.equal(persia.exe, "PRINCE.EXE");
  assert.equal(persia.kind, "exe");
  assert.equal(persia.dir, join(root, "PERSIA"));
  assert.equal(persia.cycles, null);
  assert.equal(persia.prompt, null);
  assert.ok(persia.aliases.includes("prince"));
  assert.ok(persia.aliases.includes("persia"));
  assert.ok(persia.aliases.includes("PERSIA"));

  // Curated DUNE2 never chooses SETUP.EXE
  const dune = byId.get("DUNE2");
  assert.equal(dune.exe, "DUNE2.EXE");
  assert.ok(dune.aliases.includes("dune 2"));

  // Curated SUPLX picks the bat, and nested executable inside SUPAPLEX is ignored
  const suplx = byId.get("SUPLX");
  assert.equal(suplx.exe, "SUPAPL.BAT");
  assert.equal(suplx.kind, "bat");
  assert.equal(suplx.cycles, 2750);

  // Curated NFS and Z
  assert.equal(byId.get("NFS").exe, "NFS.BAT");
  assert.equal(byId.get("Z").exe, "Z.BAT");
  assert.equal(byId.get("Z").title, "Z");

  // Manifest override
  const manifest = byId.get("MANIFEST");
  assert.ok(manifest);
  assert.equal(manifest.source, "manifest");
  assert.equal(manifest.title, "Custom Game");
  assert.equal(manifest.exe, "CUSTOM.EXE", "actual on-disk case is preserved");
  assert.equal(manifest.cycles, 1234);
  assert.ok(manifest.aliases.includes("cg"));

  // Heuristic: largest exe
  const racer = byId.get("RACER");
  assert.equal(racer.source, "heuristic");
  assert.equal(racer.exe, "b.exe");
  assert.equal(racer.title, "RACER");
  assert.ok(racer.aliases.includes("racer"));

  // Heuristic: single bat wins over exe
  const single = byId.get("SINGLE");
  assert.equal(single.exe, "runme.bat");
  assert.equal(single.kind, "bat");
  assert.equal(single.title, "SINGLE");

  // Deterministic sort by title ascending
  const titles = games.map((game) => game.title);
  const sorted = [...titles].sort((a, b) => a.localeCompare(b, "en"));
  assert.deepEqual(titles, sorted);
});

test("discoverGames handles missing root, bad manifests, and curated exe fallback", (t) => {
  const root = tempRoot(t, "jev-games-edge-");
  assert.deepEqual(discoverGames({ rootDir: join(root, "missing") }), []);

  const notDir = putFile(root, "file.txt", "x");
  assert.deepEqual(discoverGames({ rootDir: notDir }), []);

  // Corrupt manifest falls through to curated
  putFile(root, "PERSIA/game.json", "{not json");
  putFile(root, "PERSIA/PRINCE.EXE", "prince");
  const persia = discoverGames({ rootDir: root }).find(
    (game) => game.id === "PERSIA",
  );
  assert.ok(persia);
  assert.equal(persia.source, "curated");
  assert.equal(persia.exe, "PRINCE.EXE");

  // Manifest naming missing exe falls through to curated metadata + heuristic exe
  const root2 = tempRoot(t, "jev-games-edge2-");
  putFile(
    root2,
    "DUNE2/game.json",
    JSON.stringify({ title: "X", exe: "NOPE.EXE" }),
  );
  putFile(root2, "DUNE2/PLAY.EXE", "play");
  putFile(root2, "DUNE2/SETUP.EXE", "setup");
  const dune = discoverGames({ rootDir: root2 }).find(
    (game) => game.id === "DUNE2",
  );
  assert.ok(dune);
  assert.equal(dune.source, "curated");
  assert.equal(dune.title, "Dune II");
  assert.equal(dune.exe, "PLAY.EXE");
});

test("discoverGames expands ~ and finds real dosbox library when present", (t) => {
  const home = tempRoot(t, "jev-games-home-");
  putFile(home, "dosbox/PERSIA/PRINCE.EXE", "prince");
  const viaEnv = discoverGames({ rootDir: "~/dosbox", env: { HOME: home } });
  assert.equal(viaEnv.length, 1);
  assert.equal(viaEnv[0].id, "PERSIA");
  assert.equal(viaEnv[0].dir, join(home, "dosbox", "PERSIA"));

  const realRoot = join(homedir(), "projects", "dosbox");
  if (!existsSync(realRoot)) {
    t.skip("real dosbox library is not present on this machine");
    return;
  }
  const realGames = discoverGames({ rootDir: realRoot });
  assert.ok(realGames.length >= 6);
  const ids = new Map(realGames.map((game) => [game.id, game]));
  assert.equal(ids.get("PERSIA")?.exe, "PRINCE.EXE");
  assert.equal(ids.get("DUNE2")?.exe, "DUNE2.EXE");
  assert.equal(ids.get("CIVIL")?.exe, "CIV.EXE");
  assert.equal(ids.get("SUPLX")?.exe, "SUPAPL.BAT");
  assert.equal(ids.get("Z")?.exe, "Z.BAT");
  assert.ok(["NFS.BAT", "NFSP.EXE"].includes(ids.get("NFS")?.exe));
});

test("matchGame resolves exact, prefix, substring, play wrappers, Russian and from paths", (t) => {
  const root = buildSyntheticLibrary(t);
  const games = discoverGames({ rootDir: root, env: { HOME: root } });

  assert.equal(matchGame("Prince of Persia", games)?.id, "PERSIA");
  assert.equal(matchGame("play Dune 2", games)?.id, "DUNE2");
  assert.equal(matchGame("Play dune", games)?.id, "DUNE2");
  assert.equal(matchGame("играть в supaplex", games)?.id, "SUPLX");
  assert.equal(matchGame("поиграй в civil", games)?.id, "CIVIL");
  assert.equal(matchGame("  prince  ", games)?.id, "PERSIA");
  assert.equal(matchGame("prin", games)?.id, "PERSIA");
  assert.equal(matchGame("persia", games)?.id, "PERSIA");
  assert.equal(matchGame("need for speed", games)?.id, "NFS");
  assert.equal(matchGame("z", games)?.id, "Z");
  assert.equal(matchGame("pizza", games), null);
  assert.equal(matchGame("zzzznope", games), null);
  assert.equal(matchGame("definitely-not-a-game", games), null);
  assert.equal(matchGame("", games), null);
  assert.equal(matchGame("prince", []), null);
  assert.equal(matchGame(null, games), null);

  // from clause (unquoted and quoted)
  const persiaDir = join(root, "PERSIA");
  const fromUnquoted = matchGame(`Prince of Persia from ${persiaDir}`, games);
  assert.ok(fromUnquoted);
  assert.equal(fromUnquoted.id, "PERSIA");
  assert.equal(fromUnquoted.dir, persiaDir);
  assert.equal(fromUnquoted.source, "curated");

  const customDir = join(root, "MANIFEST");
  const fromQuoted = matchGame(
    `anything at all from ${JSON.stringify(customDir)}`,
    games,
  );
  assert.ok(fromQuoted);
  assert.equal(fromQuoted.id, "MANIFEST");
  assert.equal(fromQuoted.title, "Custom Game");

  // Missing from path falls through to name matching
  assert.equal(
    matchGame("prince from /nonexistent/dir/xyz", games)?.id,
    "PERSIA",
  );

  // from path on a directory without a valid exe returns null
  const emptyDir = join(root, "EMPTY");
  assert.equal(matchGame(`whatever from ${emptyDir}`, games), null);

  // Tie-break: higher score, then shorter normalized title, then alphabetical
  const tieGames = [
    {
      id: "long",
      title: "Dune II",
      dir: "/x",
      exe: "a.exe",
      aliases: ["dune"],
      kind: "exe",
    },
    {
      id: "short",
      title: "Dune",
      dir: "/x",
      exe: "b.exe",
      aliases: ["dune"],
      kind: "exe",
    },
  ];
  assert.equal(matchGame("dune", tieGames)?.id, "short");
});

test("dosboxBinary prefers env override and falls back to known paths", () => {
  const found = dosboxBinary({
    env: { DOSBOX_X_BIN: "  /custom/dosbox-x  " },
    existsSyncFn: (p) => p === "/custom/dosbox-x",
  });
  assert.equal(found, "/custom/dosbox-x");

  // Override that does not exist falls through
  const fallback = dosboxBinary({
    env: { DOSBOX_X_BIN: "/missing/dosbox" },
    existsSyncFn: (p) => p === "/opt/homebrew/bin/dosbox-x",
  });
  assert.equal(fallback, "/opt/homebrew/bin/dosbox-x");

  // Earlier fallback path wins
  const firstFallback = dosboxBinary({
    env: {},
    existsSyncFn: (p) =>
      p === "/usr/local/bin/dosbox-x" || p === "/usr/bin/dosbox",
  });
  assert.equal(firstFallback, "/usr/local/bin/dosbox-x");

  assert.equal(dosboxBinary({ env: {}, existsSyncFn: () => false }), null);
});

test("buildDosboxConfig emits a valid conf and rejects unsafe values", () => {
  const conf = buildDosboxConfig({
    mountPath: "/tmp/jev run/",
    cdDir: "PERSIA",
    exeCommand: "PRINCE.EXE",
  });
  assert.match(conf, /\[sdl\]/);
  assert.match(conf, /fullscreen = false/);
  assert.match(conf, /windowresolution = 960x600/);
  assert.match(conf, /quit warning = false/);
  assert.match(conf, /cycles = fixed 3000/);
  assert.match(conf, /nosound = false/);
  assert.match(conf, /mount c "\/tmp\/jev run\/"/);
  assert.match(conf, /^c:$/m);
  assert.match(conf, /^cd PERSIA$/m);
  assert.match(conf, /^PRINCE\.EXE$/m);
  assert.match(conf, /^EXIT$/m);
  assert.ok(conf.endsWith("\n"));

  const custom = buildDosboxConfig({
    mountPath: "C:\\Games\\Dune",
    cdDir: null,
    exeCommand: "DUNE2.EXE",
    cycles: 1234,
    sound: false,
    windowWidth: 1024,
    windowHeight: 768,
    quitWarning: true,
  });
  assert.match(custom, /mount c "C:\/Games\/Dune"/);
  assert.match(custom, /cycles = fixed 1234/);
  assert.match(custom, /nosound = true/);
  assert.match(custom, /windowresolution = 1024x768/);
  assert.match(custom, /quit warning = true/);
  assert.doesNotMatch(custom, /^cd /m);
  assert.match(custom, /^DUNE2\.EXE$/m);

  const noCd = buildDosboxConfig({
    mountPath: "/tmp/x",
    cdDir: "",
    exeCommand: "Z.BAT",
  });
  assert.doesNotMatch(noCd, /^cd /m);

  assert.throws(
    () => buildDosboxConfig({ mountPath: "/tmp/x", exeCommand: "A.EXE\nEXIT" }),
    /invalid conf field: exeCommand/,
  );
  assert.throws(
    () => buildDosboxConfig({ mountPath: "/tmp/x", exeCommand: "A.EXE\r" }),
    /invalid conf field: exeCommand/,
  );
  assert.throws(
    () => buildDosboxConfig({ mountPath: '/tmp/"x"', exeCommand: "A.EXE" }),
    /invalid conf field: mountPath/,
  );
  assert.throws(
    () =>
      buildDosboxConfig({
        mountPath: "/tmp/x",
        cdDir: "A\nB",
        exeCommand: "A.EXE",
      }),
    /invalid conf field: cdDir/,
  );
  assert.throws(
    () => buildDosboxConfig({ mountPath: "/tmp/x", exeCommand: 'A".EXE' }),
    /invalid conf field: exeCommand/,
  );
  assert.throws(
    () =>
      buildDosboxConfig({
        mountPath: "/tmp/x",
        exeCommand: "A.EXE",
        cycles: 99,
      }),
    /invalid conf field: cycles/,
  );
  assert.throws(
    () =>
      buildDosboxConfig({
        mountPath: "/tmp/x",
        exeCommand: "A.EXE",
        cycles: 1500.5,
      }),
    /invalid conf field: cycles/,
  );
  assert.throws(
    () =>
      buildDosboxConfig({
        mountPath: "/tmp/x",
        exeCommand: "A.EXE",
        windowWidth: 319,
      }),
    /invalid conf field: windowWidth/,
  );
  assert.throws(
    () =>
      buildDosboxConfig({
        mountPath: "/tmp/x",
        exeCommand: "A.EXE",
        windowHeight: 319,
      }),
    /invalid conf field: windowHeight/,
  );
  assert.throws(
    () => buildDosboxConfig({ mountPath: "", exeCommand: "A.EXE" }),
    /invalid conf field: mountPath/,
  );
});

test("prepareGameSession copies the game into an isolated work root", (t) => {
  const gameRoot = tempRoot(t, "jev-games-src-");
  const baseWorkRoot = tempRoot(t, "jev-games-work-");
  putFile(gameRoot, "PRINCE.EXE", "original-prince");
  putFile(gameRoot, "DATA/LEVEL1.DAT", "level");

  const prep = prepareGameSession(
    { id: "PERSIA", dir: gameRoot, exe: "PRINCE.EXE", cycles: 2500 },
    {
      baseWorkRoot,
      cycles: 1500,
      sound: false,
      windowWidth: 1024,
      windowHeight: 720,
      quitWarning: true,
    },
  );
  t.after(() => rmSync(prep.workRoot, { recursive: true, force: true }));

  assert.ok(prep.workRoot.startsWith(baseWorkRoot));
  assert.equal(prep.copyDir, join(prep.workRoot, "PERSIA"));
  assert.equal(
    readFileSync(join(prep.copyDir, "PRINCE.EXE"), "utf8"),
    "original-prince",
  );
  assert.equal(
    readFileSync(join(prep.copyDir, "DATA", "LEVEL1.DAT"), "utf8"),
    "level",
  );

  // Editing the copy must not touch the original
  writeFileSync(join(prep.copyDir, "PRINCE.EXE"), "changed");
  assert.equal(
    readFileSync(join(gameRoot, "PRINCE.EXE"), "utf8"),
    "original-prince",
  );

  assert.ok(existsSync(prep.savesDir));
  assert.ok(existsSync(prep.confPath));
  const conf = readFileSync(prep.confPath, "utf8");
  assert.match(conf, /cycles = fixed 1500/);
  assert.match(conf, /nosound = true/);
  assert.match(conf, /windowresolution = 1024x720/);
  assert.match(conf, /quit warning = true/);
  assert.match(conf, /^cd PERSIA$/m);
  assert.match(conf, /^PRINCE\.EXE$/m);

  assert.deepEqual(prep.binaryArgs, [
    "-conf",
    prep.confPath,
    "-nopromptfolder",
    "-defaultmapper",
    "-exit",
    "-savedir",
    prep.savesDir,
  ]);

  // Falls back to game.cycles when option cycles is null
  const prep2 = prepareGameSession(
    { id: "GAME2", dir: gameRoot, exe: "PRINCE.EXE", cycles: 2500 },
    { baseWorkRoot, cycles: null },
  );
  t.after(() => rmSync(prep2.workRoot, { recursive: true, force: true }));
  assert.match(readFileSync(prep2.confPath, "utf8"), /cycles = fixed 2500/);
  assert.match(readFileSync(prep2.confPath, "utf8"), /^cd GAME2$/m);
});

test("prepareGameSession rejects invalid input and oversized games without leftovers", (t) => {
  const gameRoot = tempRoot(t, "jev-games-src2-");
  const baseWorkRoot = tempRoot(t, "jev-games-work2-");
  putFile(gameRoot, "BIG.BIN", Buffer.alloc(100));

  assert.throws(
    () => prepareGameSession(null, { baseWorkRoot }),
    /invalid_game/,
  );
  assert.throws(
    () => prepareGameSession({ dir: "", exe: "X.EXE" }, { baseWorkRoot }),
    /invalid_game/,
  );
  assert.throws(
    () => prepareGameSession({ dir: gameRoot, exe: "" }, { baseWorkRoot }),
    /invalid_game/,
  );
  assert.throws(
    () =>
      prepareGameSession(
        { dir: join(baseWorkRoot, "missing"), exe: "X.EXE" },
        { baseWorkRoot },
      ),
    /game_dir_not_found/,
  );
  const filePath = putFile(baseWorkRoot, "notadir.txt", "x");
  assert.throws(
    () => prepareGameSession({ dir: filePath, exe: "X.EXE" }, { baseWorkRoot }),
    /game_dir_not_found/,
  );

  assert.throws(
    () =>
      prepareGameSession(
        { id: "BIG", dir: gameRoot, exe: "BIG.BIN" },
        { baseWorkRoot, maxCopyBytes: 10 },
      ),
    /game_too_large/,
  );
  const leftovers = readdirSync(baseWorkRoot).filter((name) =>
    name.startsWith("jev-game-run-"),
  );
  assert.deepEqual(leftovers, []);
});

test("launchGame spawns detached with file descriptors and cleans up on spawn failure", (t) => {
  const gameRoot = tempRoot(t, "jev-games-launch-");
  const baseWorkRoot = tempRoot(t, "jev-games-launch-work-");
  putFile(gameRoot, "PRINCE.EXE", "prince");

  let captured = null;
  const fakeChild = {
    pid: 4242,
    unrefCalled: false,
    unref() {
      this.unrefCalled = true;
    },
  };
  const fakeSpawn = (bin, args, options) => {
    captured = { bin, args, options };
    return fakeChild;
  };

  const handle = launchGame(
    { id: "PERSIA", dir: gameRoot, exe: "PRINCE.EXE" },
    {
      binary: "/fake/dosbox-x",
      baseWorkRoot,
      env: { HOME: "/tmp/home", CUSTOM_VAR: "1" },
      spawnImpl: fakeSpawn,
      cycles: 2000,
    },
  );
  t.after(() => rmSync(handle.workRoot, { recursive: true, force: true }));

  assert.ok(captured);
  assert.equal(captured.bin, "/fake/dosbox-x");
  assert.equal(captured.args[0], "-conf");
  assert.equal(captured.args[1], handle.confPath);
  assert.equal(captured.args[2], "-nopromptfolder");
  assert.equal(captured.args[3], "-defaultmapper");
  assert.equal(captured.args[4], "-exit");
  assert.equal(captured.args[5], "-savedir");
  assert.equal(captured.args[6], handle.savesDir);
  assert.equal(captured.options.detached, true);
  assert.deepEqual(
    captured.options.stdio.slice(1).map((v) => typeof v),
    ["number", "number"],
  );
  assert.equal(captured.options.stdio[0], "ignore");
  assert.equal(captured.options.env.CUSTOM_VAR, "1");
  assert.equal(fakeChild.unrefCalled, true);

  assert.equal(handle.pid, 4242);
  assert.equal(handle.binary, "/fake/dosbox-x");
  assert.equal(handle.app, "dosbox-x");
  assert.ok(
    typeof handle.startedAt === "string" && handle.startedAt.length > 0,
  );
  assert.ok(handle.workRoot.startsWith(baseWorkRoot));
  assert.ok(existsSync(handle.confPath));
  assert.ok(existsSync(handle.stdoutLog));
  assert.ok(existsSync(handle.stderrLog));
  assert.match(readFileSync(handle.confPath, "utf8"), /cycles = fixed 2000/);

  assert.equal(handle.child, fakeChild);
  assert.equal(Object.keys(handle).includes("child"), false);
  assert.equal(JSON.stringify(handle).includes('"child"'), false);

  // Spawn failure cleans up the work directory
  let spawnError = null;
  try {
    launchGame(
      { id: "PERSIA", dir: gameRoot, exe: "PRINCE.EXE" },
      {
        binary: "/fake/dosbox-x",
        baseWorkRoot,
        spawnImpl: () => {
          throw new Error("spawn boom");
        },
      },
    );
  } catch (err) {
    spawnError = err;
  }
  assert.ok(spawnError);
  assert.match(spawnError.message, /spawn boom/);
  const leftovers = readdirSync(baseWorkRoot).filter(
    (name) =>
      name.startsWith("jev-game-run-") &&
      join(baseWorkRoot, name) !== handle.workRoot,
  );
  assert.deepEqual(leftovers, []);
});

test("stopGame sends SIGTERM, escalates to SIGKILL, is idempotent and tolerates null", async (t) => {
  const workRoot = tempRoot(t, "jev-games-stop-");
  mkdirSync(join(workRoot, "run"), { recursive: true });
  putFile(workRoot, "run/file.txt", "data");

  // Process that dies on SIGTERM
  {
    let alive = true;
    const sigs = [];
    const killImpl = (pid, sig) => {
      if (sig === 0) {
        if (!alive) {
          const err = new Error("ESRCH");
          err.code = "ESRCH";
          throw err;
        }
        return true;
      }
      sigs.push(sig);
      if (sig === "SIGTERM") alive = false;
    };
    const handle = { pid: 5001, workRoot };
    const result = await stopGame(handle, {
      killImpl,
      sleepImpl: async () => {},
      timeoutMs: 300,
    });
    assert.deepEqual(result, {
      ok: true,
      pid: 5001,
      sigkillUsed: false,
      exitedAfterSigterm: true,
      workDirRemoved: true,
    });
    assert.deepEqual(sigs, ["SIGTERM"]);
    assert.equal(existsSync(workRoot), false);

    // Idempotent second call
    const again = await stopGame(handle, {
      killImpl,
      sleepImpl: async () => {},
      timeoutMs: 300,
    });
    assert.deepEqual(again, {
      ok: true,
      alreadyStopped: true,
      pid: 5001,
      sigkillUsed: false,
      exitedAfterSigterm: true,
      workDirRemoved: false,
    });
    assert.deepEqual(sigs, ["SIGTERM"], "second stop sends no signals");
  }

  // Stubborn process that ignores SIGTERM until SIGKILL
  {
    const workRoot2 = tempRoot(t, "jev-games-stop2-");
    mkdirSync(join(workRoot2, "run"), { recursive: true });
    let alive = true;
    const sigs = [];
    const killImpl = (pid, sig) => {
      if (sig === 0) {
        if (!alive) {
          const err = new Error("ESRCH");
          err.code = "ESRCH";
          throw err;
        }
        return true;
      }
      sigs.push(sig);
      if (sig === "SIGKILL") alive = false;
    };
    const result = await stopGame(
      { pid: 5002, workRoot: workRoot2 },
      {
        killImpl,
        sleepImpl: async () => {},
        timeoutMs: 150,
        removeWorkDir: false,
      },
    );
    assert.deepEqual(result, {
      ok: true,
      pid: 5002,
      sigkillUsed: true,
      exitedAfterSigterm: false,
      workDirRemoved: false,
    });
    assert.deepEqual(sigs, ["SIGTERM", "SIGKILL"]);
    assert.equal(existsSync(workRoot2), true);
  }

  // Already-dead process: no signals
  {
    const sigs = [];
    const killImpl = (pid, sig) => {
      if (sig === 0) {
        const err = new Error("ESRCH");
        err.code = "ESRCH";
        throw err;
      }
      sigs.push(sig);
    };
    const result = await stopGame(
      { pid: 5003 },
      {
        killImpl,
        sleepImpl: async () => {},
        timeoutMs: 100,
        removeWorkDir: false,
      },
    );
    assert.deepEqual(result, {
      ok: true,
      pid: 5003,
      sigkillUsed: false,
      exitedAfterSigterm: true,
      workDirRemoved: false,
    });
    assert.deepEqual(sigs, []);
  }

  // Null handle never throws
  assert.deepEqual(await stopGame(null, { sleepImpl: async () => {} }), {
    ok: true,
    pid: null,
    sigkillUsed: false,
    exitedAfterSigterm: true,
    workDirRemoved: false,
  });

  // Invalid pid is tolerated
  assert.deepEqual(await stopGame({ pid: 0 }, { sleepImpl: async () => {} }), {
    ok: true,
    pid: 0,
    sigkillUsed: false,
    exitedAfterSigterm: true,
    workDirRemoved: false,
  });

  // Cleanup failure reports an error string instead of throwing
  {
    const handle = { pid: 5004, workRoot: "/nonexistent-work-root-xyz" };
    const result = await stopGame(handle, {
      sleepImpl: async () => {},
      killImpl: (pid, sig) => {
        if (sig === 0) {
          const err = new Error("ESRCH");
          err.code = "ESRCH";
          throw err;
        }
      },
      existsSyncFn: () => true,
      rmSyncFn: () => {
        throw new Error("cannot remove");
      },
      timeoutMs: 0,
      removeWorkDir: true,
    });
    assert.equal(result.ok, true);
    assert.equal(result.workDirRemoved, false);
    assert.equal(result.workDirError, "cannot remove");
  }
});

test("CURATED_GAMES entries are unique by directory and have valid shapes", () => {
  const dirs = CURATED_GAMES.map((game) => game.dirName.toUpperCase());
  assert.equal(new Set(dirs).size, dirs.length);
  for (const game of CURATED_GAMES) {
    assert.ok(game.title && typeof game.title === "string");
    assert.match(game.exe, /\.(exe|bat|com)$/i);
    assert.ok(Array.isArray(game.aliases) && game.aliases.length > 0);
  }
});
