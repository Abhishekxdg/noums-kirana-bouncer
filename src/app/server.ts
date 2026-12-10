// Product web server + API for the autonomous e-commerce support agent.
// All state, approvals, policy enforcement, guardrails, memory, and audit ledger live in hosted Forkbase.
// This server is only the UI/product layer + operator console.

import "dotenv/config";
import express from "express";
import { readFileSync } from "node:fs";
import { createHmac, timingSafeEqual } from "node:crypto";
import { resolve } from "node:path";
import { runSupportAgent, runSupportAgentStream } from "../agent/runner.ts";
import { AGENT_NAME, FORKBASE_URL, MODEL, POLICY_NAME, env, raw } from "../forkbase/client.ts";
import { applyLimits, broadcast, currentPolicy, eventStream, simulate, startEventFeed, verifyWebhook } from "./bouncer.ts";
import { lastRestock, runRestockAgent, startRestockSchedule } from "../agent/restock.ts";
import { evalState, runEvals } from "./evals.ts";

const PORT = Number(process.env.PORT ?? process.env.APP_PORT ?? 3000);
const SANDBOX_LOCAL = () => `http://127.0.0.1:${process.env.SANDBOX_PORT ?? 4100}`;
const SERVICE = () => env("FORKBASE_SERVICE_KEY");
const SANDBOX_ADMIN = () => env("SANDBOX_ADMIN_TOKEN", env("SANDBOX_MCP_TOKEN"));

async function fbSql(query: string) {
  const r = await raw(SERVICE(), "POST", "/platform/v1/sql", { query });
  if (r.status >= 400) throw new Error(`SQL error (${r.status}): ${JSON.stringify(r.data)}`);
  const first = r.data?.results?.[0] ?? r.data;
  const cols: string[] = first?.columns ?? [];
  const rows: any[][] = first?.rows ?? [];
  return rows.map((row) => Object.fromEntries(cols.map((c, i) => [c, row[i]])));
}

async function sandboxFetch(path: string, method = "GET", body?: unknown) {
  const res = await fetch(`${SANDBOX_LOCAL()}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${SANDBOX_ADMIN()}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`Sandbox ${method} ${path} -> ${res.status}: ${JSON.stringify(data)}`);
  return data;
}

const app = express();
app.set("trust proxy", true); // Cloud Run: req.ip is the visitor (X-Forwarded-For), not the proxy

// Forkbase run events (signed). Registered before the JSON parser so the signature is checked on the raw body.
app.post("/api/forkbase/webhook", express.raw({ type: "*/*", limit: "1mb" }), (req, res) => {
  const body = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : "";
  if (!verifyWebhook(body, req.header("forkbase-signature"))) return res.status(401).json({ error: "bad signature" });
  try { broadcast(JSON.parse(body)); } catch { /* ignore malformed */ }
  res.json({ ok: true });
});

app.use(express.json({ limit: "1mb" }));

// ---------- Owner sign-in (on when OWNER_PASSWORD is set) ----------
// Protects every action that changes the store or the rules. Reading the Bouncer stays open.
const OWNER_PASSWORD = () => process.env.OWNER_PASSWORD ?? "";
const ownerSecret = () => createHmac("sha256", "noums-owner").update(`${OWNER_PASSWORD()}:${env("FORKBASE_SERVICE_KEY")}`).digest();
const signOwner = (exp: number) => `${exp}.${createHmac("sha256", ownerSecret()).update(String(exp)).digest("hex")}`;
function isOwner(req: express.Request) {
  if (!OWNER_PASSWORD()) return true;
  const raw = (req.headers.cookie ?? "").split(/;\s*/).find((c) => c.startsWith("noums_owner="))?.slice(12) ?? "";
  const [exp, sig] = raw.split(".");
  if (!exp || !sig || Number(exp) < Date.now()) return false;
  const want = signOwner(Number(exp)).split(".")[1];
  return want.length === sig.length && timingSafeEqual(Buffer.from(want), Buffer.from(sig));
}
function requireOwner(req: express.Request, res: express.Response, next: express.NextFunction) {
  if (isOwner(req)) return next();
  res.status(401).json({ error: "owner_sign_in_required", message: "Sign in as the store owner to do this." });
}
app.get("/api/owner/me", (req, res) => res.json({ required: Boolean(OWNER_PASSWORD()), signedIn: isOwner(req) }));
app.post("/api/owner/login", (req, res) => {
  const given = String(req.body?.password ?? "");
  const want = OWNER_PASSWORD();
  const ok = Boolean(want) && given.length === want.length && timingSafeEqual(Buffer.from(given), Buffer.from(want));
  if (!ok) return res.status(401).json({ error: "wrong_password", message: "That password isn't right." });
  const exp = Date.now() + 12 * 3600 * 1000;
  const secure = req.secure || req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
  res.setHeader("Set-Cookie", `noums_owner=${signOwner(exp)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=43200${secure}`);
  res.json({ ok: true });
});
app.post("/api/owner/logout", (_req, res) => {
  res.setHeader("Set-Cookie", "noums_owner=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0");
  res.json({ ok: true });
});
app.use(["/api/runs/:id/approve", "/api/runs/:id/reject", "/api/runs/:id/undo", "/api/policy/apply", "/api/sandbox", "/api/agents/restock/run", "/api/evals/run"], (req, res, next) =>
  req.method === "GET" ? next() : requireOwner(req, res, next));
app.use("/images", express.static(resolve("public/images")));

// Proxy /mcp/* to the local isolated MCP sandbox server so hosted Forkbase can reach it over public HTTPS.
app.all("/mcp/:name", async (req, res) => {
  try {
    const headers: Record<string, string> = {};
    for (const h of ["authorization", "content-type", "accept", "mcp-session-id"]) {
      const v = req.headers[h];
      if (typeof v === "string") headers[h] = v;
    }
    const r = await fetch(`${SANDBOX_LOCAL()}/mcp/${encodeURIComponent(req.params.name)}`, {
      method: req.method,
      headers,
      body: ["GET", "HEAD"].includes(req.method) ? undefined : JSON.stringify(req.body ?? {}),
    });
    res.status(r.status);
    const ct = r.headers.get("content-type");
    if (ct) res.setHeader("content-type", ct);
    const text = await r.text();
    res.send(text);
  } catch (e: any) {
    res.status(502).json({ error: e?.message ?? "sandbox proxy error" });
  }
});

app.get("/", (_req, res) => {
  res.type("html").send(readFileSync(resolve("src/app/ui.html"), "utf8"));
});

app.get("/api/overview", async (_req, res) => {
  try {
    const [customers, orders, tickets, refunds, escalations, policy, kiranaBills, kiranaReorders, runs, hits, actions, sandbox] = await Promise.all([
      fbSql("select customer_id, name, email, tier from customers order by customer_id"),
      fbSql("select order_id, customer_id, status, placed_at, delivered_at, total_cents, currency, payment_id, shipment_id from orders order by order_id"),
      fbSql("select ticket_id, customer_id, order_id, category, status, summary, resolution, created_at from support_tickets order by created_at desc limit 40"),
      fbSql("select refund_id, customer_id, order_id, ticket_id, amount_cents, currency, reason, created_at from refunds order by created_at desc limit 40"),
      fbSql("select escalation_id, customer_id, order_id, ticket_id, amount_cents, currency, reason, created_at from refund_escalations order by created_at desc limit 40"),
      fbSql("select key, value_int, note from refund_policy order by key"),
      fbSql("select bill_id, customer_id, items_json, total_inr, status, notes, created_at from kirana_bills order by created_at desc limit 40"),
      fbSql("select reorder_id, customer_id, sku, qty, supplier, message, created_at from kirana_reorders order by created_at desc limit 40"),
      raw(SERVICE(), "GET", "/agents/v1/runs?limit=60"),
      raw(SERVICE(), "GET", "/agents/v1/guardrails/hits?limit=50"),
      raw(SERVICE(), "GET", "/gateway/v1/actions?limit=30"),
      sandboxFetch("/sandbox/state"),
    ]);

    res.json({
      config: {
        forkbaseUrl: FORKBASE_URL(),
        agent: AGENT_NAME(),
        policy: POLICY_NAME(),
        model: MODEL(),
      },
      data: { customers, orders, tickets, refunds, escalations, policy, kiranaBills, kiranaReorders },
      // Read-only chats either never fork or have their fork discarded: they changed nothing, so the Bouncer skips them.
      runs: (runs.data?.runs ?? runs.data ?? []).filter((r: any) => r.status !== "discarded").slice(0, 40),
      guardrailHits: hits.data?.hits ?? hits.data ?? [],
      actions: actions.data?.actions ?? actions.data ?? [],
      sandbox,
    });
  } catch (e: any) {
    res.status(500).json({ error: e?.message ?? String(e) });
  }
});

app.post("/api/chat", async (req, res) => {
  try {
    const { customerId, message, history, threadId } = req.body ?? {};
    if (typeof customerId !== "string" || !customerId.trim() || typeof message !== "string" || !message.trim()) {
      return res.status(400).json({ error: "customerId and message are required" });
    }
    const result = await runSupportAgent({ customerId: customerId.trim(), message: message.trim(), history, threadId });
    res.json(result);
  } catch (e: any) {
    console.error("[chat]", e);
    res.status(500).json({ error: e?.message ?? String(e) });
  }
});

// Simple per-IP limit on agent calls (each one spends model credits): 20 a minute.
const hits = new Map<string, number[]>();
function rateLimited(ip: string, max = 20, windowMs = 60_000) {
  const now = Date.now();
  const list = (hits.get(ip) ?? []).filter((t) => now - t < windowMs);
  list.push(now);
  hits.set(ip, list);
  if (hits.size > 5000) hits.clear();
  return list.length > max;
}

const customerNames = new Map<string, string>();
async function customerName(id: string) {
  if (!customerNames.has(id)) {
    const rows = await fbSql(`select name from customers where customer_id = '${id.replace(/[^a-z0-9_]/gi, "")}'`).catch(() => []);
    if (rows[0]?.name) customerNames.set(id, rows[0].name);
  }
  return customerNames.get(id);
}

app.post("/api/chat/stream", async (req, res) => {
  if (rateLimited(req.ip ?? "?")) return res.status(429).json({ error: "Too many requests. Please wait a minute." });
  const { customerId, message, history, threadId, cart, checkout } = req.body ?? {};
  if (typeof customerId !== "string" || !customerId.trim() || typeof message !== "string" || !message.trim()) {
    return res.status(400).json({ error: "customerId and message are required" });
  }
  const checkoutReq = checkout?.payment === "cod" ? { payment: "cod" as const, address: typeof checkout.address === "string" ? checkout.address : undefined } : undefined;
  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  const sendEvent = (ev: unknown) => {
    res.write(`data: ${JSON.stringify(ev)}\n\n`);
  };

  try {
    await runSupportAgentStream({ customerId: customerId.trim(), customerName: await customerName(customerId.trim()), message: message.trim(), history, threadId, cart: Array.isArray(cart) ? cart : undefined, checkout: checkoutReq }, sendEvent);
  } catch (e: any) {
    console.error("[chat/stream]", e);
    sendEvent({ type: "error", message: e?.message ?? String(e) });
  } finally {
    res.end();
  }
});

app.get("/api/runs/:id", async (req, res) => {
  try {
    const id = encodeURIComponent(req.params.id);
    const [runRes, changesRes, ledgerRes, hitsRes, memRes] = await Promise.all([
      raw(SERVICE(), "GET", `/agents/v1/runs/${id}`),
      raw(SERVICE(), "GET", `/agents/v1/runs/${id}/changes`),
      raw(SERVICE(), "GET", `/agents/v1/runs/${id}/ledger`),
      raw(SERVICE(), "GET", `/agents/v1/guardrails/hits?run=${id}`),
      raw(SERVICE(), "GET", `/memory/v1/runs/${id}`),
    ]);
    res.json({
      run: runRes.data,
      changes: changesRes.data,
      ledger: ledgerRes.data?.entries ?? [],
      guardrailHits: hitsRes.data?.hits ?? hitsRes.data ?? [],
      memoryChanges: memRes.data?.changes ?? memRes.data ?? [],
    });
  } catch (e: any) {
    res.status(500).json({ error: e?.message ?? String(e) });
  }
});

app.post("/api/runs/:id/approve", async (req, res) => {
  const r = await raw(SERVICE(), "POST", `/agents/v1/runs/${encodeURIComponent(req.params.id)}/approve`);
  res.status(r.status).json(r.data);
});

app.post("/api/runs/:id/reject", async (req, res) => {
  const r = await raw(SERVICE(), "POST", `/agents/v1/runs/${encodeURIComponent(req.params.id)}/reject`, {
    reason: req.body?.reason ?? "Rejected by operator",
  });
  res.status(r.status).json(r.data);
});

app.post("/api/runs/:id/undo", async (req, res) => {
  const r = await raw(SERVICE(), "POST", `/agents/v1/runs/${encodeURIComponent(req.params.id)}/undo`, {
    skip_changed: Boolean(req.body?.skip_changed),
  });
  res.status(r.status).json(r.data);
});

app.post("/api/sandbox/damage-reports", async (req, res) => {
  try {
    const data = await sandboxFetch("/sandbox/damage-reports", "POST", req.body);
    res.status(201).json(data);
  } catch (e: any) {
    res.status(400).json({ error: e?.message ?? String(e) });
  }
});

app.post("/api/sandbox/supplier-notes", async (req, res) => {
  try {
    const data = await sandboxFetch("/sandbox/supplier-notes", "POST", req.body);
    res.status(201).json(data);
  } catch (e: any) {
    res.status(400).json({ error: e?.message ?? String(e) });
  }
});

app.post("/api/sandbox/reset", async (_req, res) => {
  try {
    const data = await sandboxFetch("/sandbox/reset", "POST");
    res.json({ ok: true, seeded_at: data.seeded_at });
  } catch (e: any) {
    res.status(500).json({ error: e?.message ?? String(e) });
  }
});

app.get("/api/events/stream", eventStream);

app.post("/api/agents/restock/run", async (req, res) => {
  if (rateLimited(`restock:${req.ip}`, 3)) return res.status(429).json({ error: "Too many restock runs. Please wait a minute." });
  try { res.json(await runRestockAgent("manual")); } catch (e: any) { res.status(500).json({ error: e?.message ?? String(e) }); }
});

app.get("/api/agents/restock/last", (_req, res) => res.json(lastRestock ?? {}));

app.post("/api/evals/run", async (req, res) => {
  if (rateLimited(`evals:${req.ip}`, 2, 10 * 60_000)) return res.status(429).json({ error: "The attack suite can run twice every 10 minutes." });
  res.json(await runEvals());
});
app.get("/api/evals", (_req, res) => res.json(evalState));

app.get("/api/policy/limits", async (_req, res) => {
  try { res.json((await currentPolicy()).limits); } catch (e: any) { res.status(500).json({ error: e?.message ?? String(e) }); }
});

app.post("/api/policy/simulate", async (req, res) => {
  try { res.json(await simulate(req.body)); } catch (e: any) { res.status(400).json({ error: e?.message ?? String(e) }); }
});

app.post("/api/policy/apply", async (req, res) => {
  try { res.json({ ok: true, limits: await applyLimits(req.body) }); } catch (e: any) { res.status(400).json({ error: e?.message ?? String(e) }); }
});

app.get("/health", (_req, res) => res.json({ ok: true }));

app.listen(PORT, "0.0.0.0", () => {
  console.log(`[app] NOUMS Kirana & Support UI on http://0.0.0.0:${PORT}`);
  startEventFeed().catch((e) => console.warn("[bouncer] event feed failed:", e?.message));
  startRestockSchedule();
});
