/**
 * Pay a shop's code with any token the customer holds.
 *
 * The till asks for an exact amount of mainnet USDC, priced from naira. The
 * customer picks a token; the settlement service checks it against CoinGecko
 * (deep enough, priced recently) and asks Jupiter for a route that delivers
 * exactly that USDC to the shop, refusing one that costs more than a few
 * percent over CoinGecko's price. The phone then checks the transaction itself
 * before the wallet sees it: the customer pays the fee and is its only signer,
 * and the till's reference is in it, so the till sees the sale as paid.
 *
 * The keys for CoinGecko and Jupiter live on the server; this screen only ever
 * sees prices and an unsigned transaction.
 */
import { useEffect, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import { Button, Card, Figure, Hero, Label, Muted, Notice, Row, Screen, Small, space, Spinner, TextButton, Title } from "@nelo/ui";
import { StatusBar } from "expo-status-bar";
import { getBase64Encoder } from "@solana/kit";
import { choices, inspectPayment, toScaled, type Choice, type ShopCode } from "@nelo/anytoken";
import { settleService, type AnyTokenPayment } from "@nelo/cashout";
import { formatDollars, formatMoney, formatTokenAmount } from "@nelo/pay";
import { settleProblem, settleToken, settleUrl, USDC_MAINNET } from "./config";
import { holdings, referenceUsed, waitForPayment } from "./mainnet";
import { connect, signAndSend } from "./wallet";

/** Names for the tokens people most often hold. Anything else shows its address. */
const SYMBOLS: Record<string, string> = {
  So11111111111111111111111111111111111111112: "SOL",
  DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263: "BONK",
  JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN: "JUP",
  EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm: "WIF",
  jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL: "JTO",
  HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3: "PYTH",
  "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R": "RAY",
  mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So: "mSOL",
  J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn: "JitoSOL",
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: "USDT",
  "7GCihgDB8fe6KNjn2MYtkzZcRjQy3t9GHdC8uHYmW2hr": "POPCAT",
};
const short = (a: string) => `${a.slice(0, 4)}…${a.slice(-4)}`;
const symbol = (mint: string) => SYMBOLS[mint] ?? short(mint);

/** A Jupiter quote is good for well under a minute; past this the price is asked for again. */
const QUOTE_FRESH_MS = 25_000;

/** Base units shown to six places at most: rounded down for an estimate, up for a ceiling. */
function amountText(base: bigint, decimals: number, round: "down" | "up" = "down"): string {
  const drop = decimals > 6 ? 10n ** BigInt(decimals - 6) : 1n;
  const kept = round === "up" ? (base + drop - 1n) / drop : base / drop;
  return formatTokenAmount(kept, Math.min(decimals, 6));
}

/** "150.00" dollars at "1452.3378" naira a dollar → "₦217,850". */
function nairaText(usd: string, rate: string | null): string | null {
  if (!rate) return null;
  const cents = toScaled(usd, 2);
  const perDollar = toScaled(rate, 6);
  if (cents === null || perDollar === null) return null;
  return formatMoney((cents * perDollar) / 1_000_000n, { symbol: "₦", minorDigits: 2 });
}

type Phase =
  | { name: "connect" }
  | { name: "loading"; owner: string }
  | { name: "choose"; owner: string; list: Choice[] }
  | { name: "quote"; owner: string; list: Choice[]; choice: Choice; payment: AnyTokenPayment; at: number }
  | { name: "sending"; signature: string | null; choice: Choice; payment: AnyTokenPayment }
  | { name: "done"; signature: string; choice: Choice; payment: AnyTokenPayment };

export default function AnyToken({ code, onClose }: { code: ShopCode; onClose: () => void }) {
  const [phase, setPhase] = useState<Phase>({ name: "connect" });
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [rate, setRate] = useState<string | null>(null);
  const [, tick] = useState(0);
  const aborter = useRef(new AbortController());
  const service = settleUrl ? settleService({ url: settleUrl, ...(settleToken ? { token: settleToken } : {}) }) : null;

  useEffect(() => () => aborter.current.abort(), []);
  // Re-render once a second while a quote is up, so a stale price changes the button.
  useEffect(() => {
    if (phase.name !== "quote") return;
    const t = setInterval(() => tick((n) => n + 1), 1_000);
    return () => clearInterval(t);
  }, [phase.name]);

  async function run(label: string, action: () => Promise<void>) {
    if (busy) return;
    setBusy(label);
    setNote(null);
    try {
      await action();
    } catch (e) {
      setNote(e instanceof Error ? e.message : "Something went wrong.");
    } finally {
      setBusy(null);
    }
  }

  async function load(owner: string) {
    if (!service) return;
    setPhase({ name: "loading", owner });
    try {
      void service
        .marketRate("NGN")
        .then((r) => setRate(r.rate))
        .catch(() => setRate(null));
      const held = await holdings(owner);
      const mints = held.map((h) => h.mint).filter((m) => m !== USDC_MAINNET);
      const answer = mints.length ? await service.anytokenOffers(mints) : { offers: [] };
      setPhase({ name: "choose", owner, list: choices(held, answer.offers, code.amount, USDC_MAINNET) });
    } catch (e) {
      setNote(e instanceof Error ? e.message : "Could not read your wallet.");
      setPhase({ name: "connect" });
    }
  }

  async function quote(owner: string, list: Choice[], choice: Choice) {
    if (!service) return;
    if (await referenceUsed(code.reference)) {
      throw new Error("This code has already been paid. Ask the shop to check their till before paying again.");
    }
    const payment = await service.anytokenPrepare({
      customer: owner,
      merchant: code.merchant,
      usdcMint: USDC_MAINNET,
      amount: code.amount,
      inputMint: choice.mint,
      inputDecimals: choice.decimals,
      reference: code.reference,
    });
    setPhase({ name: "quote", owner, list, choice, payment, at: Date.now() });
  }

  async function approve(owner: string, list: Choice[], choice: Choice, payment: AnyTokenPayment) {
    const wire = new Uint8Array(getBase64Encoder().encode(payment.transaction));
    // The phone's own check, whatever the server says: only this wallet signs,
    // it pays the fee, and the till's reference is in there.
    const checked = inspectPayment(wire, owner, code.reference);
    if (!checked.ok) throw new Error(`Not sent: ${checked.reason}`);
    if (BigInt(payment.outAmount) < code.amount) throw new Error("Not sent: the route delivers less than the price.");
    setPhase({ name: "sending", signature: null, choice, payment });
    let signature: string;
    try {
      [signature] = (await signAndSend([wire], "solana:mainnet")) as [string];
    } catch (e) {
      setPhase({ name: "quote", owner, list, choice, payment, at: 0 });
      throw e;
    }
    setPhase({ name: "sending", signature, choice, payment });
    const landed = await waitForPayment(signature, BigInt(payment.lastValidBlockHeight), aborter.current.signal);
    if (landed.kind === "confirmed") {
      setPhase({ name: "done", signature, choice, payment });
      return;
    }
    setPhase({ name: "choose", owner, list });
    throw new Error(
      landed.kind === "failed"
        ? "The payment failed on chain and nothing left your wallet beyond the network fee. Try again for a fresh price."
        : "The payment did not land in time. Nothing was taken; try again for a fresh price.",
    );
  }

  const price = (
    <>
      <Label center>Pay {code.label ?? "this shop"} · {short(code.merchant)}</Label>
      <Hero center>{code.message ?? formatDollars(code.amount)}</Hero>
      <Muted center>
        {code.message ? `${formatDollars(code.amount)} in USDC, ` : ""}paid from any token you hold
      </Muted>
    </>
  );

  if (!service) {
    return (
      <Screen center>
        <StatusBar style="light" />
        {price}
        <Notice tone="danger">
          {settleProblem ?? "This build has no settlement service set, so it cannot pay with other tokens. Any Solana wallet can still pay this code in USDC."}
        </Notice>
        <TextButton label="Back" onPress={onClose} />
      </Screen>
    );
  }

  if (phase.name === "connect") {
    return (
      <Screen center>
        <StatusBar style="light" />
        {price}
        <Button
          label={busy ?? "Connect wallet (mainnet)"}
          busy={busy !== null}
          onPress={() =>
            run("Waiting for your wallet…", async () => {
              const owner = await connect("solana:mainnet");
              if (owner) await load(owner);
            })
          }
        />
        <Small center>Real money: this pays from your mainnet wallet.</Small>
        {note ? <Notice tone="danger">{note}</Notice> : null}
        <TextButton label="Cancel" onPress={onClose} />
      </Screen>
    );
  }

  if (phase.name === "loading") {
    return (
      <Screen center>
        <StatusBar style="light" />
        {price}
        <Spinner label="Reading your wallet and CoinGecko's prices…" />
      </Screen>
    );
  }

  if (phase.name === "choose") {
    const payable = phase.list.filter((c) => c.canPay);
    return (
      <Screen>
        <StatusBar style="light" />
        {price}
        <Label>Pay with</Label>
        {phase.list.length === 0 ? <Muted>This wallet holds nothing but USDC, or nothing at all.</Muted> : null}
        {phase.list.map((c) => {
          const held = c.usdHeld ? (nairaText(c.usdHeld, rate) ?? `$${c.usdHeld}`) : null;
          return (
            <Card
              key={c.mint}
              accessibilityLabel={`${symbol(c.mint)}${c.canPay ? "" : `, ${c.reason}`}`}
              {...(c.canPay ? { onPress: () => void run("Getting a price…", () => quote(phase.owner, phase.list, c)) } : {})}
            >
              <View style={styles.tokenRow}>
                <Figure>{symbol(c.mint)}</Figure>
                <Small>{amountText(c.balance, c.decimals)}{held ? ` · ${held}` : ""}</Small>
              </View>
              {c.canPay ? null : <Small tone="caution">{c.reason}</Small>}
            </Card>
          );
        })}
        {busy ? <Spinner label={busy} /> : null}
        {payable.length === 0 && phase.list.length > 0 ? (
          <Notice tone="caution">None of these can cover the price. Any Solana wallet can still pay this code in USDC.</Notice>
        ) : null}
        {note ? <Notice tone="danger">{note}</Notice> : null}
        <Small center>Prices and liquidity: Data by CoinGecko API</Small>
        <TextButton label="Cancel" onPress={onClose} />
      </Screen>
    );
  }

  if (phase.name === "quote") {
    const { choice, payment } = phase;
    const stale = Date.now() - phase.at > QUOTE_FRESH_MS;
    const bps = payment.overpayBps;
    return (
      <Screen>
        <StatusBar style="light" />
        {price}
        <Card>
          <Row label="The shop receives" value={`${formatDollars(BigInt(payment.outAmount))} USDC`} strong />
          <Row label="You pay about" value={`${amountText(BigInt(payment.inAmount), choice.decimals)} ${symbol(choice.mint)}`} />
          <Row label="At most" sub="if the price moves before it lands" value={`${amountText(BigInt(payment.maxIn), choice.decimals, "up")} ${symbol(choice.mint)}`} />
          <Row
            label="Against CoinGecko's price"
            value={`${bps >= 0 ? "+" : "−"}${(Math.abs(bps) / 100).toFixed(2)}%`}
            tone={bps > 100 ? "caution" : "default"}
          />
          <Row label="Network fee" value="paid in SOL by your wallet" />
        </Card>
        <Small center>{payment.attribution}</Small>
        {stale ? (
          <Button
            label={busy ?? "Get a fresh price"}
            busy={busy !== null}
            onPress={() => run("Getting a price…", () => quote(phase.owner, phase.list, choice))}
          />
        ) : (
          <Button
            label={busy ?? "Approve in wallet"}
            busy={busy !== null}
            onPress={() => run("Waiting for your wallet…", () => approve(phase.owner, phase.list, choice, payment))}
          />
        )}
        {note ? <Notice tone="danger">{note}</Notice> : null}
        <TextButton label="Pick another token" onPress={() => setPhase({ name: "choose", owner: phase.owner, list: phase.list })} />
      </Screen>
    );
  }

  if (phase.name === "sending") {
    return (
      <Screen center>
        <StatusBar style="light" />
        {price}
        <Spinner label={phase.signature ? "Sent. Waiting for it to land…" : "Approve it in your wallet…"} />
        {note ? <Notice tone="danger">{note}</Notice> : null}
      </Screen>
    );
  }

  return (
    <Screen center>
      <StatusBar style="light" />
      <Title center tone="positive">
        Paid
      </Title>
      <Hero center>{code.message ?? formatDollars(code.amount)}</Hero>
      <Muted center>
        {formatDollars(BigInt(phase.payment.outAmount))} USDC reached the shop, swapped from {symbol(phase.choice.mint)}. Their till shows it as paid.
      </Muted>
      <Small center>{short(phase.signature)}</Small>
      <Button label="Done" onPress={onClose} />
    </Screen>
  );
}

const styles = StyleSheet.create({
  tokenRow: { flexDirection: "row", justifyContent: "space-between", alignItems: "baseline", gap: space.sm },
});
