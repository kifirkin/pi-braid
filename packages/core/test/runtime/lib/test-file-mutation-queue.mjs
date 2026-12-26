/**
 * FileMutationQueue error contract: a failed write rejects all waiters, removes
 * the temp file it created, and leaves the queue usable; flush/flushAll still
 * drain pending writes.
 *
 * Run: node --test test/runtime/lib/test-file-mutation-queue.mjs (after npm run build)
 */

import { test, after } from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const { FileMutationQueue } = await import(
  join(HERE, "..", "..", "..", "dist", "lib", "utils", "file-mutation-queue.js")
);

const root = mkdtempSync(join(tmpdir(), "file-mutation-queue-test-"));
after(() => rmSync(root, { recursive: true, force: true }));

function tempLeftovers(dir) {
  return readdirSync(dir).filter((name) => name.includes(".tmp"));
}

test("a failed write rejects, unlinks its temp file, and a later write succeeds", async () => {
  const queue = new FileMutationQueue({ dedupMs: 100 });
  const dir = mkdtempSync(join(root, "single-"));
  const target = join(dir, "target.json");
  // A directory at the target path makes rename of the temp file fail after
  // writeFile has already created it.
  mkdirSync(target);

  await assert.rejects(queue.write(target, { value: 1 }), /EISDIR|ENOTEMPTY|EPERM/);
  assert.deepEqual(tempLeftovers(dir), [], "the temp file it created was removed");
  assert.equal(queue.hasPending(target), false, "the queue is not left processing");

  rmSync(target, { recursive: true, force: true });
  await queue.write(target, { value: 2 });
  assert.deepEqual(JSON.parse(readFileSync(target, "utf-8")), { value: 2 });
});

test("every dedup waiter rejects when their shared write fails", async () => {
  const queue = new FileMutationQueue({ dedupMs: 100 });
  const dir = mkdtempSync(join(root, "dedup-"));
  const target = join(dir, "target.json");
  mkdirSync(target);

  const first = queue.write(target, { value: 1 });
  const second = queue.write(target, { value: 2 });
  const results = await Promise.allSettled([first, second]);

  assert.equal(results.length, 2);
  for (const result of results) {
    assert.equal(result.status, "rejected", "both dedup waiters see the failure");
    assert.ok(result.reason instanceof Error);
  }
  assert.deepEqual(tempLeftovers(dir), [], "the temp file it created was removed");
  assert.equal(queue.hasPending(target), false);

  rmSync(target, { recursive: true, force: true });
  await queue.write(target, { value: 3 });
  assert.deepEqual(JSON.parse(readFileSync(target, "utf-8")), { value: 3 });
});

test("flush and flushAll drain writes and later writes still land", async () => {
  const queue = new FileMutationQueue({ dedupMs: 100 });
  const dir = mkdtempSync(join(root, "flush-"));
  const first = join(dir, "first.json");
  const second = join(dir, "second.json");

  const firstWrite = queue.write(first, { id: 1 });
  const secondWrite = queue.write(second, { id: 2 });
  await queue.flushAll();
  await Promise.all([firstWrite, secondWrite]);
  assert.deepEqual(JSON.parse(readFileSync(first, "utf-8")), { id: 1 });
  assert.deepEqual(JSON.parse(readFileSync(second, "utf-8")), { id: 2 });

  const thirdWrite = queue.write(first, { id: 3 });
  await queue.flush(first);
  await thirdWrite;
  assert.deepEqual(JSON.parse(readFileSync(first, "utf-8")), { id: 3 });
  assert.deepEqual(tempLeftovers(dir), [], "no temp files remain");
});

test("flushAll resolves even when a queued write fails, and later writes work", async () => {
  const queue = new FileMutationQueue({ dedupMs: 100 });
  const dir = mkdtempSync(join(root, "flush-error-"));
  const failing = join(dir, "failing.json");
  const good = join(dir, "good.json");
  mkdirSync(failing);

  const badWrite = queue.write(failing, { id: 1 });
  const goodWrite = queue.write(good, { id: 2 });
  const badRejected = assert.rejects(badWrite);
  await queue.flushAll();
  await badRejected;
  await goodWrite;
  assert.deepEqual(JSON.parse(readFileSync(good, "utf-8")), { id: 2 });
  assert.deepEqual(tempLeftovers(dir), []);

  rmSync(failing, { recursive: true, force: true });
  await queue.write(failing, { id: 3 });
  assert.deepEqual(JSON.parse(readFileSync(failing, "utf-8")), { id: 3 });
});
