import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@/lib/email", () => ({ appUrl: (p: string) => `https://example.test${p}` }));

const { flutterwave } = await import("./flutterwave");

type Call = { url: string; method: string; body: unknown; auth: string | null };
let calls: Call[] = [];
let reply: (url: string) => { status?: number; json: unknown };

beforeEach(() => {
  calls = [];
  process.env.FLW_SECRET_KEY = "FLWSECK_TEST-abc";
  process.env.FLW_SECRET_HASH = "my-hash";
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, method: init.method ?? "GET", body: init.body ? JSON.parse(String(init.body)) : null, auth: new Headers(init.headers).get("authorization") });
    const r = reply(url);
    return new Response(JSON.stringify(r.json), { status: r.status ?? 200 });
  });
});
afterEach(() => vi.unstubAllGlobals());

describe("flutterwave adapter", () => {
  it("starts checkout in naira with our reference and returns the hosted link", async () => {
    reply = () => ({ json: { status: "success", message: "ok", data: { link: "https://checkout.flutterwave.com/x" } } });
    const r = await flutterwave.initialize({ reference: "LWD-1", amountKobo: 1500050, email: "a@b.c", callbackUrl: "https://example.test/cb" });
    expect(r.authorizationUrl).toBe("https://checkout.flutterwave.com/x");
    expect(calls[0].url).toBe("https://api.flutterwave.com/v3/payments");
    expect(calls[0].auth).toBe("Bearer FLWSECK_TEST-abc");
    expect(calls[0].body).toMatchObject({ tx_ref: "LWD-1", amount: 15000.5, currency: "NGN", redirect_url: "https://example.test/cb" });
  });

  it("verify: paid only for a successful NGN charge, amount back in kobo", async () => {
    reply = () => ({ json: { status: "success", message: "", data: { id: 9, tx_ref: "LWD-1", status: "successful", amount: 15000.5, charged_amount: 15000.5, currency: "NGN" } } });
    expect(await flutterwave.verify("LWD-1")).toEqual({ status: "paid", amountKobo: 1500050 });
    reply = () => ({ json: { status: "success", message: "", data: { id: 9, tx_ref: "LWD-1", status: "successful", amount: 10, charged_amount: 10, currency: "USD" } } });
    expect((await flutterwave.verify("LWD-1")).status).toBe("pending");
    reply = () => ({ status: 400, json: { status: "error", message: "No transaction was found", data: null } });
    expect((await flutterwave.verify("LWD-1")).status).toBe("pending");
  });

  it("webhook: rejects a wrong hash, maps charge and transfer events", () => {
    const body = JSON.stringify({ event: "charge.completed", data: { tx_ref: "LWD-1", status: "successful" } });
    expect(flutterwave.parseWebhook(body, "wrong")).toBeNull();
    expect(flutterwave.parseWebhook(body, null)).toBeNull();
    expect(flutterwave.parseWebhook(body, "my-hash")).toEqual({ event: "charge.success", reference: "LWD-1" });
    const t = JSON.stringify({ event: "transfer.completed", data: { reference: "WDR-1", status: "FAILED" } });
    expect(flutterwave.parseWebhook(t, "my-hash")).toEqual({ event: "transfer.failed", reference: "WDR-1" });
  });

  it("transfer: pending while Flutterwave queues it; throws on an unclear server error", async () => {
    reply = () => ({ json: { status: "success", message: "", data: { id: 77, status: "NEW" } } });
    const r = await flutterwave.transfer({ reference: "WDR-1", amountKobo: 500000, bankCode: "058", accountNumber: "0123456789", accountName: "A" });
    expect(r).toEqual({ status: "pending", providerRef: "77" });
    expect(calls[0].body).toMatchObject({ amount: 5000, account_bank: "058", reference: "WDR-1" });
    reply = () => ({ status: 502, json: null });
    await expect(flutterwave.transfer({ reference: "WDR-2", amountKobo: 1, bankCode: "058", accountNumber: "0123456789", accountName: "A" })).rejects.toThrow();
  });

  it("refund: looks up the transaction id then refunds in naira", async () => {
    reply = (url) =>
      url.includes("verify_by_reference")
        ? { json: { status: "success", message: "", data: { id: 42, tx_ref: "LWD-1", status: "successful", amount: 100, charged_amount: 100, currency: "NGN" } } }
        : { json: { status: "success", message: "", data: { id: 5, status: "completed" } } };
    expect(await flutterwave.refund({ reference: "LWD-1", amountKobo: 2500 })).toEqual({ status: "processed", providerRef: "5" });
    expect(calls[1].url).toBe("https://api.flutterwave.com/v3/transactions/42/refund");
    expect(calls[1].body).toEqual({ amount: 25 });
  });
});
