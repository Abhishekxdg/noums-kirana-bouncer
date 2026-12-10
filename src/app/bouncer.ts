// Bouncer extras: policy simulator ("what-if" rules) and live run events (Forkbase webhooks + event feed -> SSE).
import { createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Request, Response } from "express";
import { MODEL, POLICY_NAME, env, raw } from "../forkbase/client.ts";

const SERVICE = () => env("FORKBASE_SERVICE_KEY");

export type Limits = { orderCapInr: number; reorderCapQty: number };
export const DEFAULT_LIMITS: Limits = { orderCapInr: 1000, reorderCapQty: 20 };

const BILL_RE = /(kirana_bills where total_inr > )(\d+)/;
const REORDER_RE = /(kirana_reorders where qty > )(\d+)/;

async function fb(method: string, path: string, body?: unknown) {
  const r = await raw(SERVICE(), method, path, body);
  if (r.status >= 400) throw new Error(`${method} ${path} -> ${r.status}: ${JSON.stringify(r.data).slice(0, 300)}`);
  return r.data;
}

export async function currentPolicy(): Promise<{ toml: string; limits: Limits }> {
  const pol = await fb("GET", "/agents/v1/policies");
  const file = pol?.files?.[POLICY_NAME()];
  const toml = typeof file === "string" ? file : file?.toml ?? file?.text ?? "";
  const bill = toml.match(BILL_RE);
  const reorder = toml.match(REORDER_RE);
  return {
    toml,
    limits: {
      orderCapInr: bill ? Number(bill[2]) : DEFAULT_LIMITS.orderCapInr,
      reorderCapQty: reorder ? Number(reorder[2]) : DEFAULT_LIMITS.reorderCapQty,
    },
  };
}

export async function buildPolicyToml(limits: Limits): Promise<string> {
  const tools: any[] = (await fb("GET", "/gateway/v1/tools"))?.tools ?? [];
  const id = (name: string) => {
    const t = tools.find((t) => (t.name.includes("__") ? t.name : `${t.server ?? t.connection}__${t.name}`) === name);
    if (!t) throw new Error(`tool ${name} not registered`);
    return t.id;
  };
  const toml = readFileSync("forkbase/policies/support_agent.toml", "utf8")
    .replace(BILL_RE, `$1${Math.round(limits.orderCapInr)}`)
    .replace(REORDER_RE, `$1${Math.round(limits.reorderCapQty)}`)
    .replace("{{ESCALATED_REFUND_CHANNEL}}", `tool.${id("billing__create_refund_escalated")}`)
    .replace("{{SUPPLIER_REORDER_CHANNEL}}", `tool.${id("supplier__draft_supplier_reorder")}`)
    .replace("{{DELETE_PRODUCT_CHANNEL}}", `tool.${id("inventory__delete_product")}`)
    .replace("{{MODEL_ALLOW}}", `${MODEL().split("/")[0]}/*`);
  if (toml.includes("{{")) throw new Error("policy template has unfilled placeholders");
  return toml;
}

function validLimits(body: any): Limits {
  const orderCapInr = Number(body?.orderCapInr);
  const reorderCapQty = Number(body?.reorderCapQty);
  if (!Number.isFinite(orderCapInr) || orderCapInr < 0 || orderCapInr > 2000) throw new Error("orderCapInr must be 0–2000 (the bill tool caps at ₹2,000)");
  if (!Number.isFinite(reorderCapQty) || reorderCapQty < 0 || reorderCapQty > 100) throw new Error("reorderCapQty must be 0–100 (the reorder tool caps at 100)");
  return { orderCapInr, reorderCapQty };
}

const toolOf = (a: any) => String(a?.channel ?? "").replace(/^tool\./, "");
const argsOf = (a: any) => a?.payload?.arguments ?? a?.payload ?? {};
const LIMIT_REASON = /bill_over_auto_limit|large_supplier_reorder/;
// Hold reasons the current rule set still produces regardless of the two limits; older-policy reasons are dropped.
const STICKY_REASON = /prompt injection|secret|refund_escalat|create_refund_escalated|delete|budget|guardrail: check|tool argument/i;

function verdictFor(run: any, actions: any[], limits: Limits) {
  const reasons: string[] = [];
  const base = (Array.isArray(run.outcome?.reasons) ? run.outcome.reasons : run.outcome?.reasons ? [String(run.outcome.reasons)] : [])
    .flatMap((r: string) => String(r).split(/;\s*/))
    .filter((r: string) => r && !LIMIT_REASON.test(r) && STICKY_REASON.test(r));
  reasons.push(...base);
  for (const a of actions) {
    const t = toolOf(a);
    const g = argsOf(a);
    if (t === "billing__create_bill" && Number(g.total_inr) > limits.orderCapInr) reasons.push(`Bill ₹${g.total_inr} is over the ₹${limits.orderCapInr} auto limit`);
    if (t === "supplier__draft_supplier_reorder" && Number(g.qty) > limits.reorderCapQty) reasons.push(`Reorder of ${g.qty} units is over the ${limits.reorderCapQty}-unit auto limit`);
  }
  return { verdict: reasons.length ? "held" : "auto", reasons };
}

export async function simulate(limitsIn: unknown) {
  const draft = validLimits(limitsIn);
  const { limits: live } = await currentPolicy();
  const runs: any[] = (await fb("GET", "/agents/v1/runs?limit=40"))?.runs ?? [];
  const decided = runs.filter((r) => ["held", "merged", "rejected", "undone"].includes(r.status));
  const draftToml = await buildPolicyToml(draft);
  // Staged actions live on held runs; sent ones are in the gateway's action log, keyed by run.
  const sent: any[] = (await fb("GET", "/gateway/v1/actions?limit=500"))?.actions ?? [];
  const sentByRun = new Map<string, any[]>();
  for (const a of sent) if (a.run) sentByRun.set(a.run, [...(sentByRun.get(a.run) ?? []), a]);

  const rows = await Promise.all(decided.map(async (r) => {
    const staged = r.outcome?.actions ?? r.actions;
    const actions: any[] = Array.isArray(staged) && staged.length ? staged : sentByRun.get(r.id) ?? [];
    const now = verdictFor(r, actions, live);
    const next = verdictFor(r, actions, draft);
    let engine: { merges: boolean; broken: string[] } | null = null;
    if (r.status === "held") {
      const c = await raw(SERVICE(), "POST", "/agents/v1/policies/check", { run: r.id, toml: draftToml });
      if (c.status < 400) engine = { merges: Boolean(c.data?.merges), broken: (c.data?.broken ?? []).map((b: any) => (typeof b === "string" ? b : b?.reason ?? b?.rule ?? JSON.stringify(b))) };
    }
    return {
      id: r.id, intent: r.intent, status: r.status, created_at: r.created_at,
      now: now.verdict, next: next.verdict, changed: now.verdict !== next.verdict, reasons: next.reasons, engine,
    };
  }));

  return {
    live, draft,
    summary: {
      runs: rows.length,
      autoNow: rows.filter((x) => x.now === "auto").length,
      autoNext: rows.filter((x) => x.next === "auto").length,
      changed: rows.filter((x) => x.changed).length,
    },
    rows,
  };
}

export async function applyLimits(limitsIn: unknown) {
  const limits = validLimits(limitsIn);
  const toml = await buildPolicyToml(limits);
  try {
    await fb("PUT", `/agents/v1/policies/${POLICY_NAME()}`, { toml });
  } catch (e) {
    // Forkbase can drop the keep-alive socket while reloading policies; confirm before failing.
    const check = await currentPolicy();
    if (check.limits.orderCapInr !== limits.orderCapInr || check.limits.reorderCapQty !== limits.reorderCapQty) throw e;
  }
  return (await currentPolicy()).limits;
}

// ---------------- Live events ----------------
type Client = Response;
const clients = new Set<Client>();
const seen: string[] = [];
let cursor: string | number = Date.now();
let webhookSecret: string | null = null;
let feedMode: "webhook" | "poll" = "poll";

export function broadcast(ev: any) {
  if (!ev?.id || seen.includes(ev.id)) return;
  seen.push(ev.id);
  if (seen.length > 500) seen.shift();
  const data = ev.data ?? {};
  const msg = {
    id: ev.id, type: ev.type, run: ev.run ?? data.run, at: ev.created_at ?? Date.now(),
    intent: data.intent, reasons: data.reasons ?? data.reason, approval_url: data.approval_url,
  };
  for (const c of clients) c.write(`data: ${JSON.stringify(msg)}\n\n`);
}

export function eventStream(req: Request, res: Response) {
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();
  res.write(`data: ${JSON.stringify({ type: "hello", mode: feedMode })}\n\n`);
  clients.add(res);
  const ping = setInterval(() => res.write(": ping\n\n"), 20000);
  req.on("close", () => { clearInterval(ping); clients.delete(res); });
}

export function verifyWebhook(body: string, header: string | undefined): boolean {
  if (!webhookSecret || !header) return false;
  const parts = Object.fromEntries(header.split(",").map((p) => p.split("=")));
  if (!parts.t || !parts.v1 || Math.abs(Date.now() / 1000 - Number(parts.t)) > 300) return false;
  const want = createHmac("sha256", webhookSecret).update(`${parts.t}.${body}`).digest("hex");
  return want.length === parts.v1.length && timingSafeEqual(Buffer.from(want), Buffer.from(parts.v1));
}

async function pollEvents() {
  try {
    const r = await raw(SERVICE(), "GET", `/agents/v1/events?after=${encodeURIComponent(String(cursor))}&limit=100`);
    const evs: any[] = r.data?.events ?? [];
    for (const ev of evs) broadcast(ev);
    if (r.data?.next) cursor = r.data.next;
  } catch { /* keep polling */ }
}

export async function startEventFeed() {
  const publicUrl = process.env.APP_PUBLIC_URL?.replace(/\/+$/, "");
  if (publicUrl) {
    try {
      const url = `${publicUrl}/api/forkbase/webhook`;
      const list = await fb("GET", "/agents/v1/webhooks");
      for (const h of list?.webhooks ?? []) if (h.url === url) await fb("DELETE", `/agents/v1/webhooks/${h.id}`);
      const made = await fb("POST", "/agents/v1/webhooks", { url, events: ["run.*"] });
      webhookSecret = made?.secret ?? null;
      feedMode = "webhook";
      console.log(`[bouncer] Forkbase webhook registered -> ${url}`);
    } catch (e: any) {
      console.warn("[bouncer] webhook registration failed, using event feed:", e?.message);
    }
  }
  // The event feed also runs alongside the webhook as a safety net (deliveries are de-duplicated by event id).
  setInterval(pollEvents, feedMode === "webhook" ? 5000 : 1500);
}
