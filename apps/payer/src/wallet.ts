/**
 * The payer's own wallet, over Mobile Wallet Adapter. It owns the vault and
 * pays for opening it and for deposits. It never signs a voucher: those are
 * signed by the phone's secure element, which is the whole point of the design.
 */
import { transact } from "@solana-mobile/mobile-wallet-adapter-protocol";
import * as SecureStore from "expo-secure-store";
import { getBase64Decoder, getBase64Encoder } from "@solana/kit";
import { encodeBase58 } from "@nelo/voucher";

const APP_IDENTITY = { name: "Nelo", uri: "https://nelo.app", icon: "favicon.png" } as const;

/**
 * Devnet for the vault and its deposits; mainnet for paying a shop with any
 * token. A wallet's authorisation is per chain, so each keeps its own token.
 */
export type Chain = "solana:devnet" | "solana:mainnet";
const AUTH_TOKEN_KEY: Record<Chain, string> = {
  "solana:devnet": "nelo.payer.authToken",
  "solana:mainnet": "nelo.payer.authToken.mainnet",
};

const toBase64 = (bytes: Uint8Array) => getBase64Decoder().decode(bytes);
const fromBase64 = (text: string) => new Uint8Array(getBase64Encoder().encode(text));

/** The wallet's address, base58, or null if the payer declined. */
export async function connect(chain: Chain = "solana:devnet"): Promise<string | null> {
  const authToken = await SecureStore.getItemAsync(AUTH_TOKEN_KEY[chain]);
  const result = await transact((wallet) =>
    wallet.authorize({ identity: APP_IDENTITY, chain, ...(authToken ? { auth_token: authToken } : {}) }),
  );
  const account = result.accounts[0];
  if (!account) return null;
  await SecureStore.setItemAsync(AUTH_TOKEN_KEY[chain], result.auth_token);
  return encodeBase58(fromBase64(account.address));
}

/**
 * Sign and send, by the wallet. Unlike a redemption, these transactions do not
 * care where a priority-fee instruction lands, so the wallet is free to add
 * one. Returns the transaction signatures, base58.
 */
export async function signAndSend(transactions: readonly Uint8Array[], chain: Chain = "solana:devnet"): Promise<string[]> {
  const authToken = await SecureStore.getItemAsync(AUTH_TOKEN_KEY[chain]);
  const { signatures, token } = await transact(async (wallet) => {
    const auth = await wallet.authorize({
      identity: APP_IDENTITY,
      chain,
      ...(authToken ? { auth_token: authToken } : {}),
    });
    const sent = await wallet.signAndSendTransactions({ payloads: transactions.map(toBase64) });
    return { signatures: sent.signatures, token: auth.auth_token };
  });
  await SecureStore.setItemAsync(AUTH_TOKEN_KEY[chain], token);
  return signatures.map((s) => encodeBase58(fromBase64(s)));
}
