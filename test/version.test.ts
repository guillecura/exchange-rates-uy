import { test } from "node:test";
import assert from "node:assert/strict";
import { VERSION, archiveUrls, forgetArchive, ipcUrls, pastMarketTable } from "../src/index.ts";
import { COPIES, copies, packageVersion } from "../scripts/version.ts";

test("one version: package.json's, and every copy of it says the same (scripts/version.ts writes them)", () => {
  const version = packageVersion();
  assert.equal(VERSION, version);
  assert.equal(COPIES.length, 6);
  for (const [file, says] of Object.entries(copies())) assert.equal(says, version, `${file} says ${says}, package.json ${version}`);
});

test("the archive is read at this version, on npm and at its tag, never a floating one", async () => {
  assert.deepEqual(archiveUrls("2026-11"), [
    `https://cdn.jsdelivr.net/npm/exchange-rates-uy@${VERSION}/data/market/2026-11.json`,
    `https://raw.githubusercontent.com/guillecura/exchange-rates-uy/v${VERSION}/data/market/2026-11.json`,
  ]);
  forgetArchive();
  const asked: string[] = [];
  // jsDelivr fails, so the repository's tag is read too: both at this version.
  const fetcher = (async (input: RequestInfo | URL) => {
    const url = String(input);
    asked.push(url);
    if (url.startsWith("https://cdn.jsdelivr.net/")) return new Response("", { status: 503 });
    return Response.json({ base: "USD", month: "2025-06", days: { "2025-06-15": { USD: 1, UYU: 40.15 } } });
  }) as typeof fetch;
  const t = await pastMarketTable("2025-06-15", fetcher);
  assert.equal(t?.perUsd.UYU, 40.15);
  assert.deepEqual(asked, archiveUrls("2025-06"));
  assert.ok(asked.every((u) => u.includes(VERSION) && !u.includes("@1/") && !u.includes("/main/")), asked.join(" "));
  forgetArchive();
});

test("the IPC's own copy is this version's, on npm and at its tag (read only when the newest release's cannot be)", () => {
  assert.deepEqual(ipcUrls(), [
    `https://cdn.jsdelivr.net/npm/exchange-rates-uy@${VERSION}/data/ipc.json`,
    `https://raw.githubusercontent.com/guillecura/exchange-rates-uy/v${VERSION}/data/ipc.json`,
  ]);
});
