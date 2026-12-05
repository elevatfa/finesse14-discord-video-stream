import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const expected = "finesse14-discord-video-stream";
test("npm package and lockfiles use the requested install name", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  const lock = JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"));
  const bunLock = readFileSync(new URL("../bun.lock", import.meta.url), "utf8");
  assert.equal(pkg.name, expected);
  assert.equal(lock.name, expected);
  assert.equal(lock.packages[""].name, expected);
  assert.match(bunLock, /"name": "finesse14-discord-video-stream"/);
});
