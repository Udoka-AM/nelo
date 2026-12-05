/**
 * Build-time configuration, and what to do when it is absent.
 *
 * A Privy app ID is a **public** identifier — it ships inside the APK, and
 * every request already carries it. It is not a secret and is not treated as
 * one. What must never be here is a Privy *app secret*, which belongs on a
 * server and nowhere near this bundle.
 *
 * `EXPO_PUBLIC_` is the prefix Expo inlines into the client bundle, which is
 * exactly the semantics wanted: whatever is named this way is understood to be
 * public.
 *
 * ## Absent is a supported state, not a crash
 *
 * This repository has no Privy app ID and must not acquire one. So a build
 * without it works: the embedded path is simply not offered, and Mobile Wallet
 * Adapter — the Solana Mobile standard, offered first anyway — carries the app
 * on its own. A missing app ID that took the terminal down with it would make
 * the till un-runnable for the sake of an optional route into it.
 */
import { endpointsFrom, failover } from "@nelo/rpc";
const appId = process.env.EXPO_PUBLIC_PRIVY_APP_ID?.trim();
const clientId = process.env.EXPO_PUBLIC_PRIVY_CLIENT_ID?.trim();

export interface PrivyConfig {
  appId: string;
  clientId?: string;
}

/** The Privy configuration, or null when this build has none. */
export const privy: PrivyConfig | null = appId
  ? { appId, ...(clientId ? { clientId } : {}) }
  : null;

/**
 * Whether to offer "set up with your phone number" at all.
 *
 * Offering it without an app ID would put a button on screen that can only
 * fail, and the failure would land on the merchant as though they had done
 * something wrong.
 */
export const canOnboardWithPhone = privy !== null;

/**
 * Which RPC the till talks to.
 *
 * `api.devnet.solana.com` is the public endpoint and it rate-limits hard. That
 * was survivable while the terminal polled a malformed request nobody could
 * see; now that detection actually works and polls every couple of seconds for
 * as long as a code is on screen, a shared public endpoint is the next thing to
 * fail — and it fails as 429s, which look exactly like a customer who has not
 * paid yet.
 *
 * So it is configurable, with fallbacks: the preferred endpoint first, then
 * `EXPO_PUBLIC_SOLANA_RPC_FALLBACK_URLS` (comma-separated), then the public
 * endpoint as a last resort. A request moves on only when an endpoint did not
 * answer; see `@nelo/rpc`. Devnet throughout, so the last resort is devnet's.
 */
export const rpc = failover(
  endpointsFrom(
    process.env.EXPO_PUBLIC_SOLANA_RPC_URL,
    process.env.EXPO_PUBLIC_SOLANA_RPC_FALLBACK_URLS,
    "https://api.devnet.solana.com",
  ),
);

/**
 * Nelo's relayer: it submits the till's offline vouchers and pays the fees, so
 * a merchant settles with no SOL and nothing to sign, whichever way they signed
 * up. See services/relay.
 *
 * The token is not a secret from anyone holding the APK. It keeps casual
 * traffic off the endpoint; the relayer's own policy is what bounds its spend.
 */

/**
 * A service address from configuration, checked. A quick tunnel's address is
 * pasted by hand, and the docs' "…" placeholder copied in place of it reaches
 * Android's HTTP client as "....trycloudflare.com", which it rejects with a
 * stack trace. Anything that is not a plain https address is refused here,
 * with a sentence saying what to do, instead of failing later on the network.
 */
function serviceAddress(raw: string | undefined, name: string): { url: string | null; problem: string | null } {
  const v = raw?.trim().replace(/^["']|["']$/g, "").replace(/\/+$/, "");
  if (!v) return { url: null, problem: null };
  if (/^https?:\/\/[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+(:\d+)?(\/\S*)?$/.test(v)) return { url: v, problem: null };
  return {
    url: null,
    problem: `${name} in this app's .env is not a real address ("${v.slice(0, 60)}"). Put the https address cloudflared printed there, then restart Metro with --clear.`,
  };
}

const relay = serviceAddress(process.env.EXPO_PUBLIC_NELO_RELAY_URL, "EXPO_PUBLIC_NELO_RELAY_URL");
export const relayUrl = relay.url;
/** Set when a relay address was given but is not usable; settling says so. */
export const relayProblem = relay.problem;
export const relayToken = process.env.EXPO_PUBLIC_NELO_RELAY_TOKEN?.trim() || null;

/**
 * Nelo's settlement service: cash-outs to a bank through paj.cash, and
 * paj.cash's naira rate. See services/settle. Like the relayer's, the token is
 * not a secret from anyone holding the APK; paj.cash's own key never leaves
 * the server.
 */
const settleService = serviceAddress(process.env.EXPO_PUBLIC_NELO_SETTLE_URL, "EXPO_PUBLIC_NELO_SETTLE_URL");
export const settleUrl = settleService.url;
export const settleProblem = settleService.problem;
export const settleToken = process.env.EXPO_PUBLIC_NELO_SETTLE_TOKEN?.trim() || null;

/**
 * Cash-outs run on mainnet. paj.cash settles in mainnet USDC only (it has no
 * staging), while offline payments stay on devnet. So the cash-out screen reads
 * its balance from mainnet and the wallet signs for mainnet: what is cashed
 * out is real USDC, never the devnet takings shown on the till.
 *
 * `EXPO_PUBLIC_CASHOUT_RPC_URL` is a mainnet RPC with a real quota; the public
 * endpoint is the last resort. `EXPO_PUBLIC_CASHOUT_MINT` exists for tests
 * against devnet USDC, and the wallet's chain follows the mint.
 */
export const USDC_MAINNET = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const USDC_DEVNET = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";
export const cashoutMint = process.env.EXPO_PUBLIC_CASHOUT_MINT?.trim() || USDC_MAINNET;
export const cashoutChain = cashoutMint === USDC_DEVNET ? ("solana:devnet" as const) : ("solana:mainnet" as const);
export const cashoutRpc = failover(
  endpointsFrom(
    process.env.EXPO_PUBLIC_CASHOUT_RPC_URL,
    process.env.EXPO_PUBLIC_CASHOUT_RPC_FALLBACK_URLS,
    cashoutChain === "solana:devnet" ? "https://api.devnet.solana.com" : "https://api.mainnet-beta.solana.com",
  ),
);

/**
 * Where the till's QR sales are paid, and where its balance is read.
 *
 * Devnet USDC by default, beside the offline vouchers. With
 * `EXPO_PUBLIC_SALES_NETWORK=mainnet` the code asks for mainnet USDC and the
 * till watches mainnet through the cash-out RPC: real money, which is what
 * lets a customer pay with any token (Jupiter only routes on mainnet) and is
 * what paj.cash cashes out. Offline vouchers stay on devnet either way, so in
 * mainnet mode the balance on screen is the mainnet one and does not include
 * them.
 */
export const salesNetwork: "mainnet" | "devnet" =
  process.env.EXPO_PUBLIC_SALES_NETWORK?.trim() === "mainnet" && cashoutChain === "solana:mainnet" ? "mainnet" : "devnet";
export const saleMint = salesNetwork === "mainnet" ? USDC_MAINNET : USDC_DEVNET;
export const saleRpc = salesNetwork === "mainnet" ? cashoutRpc : rpc;
