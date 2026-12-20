// Create the Phases account for registries that predate phases: one open phase
// at the price the registry holds. The instruction is permissionless and only
// copies the registry, so any funded keypair can pay. Standalone on purpose (no
// backend config, no registrar key).
//
// Where the registries come from, one of:
//   --db <sqlite>        the backend's own database (run on its host). Complete.
//   --registries a,b,c   explicit registry addresses.
//   --api <url>          GET /c of a running backend. /c hides collections the
//                        caller's country may not see, so prefer --db for a rollout.
//
//   bun backend/scripts/init-phases.ts --db backend/.data/nft.sqlite \
//     --rpc https://solana-rpc.publicnode.com --payer ~/Desktop/deploy/deploy.json [--dry]

import * as anchor from "@coral-xyz/anchor";
import { Database } from "bun:sqlite";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values: a } = parseArgs({
  options: {
    db: { type: "string" }, registries: { type: "string" }, api: { type: "string" },
    rpc: { type: "string" }, payer: { type: "string" }, dry: { type: "boolean", default: false },
  },
});
if ([a.db, a.registries, a.api].filter(Boolean).length !== 1 || !a.rpc || !a.payer) {
  throw new Error("pass exactly one of --db, --registries, --api, plus --rpc and --payer");
}
const home = (p: string) => p.replace(/^~/, homedir());

const registries: string[] = a.db
  ? new Database(home(a.db), { readonly: true }).query<{ registry: string }, []>("SELECT registry FROM collection").all().map((r) => r.registry)
  : a.registries
    ? a.registries.split(",").map((s) => s.trim()).filter(Boolean)
    : ((await (await fetch(`${a.api}/c`)).json()) as { collections: { registry: string }[] }).collections.map((c) => c.registry);

const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(home(a.payer), "utf8"))));
const connection = new Connection(a.rpc, "confirmed");
const idl = JSON.parse(readFileSync(join(import.meta.dir, "../../target/idl/iq_inscription_nft.json"), "utf8"));
const program = new anchor.Program(idl, new anchor.AnchorProvider(connection, new anchor.Wallet(payer), { commitment: "confirmed" }));

for (const address of registries) {
  const registry = new PublicKey(address);
  const info = await connection.getAccountInfo(registry);
  if (!info) {
    console.log(`${address}: not on chain, skipped`);
    continue;
  }
  // Fixed offsets of the Registry account: max_supply at 138, price at 146.
  if (info.data.readUInt32LE(138) === 0) {
    console.log(`${address}: single registry, no phases`);
    continue;
  }
  const phases = PublicKey.findProgramAddressSync([Buffer.from("phases"), registry.toBuffer()], program.programId)[0];
  if (!(await connection.getAccountInfo(phases))) {
    if (a.dry) {
      console.log(`${address}: would create ${phases.toBase58()}`);
      continue;
    }
    const ix = await program.methods
      .initPhases()
      .accountsStrict({ payer: payer.publicKey, registry, phases, systemProgram: SystemProgram.programId })
      .instruction();
    const sig = await sendAndConfirmTransaction(connection, new Transaction().add(ix), [payer]);
    console.log(`${address}: created ${phases.toBase58()} in ${sig}`);
  }
  // Whether just created or already there: the first phase must carry the registry price.
  const acc: any = await (program.account as any).phases.fetch(phases);
  const registryPrice = info.data.readBigUInt64LE(146).toString();
  const phasePrice = acc.phases[0].config.price.toString();
  console.log(`${address}: ${acc.phases.length} phase(s), phase ${acc.phases[0].id} price ${phasePrice}, registry price ${registryPrice} ${phasePrice === registryPrice ? "OK" : "MISMATCH"}`);
}
