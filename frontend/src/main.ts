import "./shims/globals";
import "./styles.css";

import { hexToString, type BuiltTx, type TxWallet } from "@meshsdk/core";
import {
  decodePlan,
  encodeDeployment,
  encodePlan,
  feeOf,
  hasBundledBlueprint,
  keyHashOf,
  MandateClient,
  type MandateDeployment,
  type Plan,
  TEST_USD_NAME,
  testUsdPolicy,
} from "mandate-off-chain";

import {
  type DeploymentConfig,
  loadDeployment,
  makeProvider,
  type ProviderSettings,
  providerSettings,
  saveProviderSettings,
  txLink,
} from "./config";
import { extractCode, store } from "./store";
import { type ConnectedWallet, connectWallet, installedWallets, shortAddr } from "./wallet";

// ------------------------------------------------------------------ state

type Tab = "pay" | "collect" | "settings";

const state: {
  tab: Tab;
  wallet: ConnectedWallet | null;
  deployment: DeploymentConfig | null;
  provider: ProviderSettings | null;
  plan: { code: string; plan: Plan } | null;
  lastCreatedPlan: string | null;
  lastSubscription: MandateDeployment | null;
  walletMenu: boolean;
  connecting: string | null;
} = {
  tab: "pay",
  wallet: null,
  deployment: null,
  provider: providerSettings(),
  plan: null,
  lastCreatedPlan: null,
  lastSubscription: null,
  walletMenu: false,
  connecting: null,
};

const DECIMALS = 6;
const PERIODS: { label: string; ms: number }[] = [
  { label: "10 minutes (demo)", ms: 600_000 },
  { label: "Hourly", ms: 3_600_000 },
  { label: "Daily", ms: 86_400_000 },
  { label: "Weekly", ms: 604_800_000 },
  { label: "Monthly (30 days)", ms: 2_592_000_000 },
];

// ------------------------------------------------------------------ helpers

const $ = <T extends HTMLElement>(sel: string, root: ParentNode = document) =>
  root.querySelector(sel) as T | null;

const esc = (s: unknown) =>
  String(s).replace(/[&<>"']/g, (c) =>
    c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&#39;",
  );

function fmtAmount(q: bigint): string {
  const neg = q < 0n;
  const v = neg ? -q : q;
  const base = 10n ** BigInt(DECIMALS);
  const whole = v / base;
  const frac = (v % base).toString().padStart(DECIMALS, "0").slice(0, 2);
  return `${neg ? "-" : ""}${whole.toLocaleString("en-US")}.${frac}`;
}

function parseAmount(input: string): bigint {
  const clean = input.trim().replace(/,/g, "");
  if (!/^\d+(\.\d{0,6})?$/.test(clean)) throw new Error("Enter an amount like 10 or 12.50");
  const [whole, frac = ""] = clean.split(".");
  return BigInt(whole) * 10n ** BigInt(DECIMALS) + BigInt(frac.padEnd(DECIMALS, "0"));
}

const symbolOf = (assetName: string) => {
  try {
    return hexToString(assetName) || "token";
  } catch {
    return "token";
  }
};

function periodLabel(ms: number): string {
  const known = PERIODS.find((p) => p.ms === ms);
  if (known) return known.label.replace(" (demo)", "").replace(" (30 days)", "").toLowerCase();
  return relSpan(ms);
}

function relSpan(ms: number): string {
  const abs = Math.abs(ms);
  const units: [number, string][] = [
    [86_400_000, "day"],
    [3_600_000, "hour"],
    [60_000, "minute"],
  ];
  for (const [u, name] of units) {
    if (abs >= u) {
      const n = Math.round(abs / u);
      return `${n} ${name}${n === 1 ? "" : "s"}`;
    }
  }
  return "under a minute";
}

function when(ts: number): string {
  const diff = ts - Date.now();
  return diff <= 0 ? `${relSpan(diff)} ago` : `in ${relSpan(diff)}`;
}

/** A slot-aligned time safely behind the node's clock. */
const chainNow = () => Math.floor(Date.now() / 1000) * 1000 - 20_000;

function client(): MandateClient {
  if (!state.provider) throw new Error("Add a preprod provider key on the Network tab first.");
  if (!state.wallet) throw new Error("Connect a wallet first.");
  return new MandateClient({
    provider: makeProvider(state.provider),
    network: "preprod",
    wallet: state.wallet.api as unknown as TxWallet,
  });
}

function readClient(): MandateClient | null {
  if (!state.provider) return null;
  // Reads never sign, so any wallet value works; reuse the connected one.
  return new MandateClient({
    provider: makeProvider(state.provider),
    network: "preprod",
    wallet: (state.wallet?.api ?? "") as unknown as TxWallet,
  });
}

// ------------------------------------------------------------------ toasts

function toast(title: string, body = "") {
  const el = document.createElement("div");
  el.className = "toast";
  $("#toasts")!.prepend(el);
  const set = (t: string, b: string, cls = "") => {
    el.className = `toast ${cls}`;
    el.innerHTML = `<p><strong>${esc(t)}</strong></p>${b ? `<p class="muted">${b}</p>` : ""}`;
  };
  set(title, esc(body));
  return {
    update: (b: string, html = false) => set(title, html ? b : esc(b)),
    done: (b: string, html = false, ms = 9000) => {
      set(title, html ? b : esc(b));
      setTimeout(() => el.remove(), ms);
    },
    fail: (b: string) => {
      set(title, esc(b), "toast--bad");
      setTimeout(() => el.remove(), 12000);
    },
  };
}

function friendly(e: unknown): string {
  // CIP-30 wallets reject with plain { code, info } objects.
  const apiErr = e as { code?: number; info?: string; message?: string } | null;
  if (apiErr && typeof apiErr === "object" && !(e instanceof Error) && "code" in apiErr) {
    if (apiErr.code === -3 || apiErr.code === 2 || apiErr.code === 1) return "Request declined in the wallet.";
    return apiErr.info ?? apiErr.message ?? `Wallet error ${apiErr.code}`;
  }
  const msg = e instanceof Error ? e.message : String(e);
  if (/declin|reject|cancel/i.test(msg) && /user|sign/i.test(msg)) return "You declined the signature.";
  if (/at least 2 UTxOs/i.test(msg)) {
    return "Your wallet needs at least 2 UTxOs. Send yourself a few tADA once, then try again.";
  }
  if (/insufficient|not enough/i.test(msg)) return `Not enough funds: ${msg}`;
  return msg.length > 260 ? `${msg.slice(0, 260)}…` : msg;
}

async function waitConfirm(hash: string): Promise<void> {
  const provider = makeProvider(state.provider!);
  for (let i = 0; i < 60; i++) {
    try {
      const info = await provider.fetchTxInfo(hash);
      if (info?.block) return;
    } catch {
      /* not yet indexed */
    }
    await new Promise((r) => setTimeout(r, 4000));
  }
  throw new Error("Submitted, but not confirmed after 4 minutes. Check the explorer.");
}

/** CIP-30 wallets invalidate the connection when the user switches account. */
const accountChanged = (e: unknown) =>
  /account ?changed|AccountChange/i.test(
    e instanceof Error ? e.message : JSON.stringify(e ?? ""),
  );

/** Re-enable the same wallet and pick up the newly selected account. */
async function reconnect(): Promise<void> {
  if (!state.wallet) return;
  state.wallet = await connectWallet(state.wallet.id);
  renderWalletSlot();
}

async function runTx(title: string, build: () => Promise<BuiltTx>): Promise<string | null> {
  const t = toast(title, "Building transaction…");
  try {
    let built: BuiltTx;
    try {
      built = await build();
    } catch (e) {
      if (!accountChanged(e)) throw e;
      t.update("Your wallet switched account. Reconnecting…");
      await reconnect();
      built = await build();
    }
    t.update("Confirm in your wallet…");
    await built.sign();
    t.update("Submitting…");
    await built.submit();
    const link = `<a href="${txLink(built.txHash)}" target="_blank" rel="noreferrer">${shortAddr(built.txHash, 8, 6)}</a>`;
    t.update(`Waiting for confirmation · ${link}`, true);
    await waitConfirm(built.txHash);
    t.done(`Confirmed · ${link}`, true);
    render();
    return built.txHash;
  } catch (e) {
    console.error(e);
    t.fail(friendly(e));
    return null;
  }
}

async function copy(text: string, what = "Copied") {
  try {
    await navigator.clipboard.writeText(text);
    toast(what).done("", false, 2500);
  } catch {
    window.prompt("Copy this:", text);
  }
}

// ------------------------------------------------------------------ nav wallet

function renderWalletSlot() {
  const slot = $("#wallet-slot")!;
  if (state.wallet) {
    const w = state.wallet;
    slot.innerHTML = `
      <div class="wallet-menu">
        <button class="btn btn--ghost btn--sm wallet-btn" data-action="wallet-menu">
          ${w.icon ? `<img src="${esc(w.icon)}" alt="" width="18" height="18" style="border-radius:5px">` : ""}
          <span class="mono">${esc(shortAddr(w.address, 9, 4))}</span>
        </button>
        ${
          state.walletMenu
            ? `<div class="card wallet-list">
                <button data-action="copy-address">Copy address</button>
                <button data-action="disconnect">Disconnect</button>
              </div>`
            : ""
        }
      </div>`;
    return;
  }
  if (state.connecting) {
    slot.innerHTML = `<button class="btn btn--primary btn--sm" disabled>Connecting to ${esc(state.connecting)}…</button>`;
    return;
  }
  const wallets = installedWallets();
  slot.innerHTML = `
    <div class="wallet-menu">
      <button class="btn btn--primary btn--sm" data-action="wallet-menu">Connect wallet</button>
      ${
        state.walletMenu
          ? `<div class="card wallet-list">
              ${
                wallets.length
                  ? wallets
                      .map(
                        (w) =>
                          `<button data-action="connect" data-id="${esc(w.id)}">
                            ${w.icon ? `<img src="${esc(w.icon)}" alt="">` : ""}${esc(w.name)}
                          </button>`,
                      )
                      .join("")
                  : `<p class="small muted" style="padding:10px 12px">No Cardano wallet found. Install
                     <a href="https://www.lace.io" target="_blank" rel="noreferrer">Lace</a> or
                     <a href="https://eternl.io" target="_blank" rel="noreferrer">Eternl</a> and switch it to Preprod.</p>`
              }
            </div>`
          : ""
      }
    </div>`;
}

// ------------------------------------------------------------------ app

function setTab(tab: Tab) {
  state.tab = tab;
  document.querySelectorAll<HTMLButtonElement>("[data-tab]").forEach((b) => {
    b.setAttribute("aria-selected", String(b.dataset.tab === tab));
  });
  render();
}

function gate(): string | null {
  if (!hasBundledBlueprint()) {
    return notice(
      "The validators are not bundled. Run <code>just build</code> from the project root, then restart the frontend.",
    );
  }
  if (!state.provider) {
    return notice(
      `Add a preprod provider key to read the chain. <button class="btn btn--line btn--sm" data-action="tab" data-tab-to="settings">Open Network</button>`,
    );
  }
  if (!state.deployment) {
    return notice(
      "Mandate is not deployed on preprod yet. Run <code>just deploy-preprod</code> once (see the README), then reload.",
    );
  }
  return null;
}

const notice = (html: string, ok = false) =>
  `<div class="notice ${ok ? "notice--ok" : ""}"><span class="dot" style="margin-top:7px"></span><p>${html}</p></div>`;

function render() {
  const root = $("#app-root")!;
  if (state.tab === "settings") {
    root.innerHTML = renderSettings();
    return;
  }
  const blocked = gate();
  if (blocked) {
    root.innerHTML = blocked;
    return;
  }
  root.innerHTML = state.tab === "pay" ? renderPay() : renderCollect();
  void hydrateLists();
}

// --------------------------------------------- pay

function renderPay(): string {
  const plan = state.plan?.plan;
  const left = plan
    ? renderPlanCard(plan)
    : `<div class="card panel">
        <div class="panel__head"><div><h3>Subscribe to a plan</h3><p>Paste the link a merchant shared with you.</p></div></div>
        <div class="form">
          <div class="codebox">
            <input class="input mono" id="plan-input" placeholder="https://…#plan=… or the plan code" />
            <button class="btn btn--primary btn--sm" data-action="open-plan">Open</button>
          </div>
        </div>
      </div>`;

  const sub = state.lastSubscription;
  const right = plan
    ? renderSubscribeForm(plan)
    : `<div class="card panel">
        <div class="panel__head"><div><h3>Test funds</h3><p>Mint test stablecoin (tUSDM) to your wallet. Preprod only.</p></div></div>
        <button class="btn btn--ghost" data-action="faucet">Get 100 tUSDM</button>
      </div>`;

  return `
    ${
      sub
        ? `<div class="card panel">${notice(
            "Subscribed. Send this code to the merchant so it can collect. It is also saved below.",
            true,
          )}
          <div class="codebox" style="margin-top:14px">
            <input class="input mono" readonly value="${esc(mandateLink(sub))}" />
            <button class="btn btn--primary btn--sm" data-action="copy" data-text="${esc(mandateLink(sub))}">Copy</button>
          </div></div>`
        : ""
    }
    <div class="cols">${left}${right}</div>
    <div class="card panel">
      <div class="panel__head">
        <div><h3>My mandates</h3><p>Each has its own smart wallet. You can top up or withdraw at any time. Revoking refunds the rest in one step.</p></div>
        <button class="btn btn--line btn--sm" data-action="refresh">Refresh</button>
      </div>
      <div class="list" id="my-mandates">${listOrEmpty(store.mandates().length, "No mandates yet. Open a plan link to subscribe.")}</div>
    </div>`;
}

const mandateLink = (d: MandateDeployment) =>
  `${location.origin}${location.pathname}#mandate=${encodeDeployment(d)}`;
const planLink = (code: string) => `${location.origin}${location.pathname}#plan=${code}`;

const listOrEmpty = (n: number, empty: string) =>
  n === 0 ? `<div class="empty"><p>${esc(empty)}</p></div>` : `<div class="empty"><p>Loading…</p></div>`;

function renderPlanCard(plan: Plan): string {
  const fee = feeOf({ amount: plan.amount, feeBps: state.deployment!.feeBps } as never);
  const sym = esc(symbolOf(plan.assetName));
  return `
    <article class="plan-card">
      <p class="label">Plan</p>
      <div>
        <h3 style="font-size:24px">${esc(plan.name)}</h3>
        <p class="muted small mono" style="margin-top:6px">${esc(shortAddr(plan.merchantAddress, 14, 8))}</p>
      </div>
      <div style="display:flex;align-items:baseline;gap:10px">
        <span class="mono big">${fmtAmount(plan.amount)}</span>
        <span class="muted">${sym} / ${esc(periodLabel(plan.period))}</span>
      </div>
      <dl class="kv">
        <div><dt>Billing periods</dt><dd>${plan.periods}</dd></div>
        <div><dt>Ends after</dt><dd>${esc(relSpan(plan.period * plan.periods))}</dd></div>
        <div><dt>Protocol fee per pull</dt><dd>${fmtAmount(fee)} ${sym}</dd></div>
        <div><dt>First pull</dt><dd>right after subscribing</dd></div>
      </dl>
      <button class="btn btn--line btn--sm" style="color:var(--bg);box-shadow:inset 0 0 0 1px rgba(251,249,244,.3);justify-self:start" data-action="close-plan">Close plan</button>
    </article>`;
}

function renderSubscribeForm(plan: Plan): string {
  const fee = feeOf({ amount: plan.amount, feeBps: state.deployment!.feeBps } as never);
  const suggested = (plan.amount + fee) * 3n;
  const sym = esc(symbolOf(plan.assetName));
  const isTest = plan.policyId === testUsdPolicy() && plan.assetName === TEST_USD_NAME;
  return `
    <div class="card panel">
      <div class="panel__head"><div><h3>Subscribe</h3><p>One signature creates your wallet, attaches the mandate and adds your deposit.</p></div></div>
      <div class="form">
        <label class="field"><span>Deposit (${sym})</span>
          <input class="input mono" id="deposit" value="${fmtAmount(suggested).replace(/,/g, "")}" inputmode="decimal" />
        </label>
        <p class="small muted">Covers ${3} pulls including the 1% fee. You can top up or withdraw later.</p>
        <div class="item__actions">
          <button class="btn btn--primary" data-action="subscribe" ${state.wallet ? "" : "disabled"}>
            ${state.wallet ? "Subscribe" : "Connect a wallet to subscribe"}
          </button>
          ${isTest ? `<button class="btn btn--ghost" data-action="faucet">Get 100 tUSDM</button>` : ""}
        </div>
      </div>
    </div>`;
}

// --------------------------------------------- collect

function renderCollect(): string {
  const created = state.lastCreatedPlan;
  return `
    <div class="cols">
      <div class="card panel">
        <div class="panel__head"><div><h3>Create a plan</h3><p>Payments go to your connected wallet.</p></div></div>
        <form class="form" id="plan-form">
          <label class="field"><span>Plan name</span><input class="input" name="name" value="Pro plan" maxlength="40" required /></label>
          <div class="form__row">
            <label class="field"><span>Amount (tUSDM)</span><input class="input mono" name="amount" value="10" inputmode="decimal" required /></label>
            <label class="field"><span>Billing period</span>
              <select class="input" name="period">${PERIODS.map((p, i) => `<option value="${p.ms}" ${i === 0 ? "selected" : ""}>${p.label}</option>`).join("")}</select>
            </label>
          </div>
          <label class="field"><span>Number of periods</span><input class="input mono" name="periods" value="12" inputmode="numeric" required /></label>
          <button class="btn btn--primary" type="submit" ${state.wallet ? "" : "disabled"}>${state.wallet ? "Create plan link" : "Connect a wallet first"}</button>
        </form>
        ${
          created
            ? `<div style="margin-top:18px" class="form">
                ${notice("Share this link with your customers.", true)}
                <div class="codebox"><input class="input mono" readonly value="${esc(planLink(created))}" />
                <button class="btn btn--primary btn--sm" data-action="copy" data-text="${esc(planLink(created))}">Copy</button></div>
              </div>`
            : ""
        }
      </div>
      <div class="card panel">
        <div class="panel__head">
          <div><h3>Subscribers</h3><p>Add the code a payer sent you, then pull when due.</p></div>
          <div class="item__actions">
            <button class="btn btn--line btn--sm" data-action="refresh">Refresh</button>
          </div>
        </div>
        <div class="codebox" style="margin-bottom:16px">
          <input class="input mono" id="sub-input" placeholder="#mandate=… link or code" />
          <button class="btn btn--ghost btn--sm" data-action="add-sub">Add</button>
        </div>
        <div class="list" id="subscribers">${listOrEmpty(store.subscribers().length, "No subscribers yet.")}</div>
      </div>
    </div>`;
}

// --------------------------------------------- settings

function renderSettings(): string {
  const p = state.provider;
  const d = state.deployment;
  return `
    <div class="cols">
      <div class="card panel">
        <div class="panel__head"><div><h3>Provider</h3><p>Default: this site's own provider (hosted) or Koios public preprod (local), no key needed. A key you enter stays in this browser; you can also set one in <code>frontend/.env</code>.</p></div></div>
        <form class="form" id="provider-form">
          <label class="field"><span>Provider</span>
            <select class="input" name="kind">
              <option value="hosted" ${p?.kind === "hosted" ? "selected" : ""}>This site's provider (no key)</option>
              <option value="demeter" ${p?.kind === "demeter" ? "selected" : ""}>Demeter (Blockfrost-compatible)</option>
              <option value="blockfrost" ${p?.kind === "blockfrost" ? "selected" : ""}>Blockfrost project id</option>
              <option value="koios" ${p?.kind === "koios" ? "selected" : ""}>Koios (public, key optional)</option>
            </select>
          </label>
          <label class="field"><span>Preprod key</span><input class="input mono" name="key" type="password" autocomplete="off" value="${esc(p?.key ?? "")}" /></label>
          <div class="item__actions">
            <button class="btn btn--primary" type="submit">Save</button>
            ${p ? `<button class="btn btn--line" type="button" data-action="clear-provider">Clear</button>` : ""}
          </div>
        </form>
      </div>
      <div class="card panel">
        <div class="panel__head"><div><h3>Deployment</h3><p>Read from <code>public/deployment.preprod.json</code>.</p></div></div>
        ${
          d
            ? `<dl class="kv">
                <div><dt>Network</dt><dd>${esc(d.network)}</dd></div>
                <div><dt>Protocol Settings</dt><dd>${esc(shortAddr(d.protocolSettings.policyId, 10, 6))}</dd></div>
                <div><dt>Treasury</dt><dd>${esc(shortAddr(d.treasuryAddress, 12, 6))}</dd></div>
                <div><dt>Fee</dt><dd>${(d.feeBps / 100).toFixed(2)}%</dd></div>
                <div><dt>Test stablecoin</dt><dd>${esc(shortAddr(testUsdPolicy(), 10, 6))}</dd></div>
              </dl>`
            : notice("Not deployed yet. Run <code>just deploy-preprod</code>.")
        }
      </div>
    </div>`;
}

// --------------------------------------------- list hydration

type View = {
  code: string;
  d: MandateDeployment;
  balance: bigint;
  nextDue: number | null;
  exists: boolean;
};

async function loadViews(entries: { code: string; value: MandateDeployment }[]): Promise<View[]> {
  const c = readClient();
  if (!c) return [];
  return Promise.all(
    entries.map(async ({ code, value: d }) => {
      try {
        const utxo = await c.walletUtxo(d);
        if (!utxo) return { code, d, balance: 0n, nextDue: null, exists: false };
        return { code, d, balance: await c.balance(d), nextDue: await c.nextDue(d), exists: true };
      } catch {
        return { code, d, balance: 0n, nextDue: null, exists: false };
      }
    }),
  );
}

function status(v: View): { label: string; cls: string; due: boolean } {
  if (!v.exists) return { label: "Not found", cls: "chip--bad", due: false };
  if (v.nextDue === null) return { label: "Revoked", cls: "", due: false };
  if (Date.now() >= v.d.terms.expiresAt) return { label: "Expired", cls: "", due: false };
  const cost = v.d.terms.amount + feeOf(v.d.terms);
  if (v.balance < cost) return { label: "Needs top-up", cls: "chip--warn", due: false };
  if (v.nextDue <= chainNow()) return { label: "Due now", cls: "chip--warn", due: true };
  return { label: "Active", cls: "chip--ok", due: false };
}

function metrics(v: View): string {
  const sym = esc(symbolOf(v.d.terms.assetName));
  return `
    <div class="item__grid">
      <div class="metric"><span>Per ${esc(periodLabel(v.d.terms.period))}</span><strong>${fmtAmount(v.d.terms.amount)} ${sym}</strong></div>
      <div class="metric"><span>Wallet balance</span><strong>${fmtAmount(v.balance)} ${sym}</strong></div>
      <div class="metric"><span>Next pull</span><strong>${v.nextDue === null ? "—" : esc(when(v.nextDue))}</strong></div>
    </div>`;
}

async function hydrateLists() {
  const mine = $("#my-mandates");
  if (mine) {
    const views = await loadViews(store.mandates());
    if (views.length) {
      mine.innerHTML = views
        .map((v) => {
          const s = status(v);
          const isPayer = state.wallet && keyHashOf(state.wallet.address) === v.d.terms.payer;
          const attached = v.nextDue !== null;
          return `
            <article class="card item">
              <div class="item__top">
                <div>
                  <p class="item__title">To ${esc(shortAddr(v.d.terms.merchantAddress, 12, 6))}</p>
                  <p class="small muted">Ends ${esc(new Date(v.d.terms.expiresAt).toLocaleDateString())}</p>
                </div>
                <span class="chip ${s.cls}"><span class="dot"></span>${s.label}</span>
              </div>
              ${metrics(v)}
              <div class="item__actions">
                ${v.exists ? `<input class="input mono" style="max-width:120px;padding:9px 12px" data-topup="${esc(v.code)}" placeholder="Amount" inputmode="decimal" />
                <button class="btn btn--ghost btn--sm" data-action="topup" data-code="${esc(v.code)}" ${isPayer && attached ? "" : "disabled"}>Top up</button>
                <button class="btn btn--line btn--sm" data-action="withdraw" data-code="${esc(v.code)}" ${isPayer && v.balance > 0n ? "" : "disabled"}>Withdraw all</button>
                <button class="btn btn--danger btn--sm" data-action="revoke" data-code="${esc(v.code)}" ${isPayer && attached ? "" : "disabled"}>Revoke &amp; refund</button>
                <button class="btn btn--line btn--sm" data-action="copy" data-text="${esc(mandateLink(v.d))}">Copy code for merchant</button>` : ""}
                <button class="btn btn--line btn--sm" data-action="forget-mandate" data-code="${esc(v.code)}">Hide</button>
              </div>
            </article>`;
        })
        .join("");
    }
  }

  const subs = $("#subscribers");
  if (subs) {
    const views = await loadViews(store.subscribers());
    if (views.length) {
      subs.innerHTML = views
        .map((v) => {
          const s = status(v);
          const isMerchant = state.wallet && keyHashOf(state.wallet.address) === v.d.terms.merchant;
          return `
            <article class="card item">
              <div class="item__top">
                <div>
                  <p class="item__title">From ${esc(shortAddr(v.d.terms.payer, 8, 6))}</p>
                  <p class="small muted">${isMerchant ? "You collect this mandate" : "Connect the merchant wallet to collect"}</p>
                </div>
                <span class="chip ${s.cls}"><span class="dot"></span>${s.label}</span>
              </div>
              ${metrics(v)}
              <div class="item__actions">
                <button class="btn btn--primary btn--sm" data-action="pull" data-code="${esc(v.code)}" ${s.due && isMerchant ? "" : "disabled"}>Pull ${fmtAmount(v.d.terms.amount)}</button>
                <button class="btn btn--line btn--sm" data-action="forget-sub" data-code="${esc(v.code)}">Remove</button>
              </div>
            </article>`;
        })
        .join("");
    }
  }
}

// ------------------------------------------------------------------ actions

function findMandate(code: string): MandateDeployment {
  const all = [...store.mandates(), ...store.subscribers()];
  const hit = all.find((m) => m.code === code);
  if (!hit) throw new Error("Mandate not found in this browser");
  return hit.value;
}

const actions: Record<string, (el: HTMLElement) => void | Promise<void>> = {
  "wallet-menu": () => {
    state.walletMenu = !state.walletMenu;
    renderWalletSlot();
  },
  connect: async (el) => {
    const id = el.dataset.id!;
    const name = installedWallets().find((w) => w.id === id)?.name ?? id;
    state.walletMenu = false;
    state.connecting = name;
    renderWalletSlot();
    const t = toast(
      `Connecting to ${name}`,
      `Approve the request in ${name}. If no window opened, click the ${name} icon in your browser toolbar.`,
    );
    // Wallets wait silently while locked or not set up: give up after 90 s.
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(
        () =>
          reject(
            new Error(
              `${name} did not answer. Make sure a wallet is created and unlocked in ${name}, set to Preprod, then reload this page.`,
            ),
          ),
        90_000,
      ),
    );
    try {
      state.wallet = await Promise.race([connectWallet(id), timeout]);
      t.done(`Connected · ${shortAddr(state.wallet.address, 12, 6)}`, false, 3000);
      render();
    } catch (e) {
      t.fail(friendly(e));
    } finally {
      state.connecting = null;
      renderWalletSlot();
    }
  },
  disconnect: () => {
    state.wallet = null;
    state.walletMenu = false;
    renderWalletSlot();
    render();
  },
  "copy-address": () => {
    state.walletMenu = false;
    renderWalletSlot();
    void copy(state.wallet!.address, "Address copied");
  },
  tab: (el) => setTab(el.dataset.tabTo as Tab),
  copy: (el) => copy(el.dataset.text!),
  refresh: () => render(),
  "open-plan": () => {
    const value = $<HTMLInputElement>("#plan-input")?.value ?? "";
    openPlan(extractCode(value, "plan"));
  },
  "close-plan": () => {
    state.plan = null;
    history.replaceState(null, "", location.pathname);
    render();
  },
  faucet: async () => {
    if (!state.wallet) return void toast("Connect a wallet first").fail("Then mint test tUSDM.");
    const hash = await runTx("Minting 100 tUSDM", () =>
      client().mintTestUsd(state.wallet!.address, 100_000_000n),
    );
    if (hash) render();
  },
  subscribe: async () => {
    const plan = state.plan!.plan;
    const dep = state.deployment!;
    let deposit: bigint;
    try {
      deposit = parseAmount($<HTMLInputElement>("#deposit")!.value);
    } catch (e) {
      return void toast("Check the deposit").fail(friendly(e));
    }
    let deployment: MandateDeployment | null = null;
    const hash = await runTx("Subscribing", async () => {
      const res = await client().subscribe({
        plan,
        payerAddress: state.wallet!.address,
        treasuryAddress: dep.treasuryAddress,
        feeBps: dep.feeBps,
        protocolSettings: dep.protocolSettings,
        deposit,
        now: chainNow(),
      });
      deployment = res.deployment;
      return res.built;
    });
    if (hash && deployment) {
      store.addMandate(deployment);
      state.lastSubscription = deployment;
      state.plan = null;
      history.replaceState(null, "", location.pathname);
      render();
    }
  },
  topup: async (el) => {
    const code = el.dataset.code!;
    const input = document.querySelector<HTMLInputElement>(`[data-topup="${CSS.escape(code)}"]`);
    let amount: bigint;
    try {
      amount = parseAmount(input?.value ?? "");
    } catch (e) {
      return void toast("Check the amount").fail(friendly(e));
    }
    if (await runTx("Topping up", () => client().deposit(findMandate(code), amount))) render();
  },
  withdraw: async (el) => {
    const d = findMandate(el.dataset.code!);
    const c = client();
    const amount = await c.balance(d);
    if (await runTx("Withdrawing", () => c.withdraw(d, state.wallet!.address, amount))) render();
  },
  revoke: async (el) => {
    if (!confirm("Revoke this mandate? The merchant can never pull again, and the remaining balance comes back to your wallet in the same transaction.")) return;
    if (await runTx("Revoking", () => client().revoke(findMandate(el.dataset.code!)))) render();
  },
  pull: async (el) => {
    const d = findMandate(el.dataset.code!);
    if (await runTx("Collecting payment", () => client().pull(d, chainNow()))) render();
  },
  "add-sub": () => {
    try {
      store.addSubscriber(extractCode($<HTMLInputElement>("#sub-input")!.value, "mandate"));
      render();
    } catch {
      toast("That code is not valid").fail("Paste the full #mandate= link the payer sent you.");
    }
  },
  "forget-sub": (el) => {
    store.removeSubscriber(el.dataset.code!);
    render();
  },
  "forget-mandate": (el) => {
    store.removeMandate(el.dataset.code!);
    render();
  },
  "clear-provider": () => {
    saveProviderSettings(null);
    state.provider = providerSettings();
    render();
  },
};

function openPlan(code: string) {
  try {
    state.plan = { code, plan: decodePlan(code) };
    state.lastSubscription = null;
    history.replaceState(null, "", `#plan=${code}`);
    setTab("pay");
  } catch {
    toast("That plan link is not valid").fail("Ask the merchant for a fresh link.");
  }
}

document.addEventListener("click", (ev) => {
  const target = ev.target as HTMLElement;
  const tabLink = target.closest<HTMLElement>("[data-tab-link]");
  if (tabLink) setTab(tabLink.dataset.tabLink as Tab);
  const tabBtn = target.closest<HTMLElement>("[data-tab]");
  if (tabBtn && !tabBtn.closest("#app-root")) setTab(tabBtn.dataset.tab as Tab);
  const el = target.closest<HTMLElement>("[data-action]");
  if (el && actions[el.dataset.action!]) {
    ev.preventDefault();
    void actions[el.dataset.action!](el);
  } else if (state.walletMenu && !target.closest(".wallet-menu")) {
    state.walletMenu = false;
    renderWalletSlot();
  }
});

document.addEventListener("submit", (ev) => {
  const form = ev.target as HTMLFormElement;
  ev.preventDefault();
  const data = new FormData(form);
  if (form.id === "provider-form") {
    const key = String(data.get("key") ?? "").trim();
    const kind = String(data.get("kind")) as ProviderSettings["kind"];
    if (!key && kind !== "koios" && kind !== "hosted") return void toast("Enter a key").fail("Demeter and Blockfrost need a preprod key.");
    saveProviderSettings({ kind, key });
    state.provider = providerSettings();
    toast("Provider saved").done("", false, 2500);
    setTab("pay");
  }
  if (form.id === "plan-form") {
    try {
      const periods = Number(data.get("periods"));
      if (!Number.isInteger(periods) || periods < 1 || periods > 120) {
        throw new Error("Number of periods must be between 1 and 120");
      }
      const plan: Plan = {
        name: String(data.get("name") ?? "Plan").trim().slice(0, 40) || "Plan",
        merchant: keyHashOf(state.wallet!.address),
        merchantAddress: state.wallet!.address,
        policyId: testUsdPolicy(),
        assetName: TEST_USD_NAME,
        amount: parseAmount(String(data.get("amount"))),
        period: Number(data.get("period")),
        periods,
      };
      if (plan.amount <= 0n) throw new Error("Amount must be positive");
      if (plan.merchantAddress === state.deployment?.treasuryAddress) {
        throw new Error("The treasury address cannot be a merchant");
      }
      store.addPlan(plan);
      state.lastCreatedPlan = encodePlan(plan);
      render();
    } catch (e) {
      toast("Could not create the plan").fail(friendly(e));
    }
  }
});

// ------------------------------------------------------------------ boot

function route() {
  const hash = location.hash;
  if (hash.startsWith("#plan=")) {
    openPlan(extractCode(hash, "plan"));
  } else if (hash.startsWith("#mandate=")) {
    try {
      store.addSubscriber(extractCode(hash, "mandate"));
      history.replaceState(null, "", location.pathname);
      setTab("collect");
      document.getElementById("app")?.scrollIntoView();
      toast("Subscriber added").done("Connect your merchant wallet to collect.", false, 5000);
    } catch {
      setTab("pay");
    }
  } else {
    setTab(state.tab);
  }
}

async function boot() {
  renderWalletSlot();
  state.deployment = await loadDeployment();
  route();
  window.addEventListener("hashchange", () => {
    if (/^#(plan|mandate)=/.test(location.hash)) {
      route();
      document.getElementById("app")?.scrollIntoView();
    }
  });
  // Keep "Due now" fresh without hammering the provider.
  setInterval(() => {
    if (document.visibilityState === "visible" && state.tab !== "settings") void hydrateLists();
  }, 60_000);
}

void boot();
