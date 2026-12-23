// End to end on devnet for gated phases, through the HTTP layer (app.request)
// with real chain writes: the creator inscribes a wallet list and adds a list
// phase and a token phase with names; a listed wallet claims its pass and
// mints; an unlisted wallet is refused; a token holder mints in the token
// phase and is refused once the tokens are gone; a Core NFT holder mints in an
// NFT phase and is refused once the NFT moved; with --tm-collection and
// --tm-holder (a wallet holding a verified Token Metadata NFT of that
// collection) the same phase kind is run for Token Metadata.
//
//   bun --env-file=backend/.env.devnet backend/scripts/whitelist-e2e.ts --slug <slug> --admin ~/Desktop/deploy/deploy.json

import { parseArgs } from "node:util";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { strict as assert } from "node:assert";
import nacl from "tweetnacl";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, VersionedTransaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { burn, createMint, getOrCreateAssociatedTokenAccount, mintTo } from "@solana/spl-token";
import { writer } from "@iqlabs-official/solana-sdk";
import { createUmi } from "@metaplex-foundation/umi-bundle-defaults";
import { keypairIdentity, publicKey as umiPk, generateSigner } from "@metaplex-foundation/umi";
import { fromWeb3JsKeypair } from "@metaplex-foundation/umi-web3js-adapters";
import { createCollectionV2, createV2, transferV1 } from "@metaplex-foundation/mpl-core";
import { config } from "../src/config.ts";
import { dbRootSeed, feedSeed, userInventoryPda } from "../src/feed.ts";
import { getCollection } from "../src/collections.ts";
import { buildMerkleTree } from "../src/phases.ts";

const { values: a } = parseArgs({ options: { slug: { type: "string" }, admin: { type: "string" }, "tm-collection": { type: "string" }, "tm-holder": { type: "string" } } });
if (!a.slug || !a.admin) throw new Error("--slug and --admin required");
const col = getCollection(a.slug)!;
assert.ok(col, `collection ${a.slug} not in the backend DB`);
const connection = new Connection(config.rpcUrls[0], "confirmed");
const keypairAt = (path: string) => Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(path.replace(/^~/, process.env.HOME!), "utf8"))));
const admin = keypairAt(a.admin);
const CONF = { commitment: "confirmed", preflightCommitment: "confirmed" } as const;

const DERIVE_MESSAGE =
  "IQ6900 code-in burner v1. Sign to unlock your inscription wallet. This costs nothing and never leaves your browser.";
const burnerOf = (wallet: Keypair) =>
  Keypair.fromSeed(new Uint8Array(createHash("sha256").update(nacl.sign.detached(new TextEncoder().encode(DERIVE_MESSAGE), wallet.secretKey)).digest()));
const transfer = (from: Keypair, to: PublicKey, lamports: number) =>
  sendAndConfirmTransaction(connection, new Transaction().add(SystemProgram.transfer({ fromPubkey: from.publicKey, toPubkey: to, lamports })), [from], CONF);

async function main() {
  const { app } = await import("../src/server.ts");
  const req = async (path: string, method = "GET", body?: unknown) => {
    const res = await app.request(path, { method, headers: body ? { "content-type": "application/json" } : undefined, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text };
  };
  let passed = 0;
  const ok = (label: string) => { passed++; console.log(`ok ${label}`); };
  const sendLegacy = async (b64: string, signers: Keypair[]) => {
    const tx = Transaction.from(Buffer.from(b64, "base64"));
    tx.partialSign(...signers);
    const sig = await connection.sendRawTransaction(tx.serialize());
    await connection.confirmTransaction(sig, "confirmed");
    return sig;
  };

  // The whole mint for one wallet in one phase, the way the page does it.
  async function mint(wallet: Keypair, phaseId: number): Promise<{ status: number; error?: string; index?: number }> {
    const burner = burnerOf(wallet);
    const who = wallet.publicKey.toBase58();
    const live = (await req(`/c/${col.slug}/phase?wallet=${who}&phaseId=${phaseId}`)).json;
    if (!live.open) return { status: 403, error: live.reason };
    if (live.needsPass && !live.hasPass) {
      const claim = await req(`/c/${col.slug}/claim-pass`, "POST", { wallet: who, payer: burner.publicKey.toBase58(), phaseId });
      if (claim.status !== 200) return { status: claim.status, error: claim.json?.error };
      if (!claim.json.alreadyClaimed) await sendLegacy(claim.json.transaction, [burner]);
    }
    const depositSig = live.depositLamports > 0 ? await transfer(burner, new PublicKey(live.treasury), live.depositLamports) : undefined;
    const reserved = await req(`/c/${col.slug}/reserve`, "POST", { wallet: who, burner: burner.publicKey.toBase58(), depositSig, phaseId });
    if (reserved.status !== 200) return { status: reserved.status, error: reserved.json?.error };
    const { reservationId, index, arweaveId, imageMime } = reserved.json;
    const bytes = Buffer.from(await (await fetch(`${config.arweaveGateway}/${arweaveId}`)).arrayBuffer());
    const row = JSON.stringify({ kind: "image", body: `data:${imageMime};base64,${bytes.toString("base64")}`, who });
    const C = await writer.writeRow(connection, burner, dbRootSeed, feedSeed, row, false, [userInventoryPda(wallet.publicKey)]);
    const json = await req(`/c/${col.slug}/json/${index}?c=${C}`);
    const M = await writer.codeIn({ connection, signer: burner }, json.text, `nft-${C}.json`, 0, "json");
    const asset = Keypair.generate();
    const co = await req(`/c/${col.slug}/mint`, "POST", { reservationId, inscriptionSig: C, metaSig: M, asset: asset.publicKey.toBase58() });
    if (co.status !== 200) return { status: co.status, error: co.json?.error };
    const tx = VersionedTransaction.deserialize(Buffer.from(co.json.transaction, "base64"));
    tx.sign([burner, asset]);
    const sig = await connection.sendRawTransaction(tx.serialize());
    await connection.confirmTransaction(sig, "confirmed");
    return { status: 200, index };
  }

  // Wallets: one on the list, one holding the gate token, one with neither.
  const [listed, holder, outsider] = [Keypair.generate(), Keypair.generate(), Keypair.generate()];
  for (const w of [listed, holder]) await transfer(admin, burnerOf(w).publicKey, 0.12 * 1e9);
  ok("wallets funded");

  // 1. The creator inscribes the wallet list, and the phase carries its root.
  const tree = buildMerkleTree([listed.publicKey.toBase58(), Keypair.generate().publicKey.toBase58(), Keypair.generate().publicKey.toBase58()]);
  const listSig = await writer.codeIn({ connection, signer: admin }, tree.wallets.join("\n"), `allowlist-${col.slug}.txt`, 0, "text");
  ok(`wallet list inscribed -> ${listSig.slice(0, 12)}`);

  const gateMint = await createMint(connection, admin, admin.publicKey, null, 6, undefined, CONF);
  const holderAta = await getOrCreateAssociatedTokenAccount(connection, admin, gateMint, holder.publicKey, false, "confirmed", CONF);
  await mintTo(connection, admin, gateMint, holderAta.address, admin, 5000, [], CONF);

  // 2. Two phases in one admin-signed transaction, names in its memo.
  const built = await req("/creator/phases-tx", "POST", {
    collection: col.core_collection, admin: admin.publicKey.toBase58(),
    ops: [
      { op: "add", config: { name: "OG list", price: 5_000_000, perWallet: 1, gate: "merkle", root: tree.rootHex, listSig } },
      { op: "add", config: { name: "Whales", price: 7_000_000, gate: "token", mint: gateMint.toBase58(), minAmount: "1000" } },
    ],
  });
  assert.equal(built.status, 200, built.text);
  let last = "";
  for (const t of built.json.transactions) last = await sendLegacy(t, [admin]);
  const named = await req(`/c/${col.slug}/phases-landed`, "POST", { signature: last });
  assert.equal(named.status, 200, named.text);
  assert.equal(named.json.named, 2, "both names read from the memo");
  ok("phases added on chain, names recorded from the transaction memo");

  const view = (await req(`/c/${col.slug}/phase?wallet=${listed.publicKey.toBase58()}`)).json;
  const og = view.phases.find((p: any) => p.name === "OG list");
  const whales = view.phases.find((p: any) => p.name === "Whales");
  assert.ok(og && whales, "named phases are in the schedule");
  assert.equal(og.gate, "merkle");
  assert.equal(og.eligible, true, "listed wallet is eligible for the list phase");
  assert.equal(whales.eligible, false, "listed wallet holds no gate token");
  ok(`schedule: ${view.phases.map((p: any) => `${p.id}:${p.name}`).join(", ")}; default pick is phase ${view.phaseId}`);

  // 3. A stranger cannot name a creator's phases with someone else's transaction.
  const other = await req(`/c/${col.slug}/phases-landed`, "POST", { signature: listSig });
  assert.equal(other.status, 400, "a transaction that is not a phase change is refused");
  ok("names only come from the admin's own phase transaction");

  // 4. The list phase.
  const out = await req(`/c/${col.slug}/claim-pass`, "POST", { wallet: outsider.publicKey.toBase58(), payer: outsider.publicKey.toBase58(), phaseId: og.id });
  assert.equal(out.status, 403, "a wallet off the list gets no pass");
  const first = await mint(listed, og.id);
  assert.equal(first.status, 200, `list mint: ${first.error}`);
  ok(`listed wallet minted #${first.index} in the list phase`);
  const second = await mint(listed, og.id);
  assert.notEqual(second.status, 200, "one per wallet in this phase");
  ok(`second mint in the list phase refused: ${second.error}`);

  // 5. The token phase: holding is checked when minting, and again after the tokens are gone.
  const t1 = await mint(holder, whales.id);
  assert.equal(t1.status, 200, `token mint: ${t1.error}`);
  ok(`token holder minted #${t1.index} in the token phase`);
  await burn(connection, admin, holderAta.address, gateMint, holder, 4500, [], CONF);
  const t2 = await mint(holder, whales.id);
  assert.notEqual(t2.status, 200, "under the minimum after selling");
  ok(`after dropping under the minimum: ${t2.error}`);

  // 6. NFT phases. Holding is checked when minting; the NFT is not spent.
  const umiFor = (kp: Keypair) => createUmi(config.rpcUrls[0], { commitment: "confirmed" }).use(keypairIdentity(fromWeb3JsKeypair(kp)));
  const umi = umiFor(admin);
  const coreHolder = Keypair.generate(), gateCol = generateSigner(umi), gateAsset = generateSigner(umi);
  await transfer(admin, burnerOf(coreHolder).publicKey, 0.12 * 1e9);
  await transfer(admin, coreHolder.publicKey, 0.01 * 1e9);
  await createCollectionV2(umi, { collection: gateCol, name: "Gate", uri: "https://example.com/gate.json" }).sendAndConfirm(umi);
  await createV2(umi, { asset: gateAsset, collection: gateCol.publicKey, owner: umiPk(coreHolder.publicKey.toBase58()), name: "Gate #1", uri: "https://example.com/1.json" }).sendAndConfirm(umi);
  const tmHolder = a["tm-holder"] ? keypairAt(a["tm-holder"]) : null;
  if (tmHolder) await transfer(admin, burnerOf(tmHolder).publicKey, 0.12 * 1e9);

  const nftBuilt = await req("/creator/phases-tx", "POST", {
    collection: col.core_collection, admin: admin.publicKey.toBase58(),
    ops: [
      { op: "add", config: { name: "Core holders", price: 4_000_000, gate: "nft", collection: gateCol.publicKey } },
      ...(tmHolder ? [{ op: "add", config: { name: "TM holders", price: 4_000_000, gate: "nft", collection: a["tm-collection"] } }] : []),
    ],
  });
  assert.equal(nftBuilt.status, 200, nftBuilt.text);
  for (const t of nftBuilt.json.transactions) last = await sendLegacy(t, [admin]);
  assert.equal((await req(`/c/${col.slug}/phases-landed`, "POST", { signature: last })).status, 200);
  const nftView = (await req(`/c/${col.slug}/phase?wallet=${coreHolder.publicKey.toBase58()}`)).json.phases;
  const corePhase = nftView.find((p: any) => p.name === "Core holders"), tmPhase = nftView.find((p: any) => p.name === "TM holders");
  assert.equal(corePhase.eligible, true, "Core holder is eligible");
  if (tmPhase) assert.equal(tmPhase.eligible, false, "a Core NFT of another collection does not open the Token Metadata phase");
  ok("NFT phases added");

  for (const p of [corePhase, tmPhase].filter(Boolean)) {
    const no = await req(`/c/${col.slug}/reserve`, "POST", { wallet: outsider.publicKey.toBase58(), burner: outsider.publicKey.toBase58(), phaseId: p.id });
    assert.equal(no.status, 403, `${p.name}: a wallet without the NFT is refused (${no.text})`);
  }
  ok("wallets without the NFT are refused");

  const c1 = await mint(coreHolder, corePhase.id);
  assert.equal(c1.status, 200, `core nft mint: ${c1.error}`);
  ok(`Core NFT holder minted #${c1.index}`);
  if (tmHolder) {
    const m1 = await mint(tmHolder, tmPhase.id);
    assert.equal(m1.status, 200, `token metadata nft mint: ${m1.error}`);
    ok(`Token Metadata NFT holder minted #${m1.index}`);
  }
  await transferV1(umiFor(coreHolder), { asset: gateAsset.publicKey, collection: gateCol.publicKey, newOwner: umiPk(outsider.publicKey.toBase58()) }).sendAndConfirm(umiFor(coreHolder));
  const gone = await req(`/c/${col.slug}/reserve`, "POST", { wallet: coreHolder.publicKey.toBase58(), burner: burnerOf(coreHolder).publicKey.toBase58(), phaseId: corePhase.id });
  assert.equal(gone.status, 403, `after the NFT moved away: ${gone.text}`);
  ok(`after the NFT moved away: ${gone.json.error}`);

  console.log(`\n${passed} whitelist e2e checks passed`);
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
