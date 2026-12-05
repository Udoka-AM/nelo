/**
 * Build-time settings for the payer app. Devnet throughout until real money
 * is in play.
 */
import { endpointsFrom, failover } from "@nelo/rpc";

/**
 * Which RPC the phone talks to: the preferred endpoint, then
 * `EXPO_PUBLIC_SOLANA_RPC_FALLBACK_URLS` (comma-separated), then devnet's
 * public endpoint. A request moves on only when an endpoint did not answer;
 * see `@nelo/rpc`.
 */
export const rpc = failover(
  endpointsFrom(
    process.env.EXPO_PUBLIC_SOLANA_RPC_URL,
    process.env.EXPO_PUBLIC_SOLANA_RPC_FALLBACK_URLS,
    "https://api.devnet.solana.com",
  ),
);

/** Circle's devnet USDC: what the vault holds and every voucher pays in. */
export const USDC_DEVNET = "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU";

/**
 * The floor limit this phone asks for at enrolment: the most one offline
 * voucher can carry before stake lifts it. $50.
 *
 * Chosen by the app, not the payer, because the program accepts whatever it is
 * given up to the platform's hard cap. See docs/ROADMAP.md: that is a
 * program-side gap, and the app not exposing the knob is the stopgap.
 */
export const FLOOR_LIMIT = 50_000_000n;

/** The Android Keystore alias of this phone's payment key. */
export const KEY_ALIAS = "nelo.payer.device.v1";

/**
 * Nelo's relayer, which settles payments this phone received from another
 * customer: it submits them and pays the fees. See services/relay. The token
 * is not a secret from anyone holding the APK.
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
/** Set when a relay address was given but is not usable. */
export const relayProblem = relay.problem;
export const relayToken = process.env.EXPO_PUBLIC_NELO_RELAY_TOKEN?.trim() || null;

/**
 * Nelo's settlement service: for paying a shop with any token it holds the
 * CoinGecko and Jupiter keys and builds the swap, so the phone carries neither.
 * See services/settle. Its token is not a secret from anyone holding the APK.
 */
const settle = serviceAddress(process.env.EXPO_PUBLIC_NELO_SETTLE_URL, "EXPO_PUBLIC_NELO_SETTLE_URL");
export const settleUrl = settle.url;
export const settleProblem = settle.problem;
export const settleToken = process.env.EXPO_PUBLIC_NELO_SETTLE_TOKEN?.trim() || null;

/**
 * Paying a shop with any token is on mainnet: Jupiter's routes only exist
 * there, and the till asks for mainnet USDC when it takes them. The vault and
 * its offline vouchers stay on devnet. This endpoint reads the customer's
 * mainnet balances and watches the payment land.
 */
export const USDC_MAINNET = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const mainnetRpc = failover(
  endpointsFrom(process.env.EXPO_PUBLIC_MAINNET_RPC_URL, undefined, "https://api.mainnet-beta.solana.com"),
);
