/**
 * The settings the relayer, the settlement service and both apps need, set up
 * in one go on the machine that runs them.
 *
 *   pnpm setup:env
 *   pnpm setup:env --relay-url <relay tunnel address> --settle-url <settle tunnel address>
 *
 * Each address is the https://….trycloudflare.com line cloudflared printed.
 *
 * It writes:
 *
 *   ~/.config/nelo/relay.env    the relayer's settings; its token is generated
 *   ~/.config/nelo/settle.env   the settlement service's; token and webhook secret generated
 *   apps/merchant/.env          from .env.example if missing, with both tokens copied in
 *   apps/payer/.env             from .env.example if missing, with both tokens copied in
 *
 * `pnpm start` in services/relay and services/settle loads its file itself.
 *
 * Run it again whenever you like. A value you have set is never changed, and
 * generated secrets are kept, so the apps' copies stay valid. The one thing it
 * does overwrite is a tunnel URL you pass it, because a quick tunnel's address
 * changes every time cloudflared restarts.
 *
 * Nothing it writes is inside git: the service files live under ~/.config, and
 * both apps' .env files are ignored.
 */
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const home = homedir();
const configDir = join(home, ".config", "nelo");
const solanaDir = join(home, ".config", "solana", "nelo");

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  const v = i >= 0 ? args[i + 1] : undefined;
  // A real address: plain ASCII host, not the "…" placeholder copied from the
  // docs. https for a tunnel; plain http only for this Mac's address on the
  // local network, for when the network blocks the tunnel (cloudflared needs
  // outbound port 7844) and the phones share the Mac's Wi-Fi.
  const tunnel = /^https:\/\/[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+(:\d+)?(\/\S*)?$/;
  const lan = /^http:\/\/(10|192\.168|172\.(1[6-9]|2\d|3[01]))(\.\d{1,3}){2,3}:\d+$/;
  if (i >= 0 && (!v || !(tunnel.test(v) || lan.test(v)))) {
    console.error(
      `${name} needs the real https:// address cloudflared printed (e.g. https://blue-sky-1234.trycloudflare.com), or this Mac's local address with the port (e.g. http://192.168.1.20:8787), not "${v ?? ""}".`,
    );
    process.exit(1);
  }
  // The docs' placeholders, typed in as they are: NAME.ngrok-free.app is
  // somebody else's address, or nobody's.
  if (v && /^https?:\/\/(name|yourname|your-domain|your-name|example)\./i.test(v)) {
    console.error(
      `${name}: "${v}" still has the placeholder in it. Put your own ngrok domain there: ngrok's dashboard → Domains, or the "Forwarding" line ngrok prints.`,
    );
    process.exit(1);
  }
  return v?.replace(/\/+$/, "");
};
const relayUrl = flag("--relay-url");
const settleUrl = flag("--settle-url");

/** A dotenv file, edited line by line so comments and order survive. */
class EnvFile {
  readonly path: string;
  lines: string[];
  changed: string[] = [];
  constructor(path: string, template?: string) {
    this.path = path;
    this.lines = existsSync(path) ? readFileSync(path, "utf8").split("\n") : (template ?? "").split("\n");
  }
  get(key: string): string {
    const line = this.lines.find((l) => l.startsWith(`${key}=`));
    return line ? line.slice(key.length + 1).replace(/^['"]|['"]$/g, "").trim() : "";
  }
  /** Set `key`, unless it already has a value and `force` is off. */
  set(key: string, value: string, force = false): void {
    const i = this.lines.findIndex((l) => l.startsWith(`${key}=`));
    if (i >= 0) {
      const current = this.get(key);
      if (current === value || (current && !force)) return;
      this.lines[i] = `${key}=${value}`;
    } else {
      if (this.lines.length && this.lines[this.lines.length - 1] !== "") this.lines.push("");
      this.lines.push(`${key}=${value}`);
    }
    this.changed.push(key);
  }
  save(secret: boolean): void {
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path, this.lines.join("\n").replace(/\n*$/, "\n"), { mode: secret ? 0o600 : 0o644 });
    if (secret) chmodSync(this.path, 0o600);
  }
}

const secret = (bytes: number) => randomBytes(bytes).toString("hex");

const RELAY_TEMPLATE = `# The relayer's settings, loaded by \`pnpm start\` in services/relay.
# Written by \`pnpm setup:env\`. Owner-only: this file holds a token and key paths.

# Devnet RPC with a real quota, e.g. https://devnet.helius-rpc.com/?api-key=…
RELAY_RPC_URL=
# Optional: tried in order when the one above does not answer. Comma-separated.
RELAY_RPC_FALLBACK_URLS=
RELAY_KEYPAIR=
RELAY_LEDGER=
RELAY_TOKEN=

# Cash-outs: paj.cash settles in mainnet USDC, so cash-out transfers go to
# mainnet while redemptions stay on devnet. A mainnet RPC with a real quota,
# e.g. https://mainnet.helius-rpc.com/?api-key=…  The fee payer then needs a
# little mainnet SOL (about 0.000005 SOL per cash-out).
RELAY_CASHOUT_RPC_URL=
# Optional: RELAY_CASHOUT_RPC_FALLBACK_URLS=, and RELAY_CASHOUT_MINT (default mainnet USDC)

# Optional, shown with their defaults:
# RELAY_DAILY_BUDGET_SOL=0.5
# RELAY_MAX_PER_VAULT=200
# RELAY_CASHOUTS_PER_DAY=5
# Paying rent to open a deposit address's token account when it has none:
# RELAY_SPONSOR_DEPOSIT_ACCOUNTS=false   (on by default for mainnet USDC)
# RELAY_MINT=4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU
# RELAY_MINT_DECIMALS=6
# RELAY_PORT=8787
# RELAY_HOST=127.0.0.1
`;

const SETTLE_TEMPLATE = `# The settlement service's settings, loaded by \`pnpm start\` in services/settle.
# Written by \`pnpm setup:env\`. Owner-only: PAJ_API_KEY and PAJ_WEBHOOK_SECRET are
# Nelo's paj.cash credentials and never leave this machine.
#
# paj.cash v2 is production only: every cash-out is real, in mainnet USDC.

PAJ_API_KEY=
# The key's webhook signing secret (whsec_…), from paj.cash. Set: unsigned
# deliveries are refused.
PAJ_WEBHOOK_SECRET=
# This service's public https address: the gateway's, with /settle on the end.
SETTLE_PUBLIC_URL=
SETTLE_WEBHOOK_SECRET=
SETTLE_TOKEN=

# The till's naira market rate, and paying with any token. Server-side only:
# the apps reach these through this service. A CoinGecko key alone gives the
# rate; paying with any token also needs Jupiter's key and a mainnet RPC.
COINGECKO_API_KEY=
# "pro" for a paid key (Analyst and up), "demo" for the free one.
COINGECKO_PLAN=pro
JUPITER_API_KEY=
MARKET_RPC_URL=

# Optional:
# Nelo's fee per cash-out, in USDC, added on top by paj.cash:
# NELO_FEE_USDC=
# SETTLE_MINT=EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v
# SETTLE_PORT=8788
# SETTLE_HOST=127.0.0.1
`;

// ---- the services ----

const relay = new EnvFile(join(configDir, "relay.env"), RELAY_TEMPLATE);
if (!relay.lines.some((l) => l.startsWith("RELAY_CASHOUT_RPC_URL="))) {
  relay.lines.push("", "# Cash-outs to paj.cash run on mainnet: a mainnet RPC with a real quota.", "RELAY_CASHOUT_RPC_URL=");
  relay.changed.push("RELAY_CASHOUT_RPC_URL");
}
relay.set("RELAY_KEYPAIR", join(solanaDir, "relay-fee-payer.json"));
relay.set("RELAY_LEDGER", join(solanaDir, "relay-ledger.json"));
relay.set("RELAY_TOKEN", secret(24));

const settle = new EnvFile(join(configDir, "settle.env"), SETTLE_TEMPLATE);
// paj.cash v1 settings, from before 5 Oct: v2 has no staging, no login and no
// session, so these are dropped, and the v2 secret is asked for.
const v1 = settle.lines.filter(
  (l) => /^#?\s*(PAJ_ENV|PAJ_LOGIN)=/.test(l) || /paj:login|login code|staging wants|^# SETTLE_MINT=4zMM/.test(l),
);
if (v1.length) {
  settle.lines = settle.lines
    .filter((l) => !v1.includes(l))
    .map((l) => (l === "# The settlement service's settings, loaded by `pnpm start` and" ? "# The settlement service's settings, loaded by `pnpm start` in services/settle." : l));
  settle.changed.push("removed v1 PAJ_ENV/PAJ_LOGIN");
}
if (/^SETTLE_MINT=4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU$/m.test(settle.lines.join("\n"))) {
  settle.lines = settle.lines.filter((l) => l !== "SETTLE_MINT=4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU");
  settle.changed.push("SETTLE_MINT (devnet; paj.cash is mainnet only)");
}
if (!settle.lines.some((l) => l.startsWith("PAJ_WEBHOOK_SECRET="))) {
  const i = settle.lines.findIndex((l) => l.startsWith("PAJ_API_KEY="));
  settle.lines.splice(i + 1, 0, "PAJ_WEBHOOK_SECRET=");
  settle.changed.push("PAJ_WEBHOOK_SECRET");
}
// Settings files from before 5 Dec have no market keys: add them, empty.
if (!settle.lines.some((l) => l.startsWith("COINGECKO_API_KEY="))) {
  settle.lines.push(
    "",
    "# The till's naira market rate (CoinGecko), and paying with any token (Jupiter, on a mainnet RPC).",
    "COINGECKO_API_KEY=",
    "COINGECKO_PLAN=pro",
    "JUPITER_API_KEY=",
    "MARKET_RPC_URL=",
  );
  settle.changed.push("COINGECKO_API_KEY, JUPITER_API_KEY, MARKET_RPC_URL (empty)");
}
settle.set("SETTLE_WEBHOOK_SECRET", secret(16));
settle.set("SETTLE_TOKEN", secret(24));
if (settleUrl) settle.set("SETTLE_PUBLIC_URL", settleUrl, true);

// ---- the apps ----

function appEnv(app: string): EnvFile {
  const path = join(root, "apps", app, ".env");
  if (!existsSync(path)) copyFileSync(join(root, "apps", app, ".env.example"), path);
  return new EnvFile(path);
}

const merchant = appEnv("merchant");
const payer = appEnv("payer");

// An earlier version accepted the docs' "https://….trycloudflare.com" placeholder. Clear it.
for (const [f, key] of [
  [merchant, "EXPO_PUBLIC_NELO_RELAY_URL"],
  [merchant, "EXPO_PUBLIC_NELO_SETTLE_URL"],
  [payer, "EXPO_PUBLIC_NELO_RELAY_URL"],
  [settle, "SETTLE_PUBLIC_URL"],
] as const) {
  if (f.get(key).includes("…")) f.set(key, "", true);
}

// The tokens are the services'; the apps hold copies, kept in step.
merchant.set("EXPO_PUBLIC_NELO_RELAY_TOKEN", relay.get("RELAY_TOKEN"), true);
merchant.set("EXPO_PUBLIC_NELO_SETTLE_TOKEN", settle.get("SETTLE_TOKEN"), true);
payer.set("EXPO_PUBLIC_NELO_RELAY_TOKEN", relay.get("RELAY_TOKEN"), true);
payer.set("EXPO_PUBLIC_NELO_SETTLE_TOKEN", settle.get("SETTLE_TOKEN"), true);
if (relayUrl) {
  merchant.set("EXPO_PUBLIC_NELO_RELAY_URL", relayUrl, true);
  payer.set("EXPO_PUBLIC_NELO_RELAY_URL", relayUrl, true);
}
if (settleUrl) {
  merchant.set("EXPO_PUBLIC_NELO_SETTLE_URL", settleUrl, true);
  payer.set("EXPO_PUBLIC_NELO_SETTLE_URL", settleUrl, true);
}

// Cash-outs read the merchant's mainnet USDC: the relayer's mainnet RPC serves the till too.
const cashoutRpc = relay.get("RELAY_CASHOUT_RPC_URL") || merchant.get("EXPO_PUBLIC_CASHOUT_RPC_URL");
if (cashoutRpc) {
  relay.set("RELAY_CASHOUT_RPC_URL", cashoutRpc);
  merchant.set("EXPO_PUBLIC_CASHOUT_RPC_URL", cashoutRpc);
  // Swaps and the customer's balances are mainnet too: the same endpoint serves them.
  settle.set("MARKET_RPC_URL", cashoutRpc);
  payer.set("EXPO_PUBLIC_MAINNET_RPC_URL", cashoutRpc);
}

// One RPC for everything is fine for a demo: fill blanks from whichever has one.
const rpc = relay.get("RELAY_RPC_URL") || merchant.get("EXPO_PUBLIC_SOLANA_RPC_URL") || payer.get("EXPO_PUBLIC_SOLANA_RPC_URL");
if (rpc) {
  relay.set("RELAY_RPC_URL", rpc);
  merchant.set("EXPO_PUBLIC_SOLANA_RPC_URL", rpc);
  payer.set("EXPO_PUBLIC_SOLANA_RPC_URL", rpc);
}

relay.save(true);
settle.save(true);
merchant.save(false);
payer.save(false);

// ---- what is left for a person ----

const show = (f: EnvFile) => f.path.replace(home, "~").replace(`${root}/`, "");
for (const f of [relay, settle, merchant, payer]) {
  if (f.changed.length) console.log(`updated ${show(f)}: ${f.changed.join(", ")}`);
}

const todo: string[] = [];
const need = (f: EnvFile, key: string, what: string) => {
  if (!f.get(key)) todo.push(`  ${show(f)}  ${key}  — ${what}`);
};
need(relay, "RELAY_RPC_URL", "your Helius devnet URL");
need(settle, "PAJ_API_KEY", "Nelo's paj.cash business key (production; there is no staging)");
need(settle, "PAJ_WEBHOOK_SECRET", "optional: once SETTLE_PUBLIC_URL is set, `cd services/settle && pnpm paj:webhook` fetches it");
need(relay, "RELAY_CASHOUT_RPC_URL", "a mainnet RPC for cash-outs, e.g. your Helius mainnet URL");
need(settle, "SETTLE_PUBLIC_URL", "the settle tunnel: pnpm setup:env --settle-url https://…");
need(settle, "COINGECKO_API_KEY", "optional: CoinGecko key, for the till's naira market rate and pay-with-any-token");
need(settle, "JUPITER_API_KEY", "optional: Jupiter key (portal.jup.ag), for pay-with-any-token");
need(merchant, "EXPO_PUBLIC_NELO_RELAY_URL", "the relay tunnel: pnpm setup:env --relay-url https://…");
need(merchant, "EXPO_PUBLIC_NELO_SETTLE_URL", "the settle tunnel: pnpm setup:env --settle-url https://…");
need(payer, "EXPO_PUBLIC_NELO_RELAY_URL", "the relay tunnel: pnpm setup:env --relay-url https://…");
need(merchant, "EXPO_PUBLIC_PRIVY_APP_ID", "optional: from the Privy dashboard");

if (!existsSync(relay.get("RELAY_KEYPAIR"))) {
  todo.push(
    `  the relayer's fee-payer key does not exist yet:\n` +
      `    solana-keygen new -o ${relay.get("RELAY_KEYPAIR").replace(home, "~")}\n` +
      `    solana airdrop 2 $(solana address -k ${relay.get("RELAY_KEYPAIR").replace(home, "~")}) -u devnet`,
  );
} else if (relay.get("RELAY_CASHOUT_RPC_URL")) {
  console.log(
    `Cash-outs: the fee payer signs on mainnet too, so it needs ~0.01 SOL there (no airdrop on mainnet):\n` +
      `  solana balance $(solana address -k ${relay.get("RELAY_KEYPAIR").replace(home, "~")}) -u mainnet-beta`,
  );
}

// Ask the RPC one harmless question, so a refused key shows up here rather
// than as "sweep failed: HTTP 401" once the relayer is running.
const rpcUrl = relay.get("RELAY_RPC_URL");
if (rpcUrl) {
  try {
    const r = await fetch(rpcUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getHealth" }),
      signal: AbortSignal.timeout(8_000),
    });
    const host = new URL(rpcUrl).host;
    if (r.status === 401 || r.status === 403) {
      todo.push(`  RELAY_RPC_URL (${host}) refuses the request: HTTP ${r.status}. The API key in it is wrong or missing: check it against the Helius dashboard.`);
    } else if (!r.ok) {
      todo.push(`  RELAY_RPC_URL (${host}) answered HTTP ${r.status}.`);
    } else {
      console.log(`RPC check: ${host} answers.`);
    }
  } catch {
    todo.push("  RELAY_RPC_URL could not be reached (no network, or not a URL).");
  }
}

console.log(todo.length ? `\nStill to fill in:\n${todo.join("\n")}` : "\nEverything is set.");
if (merchant.changed.length || payer.changed.length) {
  console.log("\nThe apps' .env changed: restart Metro with `npx expo start --dev-client --clear`.");
}
