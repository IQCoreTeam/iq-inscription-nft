import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@solana/web3.js";
import { createHash } from "node:crypto";

// Real SQLite and creator code, isolated from operator keys and databases.
const dir = mkdtempSync(join(tmpdir(), "nft-creator-test-"));
process.env.DB_PATH = join(dir, "test.sqlite");
process.env.REGISTRAR_KEYPAIR = join(dir, "registrar.json");
writeFileSync(process.env.REGISTRAR_KEYPAIR, JSON.stringify(Array.from(Keypair.generate().secretKey)));
const { db } = await import("./db.ts");
// bun test runs every file in one process, so the first file's DB_PATH is the
// one db.ts opens: start from empty tables instead of closing or deleting the
// database, which would break whichever file runs next.
for (const t of ["sale", "slot", "returned", "reservation", "allowlist", "item", "collection"]) db.run(`DELETE FROM ${t}`);
const { recordCollection, stageCollection } = await import("./creator.ts");
const { listCollections } = await import("./collections.ts");

const spec = { slug: "regression", name: "Test", symbol: "TEST", description: "", price: 0, deposit: 0, royaltyBps: 0, sequential: true, currency: "SOL" };
const item = (index: number) => ({ index, name: `Item ${index}`, bytes: Buffer.alloc(0), mime: "image/png", template: {} });
function args(indices: number[]) {
  const items = indices.map(item);
  return {
    spec, items, collectionPubkey: Keypair.generate().publicKey, registry: Keypair.generate().publicKey,
    creatorPubkey: Keypair.generate().publicKey, manifestSig: "manifest", metaSig: "metadata",
    staged: { seed: Buffer.alloc(32), shuffleCommit: "commit", manifestHash: "hash", manifestJson: "", collectionJson: "", itemCount: items.length,
      manifestItems: items.map(it => ({ index: it.index, name: it.name, image_sha256: "image", image_mime: it.mime, meta_sha256: "meta", arweave_id: "arweave" })) },
  };
}

test("failed item insert rolls back all rows and allows the next transaction", () => {
  try {
    expect(() => recordCollection(args([1, 1]))).toThrow();
    expect(db.inTransaction).toBe(false);
    expect(db.query("SELECT * FROM collection").all()).toHaveLength(0);
    expect(db.query("SELECT * FROM item").all()).toHaveLength(0);
    db.run("BEGIN IMMEDIATE"); db.run("COMMIT");
    recordCollection(args([1, 2]));
    expect(db.query("SELECT * FROM collection").all()).toHaveLength(1);
    expect(db.query("SELECT * FROM item").all()).toHaveLength(2);
  } finally {
    if (db.inTransaction) db.run("ROLLBACK");
    db.run("DELETE FROM item"); db.run("DELETE FROM collection");
  }
});

for (const indices of [[1, 1], [0], [-1], [1.5], [2], [1, 3], [NaN], [Infinity]]) {
  test(`reject invalid indices before uploading: ${indices}`, async () => {
    await expect(stageCollection(spec, indices.map(item))).rejects.toThrow(/indices must be unique integers from 1 to/);
  });
}
test("single collection can stage without items", async () => {
  expect((await stageCollection(spec, [])).itemCount).toBe(0);
});

test("stage API rejects duplicate and invalid indices with HTTP 400", async () => {
  const { app } = await import("./server.ts");
  for (const indices of [[1, 1], [0], [-1], [1.5], [2], [1, 3], [null], ["bad"]]) {
    const response = await app.request("/creator/stage", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...spec, creator: Keypair.generate().publicKey.toBase58(), items: indices.map(index => ({ index, name: "Test" })) }),
    });
    expect(response.status).toBe(400);
    expect((await response.json()).error).toMatch(/indices must be unique integers/);
  }
  const response = await app.request("/creator/stage", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...spec, creator: Keypair.generate().publicKey.toBase58(), single: true, items: [] }),
  });
  expect(response.status).toBe(200);
  expect((await response.json()).itemCount).toBe(0);
});

test("creator storage stages verified bytes without a server upload wallet", async () => {
  const { app } = await import("./server.ts");
  const { config } = await import("./config.ts");
  const { deployFee } = await import("./creator.ts");
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1uQAAAAASUVORK5CYII=", "base64");
  const imageSha256 = createHash("sha256").update(png).digest("hex");
  let reads = 0;
  let hold: Promise<void> | undefined;
  let onRead: (() => void) | undefined;
  const gateway = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      reads++;
      onRead?.();
      if (new URL(request.url).pathname === "/" + "B".repeat(43)) return new Response("not indexed", { status: 404 });
      await hold;
      return new Response(png);
    },
  });
  const before = {
    arweaveGateway: config.arweaveGateway,
    arweaveKeypairPath: config.arweaveKeypairPath,
    requireCreatorStorage: config.requireCreatorStorage,
  };
  Object.assign(config, {
    arweaveGateway: `http://127.0.0.1:${gateway.port}`,
    arweaveKeypairPath: join(dir, "must-not-read-this-key.json"),
    requireCreatorStorage: true,
  });
  const creator = Keypair.generate().publicKey.toBase58();
  const post = (path: string, body: object) => app.request("/creator/stage" + path, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  try {
    expect((await post("", { ...spec, creator, items: [{index: 1}] })).status).toBe(403);
    expect((await post("/begin", { ...spec, creator })).status).toBe(403);
    const begun = await post("/begin", { ...spec, creator, storage: "creator", itemCount: 2 });
    expect(begun.status).toBe(200);
    const { stagingId } = await begun.json();
    const ref = { index: 1, name: "Example", arweaveId: "F63K5osak8kuCSci3TVom2NyV1KSWMzbiPVa9VsHV9nb", imageSha256, mime: "image/png", bytes: png.length, template: { description: "Exact bytes" } };
    const batch = (items: object[]) => post("/references", { stagingId, items });
    expect((await post("/batch", { stagingId, items: [{index: 1}] })).status).toBe(403);
    expect((await batch([{ ...ref, arweaveId: "https://example.com/path" }])).status).toBe(400);
    expect(reads).toBe(0);
    expect((await batch([ref, { ...ref, index: 2, arweaveId: "B".repeat(43) }])).status).toBe(503);
    expect((await post("/finish", { stagingId })).status).toBe(409);
    expect((await batch([{ ...ref, imageSha256: "0".repeat(64) }])).status).toBe(400);
    expect((await batch([{ ...ref, bytes: png.length - 1 }])).status).toBe(400);
    expect((await batch([{ ...ref, mime: "image/webp" }])).status).toBe(400);

    const { promise, resolve } = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    onRead = started.resolve;
    hold = promise;
    try {
      const first = batch([ref]);
      await started.promise;
      expect((await batch([ref])).status).toBe(503);
      expect((await post("/finish", { stagingId })).status).toBe(409);
      resolve();
      expect(await (await first).json()).toEqual({ received: 1 });
    } finally {
      resolve();
    }
    const acceptedReads = reads;
    expect(await (await batch([ref])).json()).toEqual({ received: 1 });
    expect((await batch([{ ...ref, name: "Changed" }])).status).toBe(409);
    expect(reads).toBe(acceptedReads);
    expect(await (await batch([{ ...ref, index: 2, name: "Second" }])).json()).toEqual({ received: 2 });
    const finished = await post("/finish", { stagingId });
    expect(finished.status).toBe(200);
    const result = await finished.json();
    expect(result.deployFeeLamports).toBe(deployFee(2));
    expect(JSON.parse(result.manifestJson).items.map((row: { image_sha256: string }) => row.image_sha256)).toEqual([imageSha256, imageSha256]);
    expect(await (await post("/finish", { stagingId })).json()).toEqual(result);
    expect((await batch([ref])).status).toBe(404);
  } finally {
    Object.assign(config, before);
    await gateway.stop(true);
  }
});

// A fresh launch is activity too: it must not sink below every collection that
// ever had a mint, or creators cannot find what they just deployed.
test("accepts default and env-configured Irys CDN suffixes and digest aliases while rejecting spoofed redirects", async () => {
  const { parseStorageReferences, verifyStorageReference } = await import("./creator-storage.ts");
  const { config } = await import("./config.ts");
  const { utils } = await import("@coral-xyz/anchor");
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a1uQAAAAASUVORK5CYII=", "base64");
  const id = "F63K5osak8kuCSci3TVom2NyV1KSWMzbiPVa9VsHV9nb";
  const alias = Buffer.from(utils.bytes.bs58.decode(id)).toString("base64url");
  const [ref] = parseStorageReferences([{
    index: 1, name: "Example", arweaveId: id, imageSha256: createHash("sha256").update(png).digest("hex"),
    mime: "image/png", bytes: png.length, template: {},
  }], 1);
  const net = config.irysDevnet ? "devnet" : "mainnet";
  const otherNet = config.irysDevnet ? "mainnet" : "devnet";
  const sandbox = "a".repeat(52);
  const defaultCdn = `https://${sandbox}.${net}-1.datasprite-cdn.com/`;
  const originalFetch = globalThis.fetch;
  const originalEnv = process.env.IRYS_ALLOWED_CDN_SUFFIXES;
  let location = defaultCdn + id + "/";
  let responseBytes = png;
  let calls: string[] = [];
  try {
    globalThis.fetch = Object.assign(async (input: URL | Request | string) => {
      calls.push(String(input));
      return calls.length === 1 ? Response.redirect(location, 307) : new Response(responseBytes);
    }, { preconnect: originalFetch.preconnect });

    // 1. Default datasprite-cdn.com redirect succeeds for base58 ID and base64url alias of the same digest.
    delete process.env.IRYS_ALLOWED_CDN_SUFFIXES;
    expect((await verifyStorageReference(ref!, new AbortController().signal)).index).toBe(1);
    expect(calls).toEqual([config.arweaveGateway + "/" + id, location]);

    calls = [];
    expect((await verifyStorageReference({ ...ref!, arweaveId: alias }, new AbortController().signal)).index).toBe(1);
    expect(calls).toEqual([config.arweaveGateway + "/" + alias, location]);

    // Base64url alias redirected to a different digest is rejected before the second fetch.
    location = defaultCdn + utils.bytes.bs58.encode(Buffer.alloc(32, 7)) + "/";
    calls = [];
    await expect(verifyStorageReference({ ...ref!, arweaveId: alias }, new AbortController().signal)).rejects.toThrow("storage gateway unavailable");
    expect(calls).toHaveLength(1);

    // 2. Rotated custom CDN suffix configured via IRYS_ALLOWED_CDN_SUFFIXES succeeds.
    process.env.IRYS_ALLOWED_CDN_SUFFIXES = "rotated-cdn.example, edge-us.custom-irys.net";
    location = `https://${sandbox}.${net}-2.rotated-cdn.example/${id}/`;
    calls = [];
    expect((await verifyStorageReference(ref!, new AbortController().signal)).index).toBe(1);
    expect(calls).toEqual([config.arweaveGateway + "/" + id, location]);

    // Digest cross-encoding check also works across rotated custom CDN suffixes.
    calls = [];
    expect((await verifyStorageReference({ ...ref!, arweaveId: alias }, new AbortController().signal)).index).toBe(1);
    expect(calls).toEqual([config.arweaveGateway + "/" + alias, location]);

    // 3-label explicit node suffix also works if Irys changes the <network>-<n> prefix.
    location = `https://${sandbox}.edge-us.custom-irys.net/${id}`;
    calls = [];
    expect((await verifyStorageReference(ref!, new AbortController().signal)).index).toBe(1);
    expect(calls).toEqual([config.arweaveGateway + "/" + id, location]);

    // Hash/byte verification still rejects tampered bytes on an allowed rotated CDN.
    responseBytes = Buffer.from(png);
    responseBytes[responseBytes.length - 1] ^= 0xff;
    calls = [];
    await expect(verifyStorageReference(ref!, new AbortController().signal)).rejects.toThrow("image bytes or format do not match");
    expect(calls).toHaveLength(2);
    responseBytes = png;

    // 3. Evil / spoofed / wrong-network / wrong-path / non-HTTPS redirects are rejected before second fetch.
    const rejectedLocations = [
      `https://${sandbox}.${net}-1.evil.example/${id}/`,
      `https://${sandbox}.${net}-1.evilrotated-cdn.example/${id}/`,
      `https://${sandbox}.${otherNet}-1.rotated-cdn.example/${id}/`,
      `http://${sandbox}.${net}-1.rotated-cdn.example/${id}/`,
      `https://${sandbox}.${net}-1.rotated-cdn.example/different-id/`,
      `https://${sandbox}.${net}-1.rotated-cdn.example/${id}/?x=1`,
      `https://rotated-cdn.example/${id}/`,
    ];
    for (const bad of rejectedLocations) {
      location = bad;
      calls = [];
      await expect(verifyStorageReference(ref!, new AbortController().signal)).rejects.toThrow("storage gateway unavailable");
      expect(calls).toHaveLength(1);
    }

    // Invalid single-label TLD or wildcard env entries never open arbitrary redirects.
    process.env.IRYS_ALLOWED_CDN_SUFFIXES = "com, *";
    location = `https://${sandbox}.${net}-1.evil.com/${id}/`;
    calls = [];
    await expect(verifyStorageReference(ref!, new AbortController().signal)).rejects.toThrow("storage gateway unavailable");
    expect(calls).toHaveLength(1);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalEnv === undefined) delete process.env.IRYS_ALLOWED_CDN_SUFFIXES;
    else process.env.IRYS_ALLOWED_CDN_SUFFIXES = originalEnv;
  }
});

test("collections list by latest activity, launch or mint", () => {
  const record = (slug: string, createdAt: number, lastMintAt: number) => {
    recordCollection({ ...args([1]), spec: { ...spec, slug } });
    db.run("UPDATE collection SET created_at = ?2, last_mint_at = ?3 WHERE slug = ?1", [slug, createdAt, lastMintAt]);
  };
  try {
    record("old-minted-recently", 10, 200);
    record("minted-a-while-ago", 50, 80);
    record("just-launched", 100, 0);
    expect(listCollections().map((c) => c.slug)).toEqual(["old-minted-recently", "just-launched", "minted-a-while-ago"]);
  } finally {
    db.run("DELETE FROM item"); db.run("DELETE FROM collection");
  }
});

test("a deploy repays its storage to the upload wallet and the rest of the fee to the treasury", async () => {
  const { SystemProgram, SystemInstruction } = await import("@solana/web3.js");
  const { config } = await import("./config.ts");
  const { buildDeploy, deployCharge, deployFee } = await import("./creator.ts");
  const { PLATFORM_TREASURY } = await import("./program.ts");
  const upload = Keypair.generate();
  const keyPath = join(dir, "upload.json");
  writeFileSync(keyPath, JSON.stringify(Array.from(upload.secretKey)));
  const before = config.arweaveKeypairPath;
  config.arweaveKeypairPath = keyPath;
  try {
    // 100 items: fee 0.01 + 100 * 0.0003 = 0.04 SOL. Storage 1,000,000 lamports + 10%.
    expect(deployCharge(100, 1_000_000)).toEqual({ upload: 1_100_000, platform: deployFee(100) - 1_100_000 });
    // Storage that costs more than the fee: the creator pays the storage, the platform nothing.
    expect(deployCharge(1, 50_000_000)).toEqual({ upload: 55_000_000, platform: 0 });
    expect(deployCharge(0, 0)).toEqual({ upload: 0, platform: deployFee(0) });

    const payer = Keypair.generate().publicKey;
    const transfers = async (uploadLamports: number) => {
      const { tx } = await buildDeploy({
        connection: { rpcEndpoint: "http://127.0.0.1:1" } as any, creatorPubkey: Keypair.generate().publicKey, payerPubkey: payer,
        collectionPubkey: Keypair.generate().publicKey, spec: { ...spec, slug: "split" }, itemCount: 100, uploadLamports,
        manifestHash: "00".repeat(32), manifestSig: "", shuffleCommit: "00".repeat(32), metaSig: "5".repeat(88),
      });
      return tx.instructions.filter((ix) => ix.programId.equals(SystemProgram.programId) && SystemInstruction.decodeInstructionType(ix) === "Transfer")
        .map((ix) => { const t = SystemInstruction.decodeTransfer(ix); return [t.fromPubkey.toBase58(), t.toPubkey.toBase58(), Number(t.lamports)]; });
    };
    expect(await transfers(1_000_000)).toEqual([
      [payer.toBase58(), upload.publicKey.toBase58(), 1_100_000],
      [payer.toBase58(), PLATFORM_TREASURY.toBase58(), deployFee(100) - 1_100_000],
    ]);
    // Nothing stored (a single registry): the whole fee is the platform's, as before.
    expect(await transfers(0)).toEqual([[payer.toBase58(), PLATFORM_TREASURY.toBase58(), deployFee(100)]]);
  } finally { config.arweaveKeypairPath = before; }
});
