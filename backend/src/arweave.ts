// Permanent image storage on Arweave via Irys, paid in SOL by the upload wallet
// (ARWEAVE_KEYPAIR). That wallet only fronts the cost: every upload's price is
// returned to the caller, and the creator's deploy transaction pays it back to
// this same wallet (creator.ts deployCharge), so it does not run dry as
// collections launch. Uploads are small (~0.000015 SOL per 364 KB).

import { Uploader } from "@irys/upload";
import { Solana } from "@irys/upload-solana";
import { readFileSync } from "node:fs";
import { Keypair, PublicKey } from "@solana/web3.js";
import { config } from "./config.ts";

const secret = () => {
  if (!config.arweaveKeypairPath) throw new Error("ARWEAVE_KEYPAIR is not set");
  return Uint8Array.from(JSON.parse(readFileSync(config.arweaveKeypairPath, "utf8")));
};
// Where a deploy repays the uploads it used.
export const uploadWallet = (): PublicKey => Keypair.fromSecretKey(secret()).publicKey;

let irysPromise: Promise<any> | null = null;

async function getIrys(): Promise<any> {
  if (!irysPromise) {
    let builder = Uploader(Solana).withWallet(secret());
    if (config.rpcUrls[0]) builder = builder.withRpc(config.rpcUrls[0]);
    if (config.irysDevnet) builder = builder.devnet();
    irysPromise = builder;
  }
  return irysPromise;
}

// Keep the Irys funding step serialized: a collection stages its images with
// several uploads in flight at once, and without this every concurrent upload
// that saw a short balance would fire its own fund tx. Fund a generous buffer
// (~200 images' worth) so funding runs a handful of times, not once per image.
let fundLock: Promise<void> = Promise.resolve();
async function ensureFunded(irys: any, price: any): Promise<void> {
  const run = fundLock.then(async () => {
    const balance = await irys.getLoadedBalance();
    if (balance.isLessThan(price)) await irys.fund(price.multipliedBy(200));
  });
  fundLock = run.catch(() => {});
  await run;
}

// Upload bytes permanently and return the Arweave id with what it cost, in
// lamports. Safe to call concurrently; funding is serialized and the upload
// itself is independent per call.
export async function uploadToArweave(bytes: Buffer, contentType: string): Promise<{ id: string; lamports: number }> {
  const irys = await getIrys();
  const price = await irys.getPrice(bytes.length);
  await ensureFunded(irys, price);
  const receipt = await irys.upload(bytes, { tags: [{ name: "Content-Type", value: contentType }] });
  return { id: receipt.id as string, lamports: Number(price) };
}
