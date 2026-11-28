import "server-only";
import { timingSafeEqual } from "node:crypto";
import type { Bank, PaymentProvider } from "./index";

// Flutterwave v3 adapter (https://developer.flutterwave.com/docs).
// Env: FLW_SECRET_KEY (FLWSECK-… or FLWSECK_TEST-…), FLW_SECRET_HASH (the
// "Secret hash" set on the dashboard's Webhooks page). Amounts are sent in naira
// and converted back to kobo; our order reference is Flutterwave's tx_ref.

const API = "https://api.flutterwave.com/v3";

function key() {
  const k = process.env.FLW_SECRET_KEY;
  if (!k) throw new Error("FLW_SECRET_KEY is not set");
  return k;
}

type Res<T> = { status: string; message: string; data: T };

async function flw<T>(path: string, init?: { method?: string; body?: unknown }): Promise<{ ok: boolean; status: number; json: Res<T> | null }> {
  const res = await fetch(API + path, {
    method: init?.method ?? "GET",
    headers: { Authorization: `Bearer ${key()}`, "Content-Type": "application/json" },
    body: init?.body ? JSON.stringify(init.body) : undefined,
    cache: "no-store",
    signal: AbortSignal.timeout(20000),
  });
  const json = (await res.json().catch(() => null)) as Res<T> | null;
  return { ok: res.ok && json?.status === "success", status: res.status, json };
}

const toNaira = (kobo: number) => Math.round(kobo) / 100;
const toKobo = (naira: number) => Math.round(Number(naira) * 100);

function safeEqual(a: string, b: string) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

type Txn = { id: number; tx_ref: string; status: string; amount: number; charged_amount: number; currency: string };

async function findTransaction(reference: string): Promise<Txn | null> {
  const r = await flw<Txn>(`/transactions/verify_by_reference?tx_ref=${encodeURIComponent(reference)}`);
  return r.ok && r.json?.data ? r.json.data : null;
}

let bankCache: { at: number; banks: Bank[] } | null = null;

export const flutterwave: PaymentProvider = {
  name: "flutterwave",
  signatureHeader: "verif-hash",

  async initialize({ reference, amountKobo, email, callbackUrl }) {
    const r = await flw<{ link: string }>("/payments", {
      method: "POST",
      body: {
        tx_ref: reference,
        amount: toNaira(amountKobo),
        currency: "NGN",
        redirect_url: callbackUrl,
        customer: { email },
        customizations: { title: "Lawdemy", description: "Course purchase" },
      },
    });
    if (!r.ok || !r.json?.data?.link) throw new Error(`Flutterwave initialize failed: ${r.json?.message ?? r.status}`);
    return { authorizationUrl: r.json.data.link, providerRef: reference };
  },

  async verify(reference) {
    const t = await findTransaction(reference);
    if (!t) return { status: "pending", amountKobo: 0 };
    // Only a successful NGN charge for this exact reference counts as paid.
    if (t.status === "successful" && t.currency === "NGN" && t.tx_ref === reference) return { status: "paid", amountKobo: toKobo(t.amount) };
    if (t.status === "failed") return { status: "failed", amountKobo: 0 };
    return { status: "pending", amountKobo: 0 };
  },

  parseWebhook(rawBody, signature) {
    const hash = process.env.FLW_SECRET_HASH;
    if (!hash || !signature || !safeEqual(hash, signature)) return null;
    try {
      const j = JSON.parse(rawBody);
      const event: string = j.event ?? j["event.type"] ?? "";
      const d = j.data ?? {};
      const status = String(d.status ?? "").toLowerCase();
      if (event === "charge.completed" && d.tx_ref) {
        if (status === "successful") return { event: "charge.success", reference: d.tx_ref };
        if (status === "failed") return { event: "charge.failed", reference: d.tx_ref };
        return null;
      }
      if (event === "transfer.completed" && d.reference) {
        if (status === "successful") return { event: "transfer.success", reference: d.reference };
        if (status === "failed") return { event: "transfer.failed", reference: d.reference };
      }
      return null;
    } catch {
      return null;
    }
  },

  async listBanks() {
    if (bankCache && Date.now() - bankCache.at < 6 * 3600_000) return bankCache.banks;
    const r = await flw<{ code: string; name: string }[]>("/banks/NG");
    if (!r.ok || !r.json?.data) return bankCache?.banks ?? [];
    const banks = r.json.data.map((b) => ({ code: b.code, name: b.name })).sort((a, b) => a.name.localeCompare(b.name));
    bankCache = { at: Date.now(), banks };
    return banks;
  },

  async suggestBank() {
    // Flutterwave has no "which bank owns this account number" lookup; the instructor picks the bank.
    return null;
  },

  async resolveAccount(accountNumber, bankCode) {
    if (!/^\d{10}$/.test(accountNumber)) return null;
    const r = await flw<{ account_name: string }>("/accounts/resolve", { method: "POST", body: { account_number: accountNumber, account_bank: bankCode } });
    return r.ok && r.json?.data?.account_name ? r.json.data.account_name : null;
  },

  async transfer({ reference, amountKobo, bankCode, accountNumber }) {
    const r = await flw<{ id: number; status: string; complete_message?: string }>("/transfers", {
      method: "POST",
      body: { account_bank: bankCode, account_number: accountNumber, amount: toNaira(amountKobo), currency: "NGN", debit_currency: "NGN", reference, narration: "Lawdemy earnings withdrawal" },
    });
    // Unknown outcome (server error / unreadable reply): throw so the withdrawal stays Pending for reconciliation.
    if (r.status >= 500 || !r.json) throw new Error(`Flutterwave transfer: unclear response (${r.status})`);
    if (!r.ok || !r.json.data) return { status: "failed", providerRef: "", failureReason: r.json.message ?? "Transfer could not be started" };
    const s = r.json.data.status.toUpperCase();
    if (s === "FAILED") return { status: "failed", providerRef: String(r.json.data.id), failureReason: r.json.data.complete_message || "Transfer failed" };
    if (s === "SUCCESSFUL") return { status: "successful", providerRef: String(r.json.data.id) };
    // NEW / PENDING: the transfer.completed webhook settles it.
    return { status: "pending", providerRef: String(r.json.data.id) };
  },

  async transferStatus(reference) {
    const r = await flw<{ status: string; amount: number; reference: string }[]>(`/transfers?reference=${encodeURIComponent(reference)}`);
    const t = r.ok ? r.json?.data?.find((x) => x.reference === reference) : undefined;
    if (!t) return { status: "unknown", amountKobo: 0 };
    const s = t.status.toUpperCase();
    const status = s === "SUCCESSFUL" ? "successful" : s === "FAILED" ? "failed" : "pending";
    return { status, amountKobo: toKobo(t.amount) };
  },

  async refund({ reference, amountKobo }) {
    if (amountKobo <= 0) return { status: "failed", providerRef: "", failureReason: "Nothing to refund" };
    const t = await findTransaction(reference);
    if (!t || t.status !== "successful") return { status: "failed", providerRef: "", failureReason: "Payment not found at Flutterwave" };
    const r = await flw<{ id: number; status: string }>(`/transactions/${t.id}/refund`, { method: "POST", body: { amount: toNaira(amountKobo) } });
    if (!r.ok || !r.json?.data) return { status: "failed", providerRef: "", failureReason: r.json?.message ?? "Refund failed" };
    const s = String(r.json.data.status).toLowerCase();
    return { status: s === "completed" || s === "successful" ? "processed" : "pending", providerRef: String(r.json.data.id) };
  },
};
