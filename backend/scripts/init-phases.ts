// Create the Phases account for registries that predate phases: one open phase
// at the price the registry holds. The instruction is permissionless and only
// copies the registry, so any funded keypair can pay. Standalone on purpose (no
// backend config, no registrar key): it reads the collection list from the API.
//
//   bun backend/scripts/init-phases.ts --api https://nft.iqlabs.dev \
//     --rpc https://solana-rpc.publicnode.com --payer ~/Desktop/deploy/deploy.json [--dry]

import * as anchor from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";

const { values: a } = parseArgs({
  options: { api: { type: "string" }, rpc: { type: "string" }, payer: { type: "string" }, dry: { type: "boolean", default: false } },
});
if (!a.api || !a.rpc || !a.payer) throw new Error("--api, --rpc and --payer are required");

const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(a.payer.replace(/^~/, homedir()), "utf8"))));
const connection = new Connection(a.rpc, "confirmed");
const idl = JSON.parse(readFileSync(join(import.meta.dir, "../../target/idl/iq_inscription_nft.json"), "utf8"));
const program = new anchor.Program(idl, new anchor.AnchorProvider(connection, new anchor.Wallet(payer), { commitment: "confirmed" }));
const phasesOf = (registry: PublicKey) =>
  PublicKey.findProgramAddressSync([Buffer.from("phases"), registry.toBuffer()], program.programId)[0];

const { collections } = (await (await fetch(`${a.api}/c`)).json()) as { collections: any[] };
for (const c of collections) {
  if (c.maxSupply === 0) {
    console.log(`${c.slug}: single registry, no phases`);
    continue;
  }
  const registry = new PublicKey(c.registry);
  const phases = phasesOf(registry);
  if (!(await connection.getAccountInfo(phases))) {
    if (a.dry) {
      console.log(`${c.slug}: would create ${phases.toBase58()}`);
      continue;
    }
    const ix = await program.methods
      .initPhases()
      .accountsStrict({ payer: payer.publicKey, registry, phases, systemProgram: SystemProgram.programId })
      .instruction();
    const sig = await sendAndConfirmTransaction(connection, new Transaction().add(ix), [payer]);
    console.log(`${c.slug}: created ${phases.toBase58()} in ${sig}`);
  }
  // Whether just created or already there: the phase must carry the registry price.
  const acc: any = await (program.account as any).phases.fetch(phases);
  const registryPrice = Number((await connection.getAccountInfo(registry))!.data.readBigUInt64LE(146));
  const first = acc.phases[0];
  const ok = acc.phases.length >= 1 && first.config.price.toNumber() === registryPrice;
  console.log(`${c.slug}: ${acc.phases.length} phase(s), phase ${first.id} price ${first.config.price.toNumber()}, registry price ${registryPrice} ${ok ? "OK" : "MISMATCH"}`);
}
