import { expect, spyOn, test } from "bun:test";
import * as anchor from "@coral-xyz/anchor";
import { Database } from "bun:sqlite";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Connection, Keypair, PublicKey, Transaction } from "@solana/web3.js";

// Shared SQLite process setup (matches creator.test.ts / geo.test.ts / landed.test.ts).
const dir = mkdtempSync(join(tmpdir(), "nft-phases-hardening-"));
process.env.DB_PATH = join(dir, "test.sqlite");
process.env.REGISTRAR_KEYPAIR = join(dir, "registrar.json");
writeFileSync(process.env.REGISTRAR_KEYPAIR, JSON.stringify(Array.from(Keypair.generate().secretKey)));

const { db, migrateDb, nowSec } = await import("./db.ts");
const { config } = await import("./config.ts");
const { recordCollection } = await import("./creator.ts");
const { reserve } = await import("./allocator.ts");
const { markAwaitingSubmit, markCancelled, getReservation } = await import("./reservations.ts");
const { buildRegisterItemIx, fetchPhases, phasesOf, program } = await import("./program.ts");
const { assetUri } = await import("./metadata.ts");
const { reconcile } = await import("./reconciler.ts");
const { app } = await import("./server.ts");
const { loadTargetsFromApi, loadTargetsFromDb } = await import("../scripts/init-phases.ts");

const NVDA = "NVDAVuiB7hwd3m5Wa1JuHNovPaPG6BH1QNztbKFxNjv";

function registryBytes(maxSupply: number, treasury: PublicKey, minted = 0): Buffer {
  const bitmapLen = Math.ceil(maxSupply / 8);
  const buf = Buffer.alloc(291 + 32 + 4 + bitmapLen);
  treasury.toBuffer().copy(buf, 106);
  buf.writeUInt32LE(maxSupply, 138);
  buf.writeUInt32LE(minted, 142);
  buf.writeUInt32LE(bitmapLen, 291 + 32);
  return buf;
}

async function encodePhases(
  registry: PublicKey,
  phases: Array<{
    id?: number;
    minted?: number;
    price?: string | number;
    startAt?: string | number;
    endAt?: string | number;
    maxMints?: number;
    perWallet?: number;
    gate?: any;
  }>
): Promise<Buffer> {
  return program.coder.accounts.encode("phases", {
    bump: 255,
    registry,
    nextId: phases.length,
    phases: phases.map((p, i) => ({
      id: p.id ?? i,
      minted: p.minted ?? 0,
      config: {
        price: new anchor.BN(String(p.price ?? 0)),
        startAt: new anchor.BN(String(p.startAt ?? 0)),
        endAt: new anchor.BN(String(p.endAt ?? 0)),
        maxMints: p.maxMints ?? 0,
        perWallet: p.perWallet ?? 0,
        gate: p.gate ?? { open: {} },
      },
    })),
  });
}

function addTestCollection(slug: string, opts: { count?: number; price?: number; currency?: string; treasury?: PublicKey } = {}) {
  const count = opts.count ?? 5;
  const registry = Keypair.generate().publicKey;
  const collectionPubkey = Keypair.generate().publicKey;
  const treasury = opts.treasury ?? Keypair.generate().publicKey;
  const items = Array.from({ length: count }, (_, i) => ({
    index: i + 1,
    name: `Item ${i + 1}`,
    bytes: Buffer.alloc(0),
    mime: "image/png",
    template: {},
  }));
  recordCollection({
    spec: {
      slug,
      name: slug,
      symbol: "PH",
      description: "",
      price: opts.price ?? 0,
      royaltyBps: 0,
      sequential: true,
      currency: opts.currency ?? "SOL",
    },
    items,
    collectionPubkey,
    registry,
    creatorPubkey: treasury,
    manifestSig: "manifest",
    metaSig: "metadata",
    staged: {
      seed: Buffer.alloc(32),
      shuffleCommit: "commit",
      manifestHash: "hash",
      manifestJson: "",
      collectionJson: "",
      itemCount: count,
      uploadLamports: 0,
      manifestItems: items.map((it) => ({
        index: it.index,
        name: it.name,
        image_sha256: "image",
        image_mime: it.mime,
        meta_sha256: "meta",
        arweave_id: "arweave",
      })),
    },
  });
  return {
    row: db.query("SELECT * FROM collection WHERE slug = ?").get(slug) as any,
    registry,
    collectionPubkey,
    treasury,
  };
}

function cleanupSlug(slug: string) {
  for (const t of ["sale", "slot", "returned", "reservation", "allowlist", "item", "collection"]) {
    db.run(`DELETE FROM ${t} WHERE slug = ?`, [slug]);
  }
}

test("allocator enforces phase max_mints against live reserved + awaiting_submit rows", async () => {
  const slug = "phase-cap-test";
  const { row, registry, treasury } = addTestCollection(slug, { count: 5, price: 0 });
  const phasesPda = phasesOf(registry);
  // maxMints = 3, minted = 1 -> only 2 live slots remain in phase 0.
  const phasesBuf = await encodePhases(registry, [{ id: 0, minted: 1, maxMints: 3, price: 0 }]);
  const regBuf = registryBytes(5, treasury, 1);

  const spy = spyOn(Connection.prototype, "getAccountInfo").mockImplementation(async (addr: PublicKey) => ({
    data: addr.equals(phasesPda) ? phasesBuf : regBuf,
  }) as any);
  const burner = Keypair.generate().publicKey.toBase58();

  try {
    const r1 = await reserve(row, Keypair.generate().publicKey.toBase58(), burner, null);
    markAwaitingSubmit(r1.reservationId, "C1", "M1", Keypair.generate().publicKey.toBase58());
    const r2 = await reserve(row, Keypair.generate().publicKey.toBase58(), burner, null);

    // Phase is now full (1 minted + 1 awaiting_submit + 1 reserved = 3).
    await expect(reserve(row, Keypair.generate().publicKey.toBase58(), burner, null)).rejects.toMatchObject({ status: 409 });

    // /c/:slug/phase also reports closed before a client sends any deposit.
    const phaseRes = await app.request(`/c/${slug}/phase`);
    expect(phaseRes.status).toBe(200);
    expect(await phaseRes.json()).toMatchObject({ open: false });

    // Cancelling one reservation frees a phase slot; two concurrent requests
    // racing for that last slot must serialize inside BEGIN IMMEDIATE (1 wins, 1 gets 409).
    markCancelled(getReservation(r2.reservationId)!);
    let arrived = 0;
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    spy.mockImplementation(async (addr: PublicKey) => {
      if (addr.equals(phasesPda)) return { data: phasesBuf } as any;
      arrived++;
      await barrier;
      return { data: regBuf } as any;
    });
    const racing = [
      reserve(row, Keypair.generate().publicKey.toBase58(), burner, null),
      reserve(row, Keypair.generate().publicKey.toBase58(), burner, null),
    ];
    for (let i = 0; i < 100 && arrived < 2; i++) await Bun.sleep(1);
    expect(arrived).toBe(2);
    release();
    const settled = await Promise.allSettled(racing);
    expect(settled.filter((s) => s.status === "fulfilled")).toHaveLength(1);
    const rejected = settled.find((s) => s.status === "rejected") as PromiseRejectedResult | undefined;
    expect(rejected?.reason?.status).toBe(409);
  } finally {
    spy.mockRestore();
    cleanupSlug(slug);
  }
});

test("allocator enforces reservationTtlSeconds safety buffer before phase endAt", async () => {
  const slug = "phase-end-margin-test";
  const { row, registry, treasury } = addTestCollection(slug, { count: 3, price: 0 });
  const phasesPda = phasesOf(registry);
  const regBuf = registryBytes(3, treasury, 0);
  const now = nowSec();
  let phasesBuf = await encodePhases(registry, [{ id: 0, endAt: now + config.reservationTtlSeconds - 10 }]);

  const spy = spyOn(Connection.prototype, "getAccountInfo").mockImplementation(async (addr: PublicKey) => ({
    data: addr.equals(phasesPda) ? phasesBuf : regBuf,
  }) as any);
  const burner = Keypair.generate().publicKey.toBase58();

  try {
    // Inside the safety buffer: rejected before deposit and reported closed by /phase.
    await expect(reserve(row, Keypair.generate().publicKey.toBase58(), burner, null)).rejects.toMatchObject({ status: 403 });
    const closedRes = await app.request(`/c/${slug}/phase`);
    expect(closedRes.status).toBe(200);
    expect(await closedRes.json()).toMatchObject({ open: false });

    // Outside the safety buffer: accepted.
    phasesBuf = await encodePhases(registry, [{ id: 0, endAt: now + config.reservationTtlSeconds + 120 }]);
    const openRes = await app.request(`/c/${slug}/phase`);
    expect(openRes.status).toBe(200);
    expect(await openRes.json()).toMatchObject({ open: true, phaseId: 0 });
    const held = await reserve(row, Keypair.generate().publicKey.toBase58(), burner, null);
    expect(held.index).toBe(1);
  } finally {
    spy.mockRestore();
    cleanupSlug(slug);
  }
});

test("db migration backfills in-flight reservation.price_lamports without touching later free reservations", () => {
  const preDb = new Database(":memory:");
  try {
    preDb.exec(`
      CREATE TABLE collection (
        slug TEXT PRIMARY KEY,
        price_lamports INTEGER NOT NULL
      );
      CREATE TABLE listing (
        slug TEXT NOT NULL,
        asset TEXT NOT NULL,
        PRIMARY KEY (slug, asset)
      );
      CREATE TABLE reservation (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL,
        item_index INTEGER NOT NULL,
        wallet TEXT NOT NULL,
        burner TEXT NOT NULL,
        deposit_sig TEXT,
        state TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      INSERT INTO collection (slug, price_lamports) VALUES ('paid-col', 50000000), ('free-col', 0);
      INSERT INTO reservation (id, slug, item_index, wallet, burner, state, created_at, expires_at) VALUES
        ('r-reserved', 'paid-col', 1, 'w', 'b', 'reserved', 1, 999),
        ('r-awaiting', 'paid-col', 2, 'w', 'b', 'awaiting_submit', 1, 999),
        ('r-expired',  'paid-col', 3, 'w', 'b', 'expired', 1, 2),
        ('r-free',     'free-col', 1, 'w', 'b', 'reserved', 1, 999);
    `);

    migrateDb(preDb);

    const rows = preDb
      .query<{ id: string; price_lamports: number }, []>("SELECT id, price_lamports FROM reservation ORDER BY id")
      .all();
    expect(rows).toEqual([
      { id: "r-awaiting", price_lamports: 50_000_000 },
      { id: "r-expired", price_lamports: 0 },
      { id: "r-free", price_lamports: 0 },
      { id: "r-reserved", price_lamports: 50_000_000 },
    ]);

    // A later free-phase reservation on a paid collection keeps price_lamports = 0 across restarts.
    preDb.run(
      `INSERT INTO reservation (id, slug, item_index, wallet, burner, state, created_at, expires_at, phase_id, price_lamports)
       VALUES ('r-free-phase', 'paid-col', 4, 'w', 'b', 'reserved', 2, 999, 1, 0)`
    );
    migrateDb(preDb);
    expect(
      preDb.query<{ price_lamports: number }, [string]>("SELECT price_lamports FROM reservation WHERE id = ?").get("r-free-phase")
    ).toEqual({ price_lamports: 0 });
  } finally {
    preDb.close();
  }
});

test("reconciler syncs rotated registry.treasury into SQLite", async () => {
  const slug = "reconciler-treasury-sync";
  const oldTreasury = Keypair.generate().publicKey;
  const newTreasury = Keypair.generate().publicKey;
  addTestCollection(slug, { count: 2, price: 0, treasury: oldTreasury });

  const accountData = new Map<string, Buffer>();
  for (const row of db.query<{ slug: string; registry: string; max_supply: number; treasury: string; price_lamports: number }, []>(
    "SELECT slug, registry, max_supply, treasury, price_lamports FROM collection WHERE max_supply > 0"
  ).all()) {
    const regPk = new PublicKey(row.registry);
    const treasuryPk = row.slug === slug ? newTreasury : new PublicKey(row.treasury);
    accountData.set(regPk.toBase58(), registryBytes(row.max_supply, treasuryPk, 0));
    accountData.set(phasesOf(regPk).toBase58(), await encodePhases(regPk, [{ id: 0, price: row.price_lamports }]));
  }

  const accSpy = spyOn(Connection.prototype, "getAccountInfo").mockImplementation(async (addr: PublicKey) => {
    const data = accountData.get(addr.toBase58());
    return data ? ({ data } as any) : null;
  });
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async () =>
    new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    })
  );

  try {
    expect((db.query("SELECT treasury FROM collection WHERE slug = ?").get(slug) as any).treasury).toBe(oldTreasury.toBase58());
    const report = await reconcile();
    expect(report.collections).toBeGreaterThanOrEqual(1);
    expect((db.query("SELECT treasury FROM collection WHERE slug = ?").get(slug) as any).treasury).toBe(newTreasury.toBase58());
  } finally {
    accSpy.mockRestore();
    fetchSpy.mockRestore();
    cleanupSlug(slug);
  }
});

test("fetchPhases decodes >53-bit u64/i64 values safely via rpcpool", async () => {
  const registry = Keypair.generate().publicKey;
  const phasesPda = phasesOf(registry);
  const phasesBuf = await encodePhases(registry, [
    { id: 0, price: "18446744073709551615", startAt: "0", endAt: "9223372036854775807", maxMints: 10 },
  ]);

  const spy = spyOn(Connection.prototype, "getAccountInfo").mockImplementation(async (addr: PublicKey) => {
    expect(addr.equals(phasesPda)).toBe(true);
    return { data: phasesBuf } as any;
  });

  try {
    const phases = await fetchPhases(registry);
    expect(phases).toHaveLength(1);
    expect(phases[0].priceRaw).toBe("18446744073709551615");
    expect(phases[0].endAt).toBe(Number.MAX_SAFE_INTEGER);
    expect(phases[0].startAt).toBe(0);
  } finally {
    spy.mockRestore();
  }
});

test("SPL + Pass register_item fits <= 1232 bytes with 80-byte name and free SPL omits token accounts", async () => {
  const collection = Keypair.generate().publicKey;
  const treasury = Keypair.generate().publicKey;
  const minter = Keypair.generate();
  const owner = Keypair.generate().publicKey;
  const asset = Keypair.generate();
  const pass = Keypair.generate().publicKey;
  // Real production URI lengths: 130 bytes on devnet, 126 bytes on mainnet.
  const prodUri = assetUri("1".repeat(88));
  expect(prodUri.length).toBeGreaterThanOrEqual(126);

  const paidIx = await buildRegisterItemIx(
    { collection, treasury, currencyMint: NVDA },
    {
      phaseId: 1,
      price: 100_000_000,
      index: 42,
      contentHash: new Uint8Array(32).fill(7),
      inscriptionSig: new Uint8Array(64).fill(8),
      metaSig: new Uint8Array(64).fill(9),
      name: "N".repeat(80),
      uri: prodUri,
      minter: minter.publicKey,
      owner,
      asset: asset.publicKey,
      pass,
    }
  );
  // Treasury (index 9) and platform_treasury (index 10) must be omitted (programId placeholder, read-only).
  expect(paidIx.keys[9].pubkey.equals(config.programId)).toBe(true);
  expect(paidIx.keys[9].isWritable).toBe(false);
  expect(paidIx.keys[10].pubkey.equals(config.programId)).toBe(true);
  expect(paidIx.keys[10].isWritable).toBe(false);

  const tx = new Transaction().add(paidIx);
  tx.feePayer = minter.publicKey;
  tx.recentBlockhash = Keypair.generate().publicKey.toBase58();
  tx.sign(minter, config.registrar, asset);
  const size = tx.serialize().length;
  expect(size).toBeLessThanOrEqual(1232);

  // Free SPL phase (price === 0): omits both SOL treasuries and all 5 SPL accounts.
  const freeIx = await buildRegisterItemIx(
    { collection, treasury, currencyMint: NVDA },
    {
      phaseId: 1,
      price: 0,
      index: 43,
      contentHash: new Uint8Array(32).fill(7),
      inscriptionSig: new Uint8Array(64).fill(8),
      metaSig: new Uint8Array(64).fill(9),
      name: "N".repeat(80),
      uri: prodUri,
      minter: minter.publicKey,
      owner,
      asset: asset.publicKey,
      pass,
    }
  );
  for (const idx of [9, 10, 13, 14, 15, 16, 17]) {
    expect(freeIx.keys[idx].pubkey.equals(config.programId)).toBe(true);
    expect(freeIx.keys[idx].isWritable).toBe(false);
  }

  // Paid SOL phase: passes treasury and platform_treasury as writable and omits SPL accounts.
  const paidSolIx = await buildRegisterItemIx(
    { collection, treasury, currencyMint: null },
    {
      phaseId: 0,
      price: 50_000_000,
      index: 44,
      contentHash: new Uint8Array(32).fill(7),
      inscriptionSig: new Uint8Array(64).fill(8),
      metaSig: new Uint8Array(64).fill(9),
      name: "N".repeat(80),
      uri: prodUri,
      minter: minter.publicKey,
      owner,
      asset: asset.publicKey,
      pass,
    }
  );
  expect(paidSolIx.keys[9].pubkey.equals(treasury)).toBe(true);
  expect(paidSolIx.keys[9].isWritable).toBe(true);
  expect(paidSolIx.keys[10].isWritable).toBe(true);
  for (const idx of [13, 14, 15, 16, 17]) {
    expect(paidSolIx.keys[idx].pubkey.equals(config.programId)).toBe(true);
    expect(paidSolIx.keys[idx].isWritable).toBe(false);
  }
});

test("init-phases reads all collections from SQLite and refuses geo-filtered API responses by default", async () => {
  const sol = addTestCollection("init-sol", { count: 2, currency: "SOL" });
  const stock = addTestCollection("init-stock", { count: 2, currency: NVDA });
  try {
    const fromDb = loadTargetsFromDb(config.dbPath);
    const slugs = fromDb.map((t) => t.slug);
    expect(slugs).toContain("init-sol");
    expect(slugs).toContain("init-stock");

    const filteredFetch = (async (url: string) => {
      if (String(url).endsWith("/health")) {
        return new Response(JSON.stringify({ ok: true, stocks: false, country: "US" }), { status: 200 });
      }
      return new Response(JSON.stringify({ collections: [{ slug: "init-sol", registry: sol.registry.toBase58(), maxSupply: 2 }] }), { status: 200 });
    }) as any;

    await expect(loadTargetsFromApi("https://nft.iqlabs.dev", false, filteredFetch)).rejects.toThrow(/geo-filtered/);
    const explicit = await loadTargetsFromApi("https://nft.iqlabs.dev", true, filteredFetch);
    expect(explicit.map((t) => t.slug)).toEqual(["init-sol"]);
  } finally {
    cleanupSlug("init-sol");
    cleanupSlug("init-stock");
    void stock;
  }
});
