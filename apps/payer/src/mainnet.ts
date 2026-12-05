/**
 * The customer's mainnet wallet, read for paying a shop with any token: what
 * it holds, and whether the payment landed. Read-only; the wallet signs.
 */
import type { Holding } from "@nelo/anytoken";
import { WSOL_MINT } from "@nelo/anytoken";
import { mainnetRpc } from "./config";

const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PEnuqi5UA3uFfF";

type Body<T> = { result?: T; error?: { message?: string } };

async function call<T>(method: string, params: unknown[]): Promise<T> {
  const response = await mainnetRpc.fetch(mainnetRpc.url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!response.ok) throw new Error(`${method}: HTTP ${response.status}`);
  const body = (await response.json()) as Body<T>;
  if (body.error) throw new Error(`${method}: ${body.error.message ?? "RPC error"}`);
  return body.result as T;
}

type Parsed = {
  value: { account: { data: { parsed: { info: { mint: string; tokenAmount: { amount: string; decimals: number } } } } } }[];
};

/** SOL (under the wrapped-SOL mint, which is how Jupiter names it) and every token with a balance. */
export async function holdings(owner: string): Promise<Holding[]> {
  const [sol, classic, t22] = await Promise.all([
    call<{ value: number }>("getBalance", [owner, { commitment: "confirmed" }]),
    call<Parsed>("getTokenAccountsByOwner", [owner, { programId: TOKEN_PROGRAM }, { encoding: "jsonParsed", commitment: "confirmed" }]),
    call<Parsed>("getTokenAccountsByOwner", [owner, { programId: TOKEN_2022_PROGRAM }, { encoding: "jsonParsed", commitment: "confirmed" }]).catch(
      () => ({ value: [] }) as Parsed,
    ),
  ]);
  // One wallet can hold a mint in more than one account; the swap spends from
  // the associated one, but the sum is what the customer thinks they have.
  const byMint = new Map<string, Holding>();
  for (const a of [...classic.value, ...t22.value]) {
    const info = a.account.data.parsed.info;
    if (!/^\d+$/.test(info.tokenAmount.amount)) continue;
    const prev = byMint.get(info.mint);
    byMint.set(info.mint, {
      mint: info.mint,
      decimals: info.tokenAmount.decimals,
      balance: (prev?.balance ?? 0n) + BigInt(info.tokenAmount.amount),
    });
  }
  const out = [...byMint.values()].filter((h) => h.balance > 0n);
  if (sol.value > 0) out.unshift({ mint: WSOL_MINT, decimals: 9, balance: BigInt(sol.value) });
  return out;
}

export type Landed = { kind: "confirmed" } | { kind: "failed"; reason: string } | { kind: "expired" };

/** Wait for `signature` until confirmed, failed, or its blockhash can no longer land. */
export async function waitForPayment(signature: string, lastValidBlockHeight: bigint, signal?: AbortSignal): Promise<Landed> {
  for (;;) {
    if (signal?.aborted) return { kind: "expired" };
    try {
      const r = await call<{ value: ({ confirmationStatus?: string; err: unknown } | null)[] }>("getSignatureStatuses", [[signature]]);
      const s = r.value[0];
      if (s?.err) return { kind: "failed", reason: JSON.stringify(s.err) };
      if (s && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) return { kind: "confirmed" };
      const height = await call<number>("getBlockHeight", [{ commitment: "confirmed" }]);
      if (BigInt(height) > lastValidBlockHeight) {
        // One last look: it may have landed in the final blocks.
        const again = await call<{ value: ({ confirmationStatus?: string; err: unknown } | null)[] }>("getSignatureStatuses", [
          [signature],
          { searchTransactionHistory: true },
        ]);
        const t = again.value[0];
        if (t && !t.err) return { kind: "confirmed" };
        return t?.err ? { kind: "failed", reason: JSON.stringify(t.err) } : { kind: "expired" };
      }
    } catch {
      // A blink on the network is not an answer; keep looking until the blockhash runs out.
    }
    await new Promise((r) => setTimeout(r, 2_000));
  }
}

/**
 * Whether anything has already been sent with this till's reference. A
 * wallet can drop the connection after sending; paying the same code again
 * would pay twice, so the screen asks first.
 */
export async function referenceUsed(reference: string): Promise<boolean> {
  const r = await call<{ signature: string; err: unknown }[]>("getSignaturesForAddress", [reference, { limit: 5, commitment: "confirmed" }]);
  return r.some((s) => s.err === null);
}
