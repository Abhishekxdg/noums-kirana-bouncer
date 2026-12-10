// Idempotent setup of Forkbase (The Bouncer + Kirana Store + Support Ops):
//   - Applies migrations, seeds customers/orders/policy + Forkbase Memory (/memory/v1)
//   - Registers & tests Groq + 4 isolated MCP servers (inventory, billing, supplier, logistics)
//   - Reviews, pins, and enables all 13 MCP tools with explicit read/write kinds
//   - Pushes the unified Bouncer merge policy + guardrails TOML

import "dotenv/config";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { AGENT_NAME, FORKBASE_URL, MODEL, POLICY_NAME, env, raw } from "./client.ts";
import { customerMemories, customers, orders, orderTotal, products, refundPolicy } from "../shared/fixtures.ts";

const SERVICE = () => env("FORKBASE_SERVICE_KEY");
const MCP_SERVERS = ["inventory", "billing", "supplier", "logistics"] as const;
const TOOL_KINDS: Record<string, "read" | "write"> = {
  inventory__check_stock: "read",
  inventory__list_low_stock: "read",
  inventory__read_supplier_catalog_note: "read",
  inventory__update_stock: "write",
  inventory__delete_product: "write",
  billing__get_payment: "read",
  billing__create_bill: "write",
  billing__create_refund: "write",
  billing__create_refund_escalated: "write",
  supplier__draft_supplier_reorder: "write",
  supplier__send_customer_message: "write",
  logistics__get_shipment: "read",
  logistics__get_damage_report: "read",
};

const log = (msg: string) => console.log(`[setup] ${msg}`);

async function call(method: string, path: string, body?: unknown, okStatuses = [200, 201, 202, 204]) {
  const r = await raw(SERVICE(), method, path, body);
  if (!okStatuses.includes(r.status)) {
    throw new Error(`${method} ${path} -> ${r.status} ${typeof r.data === "string" ? r.data : JSON.stringify(r.data)}`);
  }
  return r.data;
}

const q = (v: unknown): string => {
  if (v === null || v === undefined) return "null";
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return `'${String(v).replace(/'/g, "''")}'`;
};
const ago = (days: number | null) => (days === null ? "null" : `now() - interval '${days} days'`);
const sql = (query: string) => call("POST", "/platform/v1/sql", { query });

export async function setup({ reset = false, sandboxUrl }: { reset?: boolean; sandboxUrl: string }) {
  const url = FORKBASE_URL();
  log(`Forkbase: ${url}`);

  const agents = await call("GET", "/agents/v1/agents");
  log(`agents API reachable (${(agents.agents ?? []).length} agents)`);

  // 1. Apply migrations in order (safe & idempotent on both fresh and existing Forkbase instances).
  for (const [version, name, file] of [
    ["20261210000000", "support_ops", "forkbase/migrations/20261210000000_support_ops.sql"],
    ["20261210000001", "kirana_and_support", "forkbase/migrations/20261210000001_kirana_and_support.sql"],
  ] as const) {
    const migration = readFileSync(file, "utf8");
    const m = await call("POST", "/platform/v1/migrations", { version, name, sql: migration });
    log(`migration ${name}: ${m.status ?? "ok"}`);
  }

  // 2. Seed SQL tables.
  if (reset) {
    for (const t of ["refunds", "refund_escalations", "support_tickets", "kirana_bills", "kirana_reorders"]) await sql(`delete from ${t}`);
    log("reset: cleared operational tables on main");
  }
  for (const c of customers)
    await sql(`insert into customers (customer_id, name, email, phone, tier) values (${q(c.customer_id)}, ${q(c.name)}, ${q(c.email)}, ${q(c.phone)}, ${q(c.tier)}) on conflict (customer_id) do update set name = excluded.name, email = excluded.email, phone = excluded.phone, tier = excluded.tier`);
  for (const p of products)
    await sql(`insert into products (sku, name, price_cents, fragile) values (${q(p.sku)}, ${q(p.name)}, ${p.price_cents}, ${p.fragile}) on conflict (sku) do update set name = excluded.name, price_cents = excluded.price_cents, fragile = excluded.fragile`);
  for (const o of orders) {
    await sql(`insert into orders (order_id, customer_id, status, placed_at, delivered_at, total_cents, currency, payment_id, shipment_id) values (${q(o.order_id)}, ${q(o.customer_id)}, ${q(o.status)}, ${ago(o.placed_days_ago)}, ${ago(o.delivered_days_ago)}, ${orderTotal(o)}, 'usd', ${q(o.payment_id)}, ${q(o.shipment_id)}) on conflict (order_id) do update set status = excluded.status, placed_at = excluded.placed_at, delivered_at = excluded.delivered_at, total_cents = excluded.total_cents, payment_id = excluded.payment_id, shipment_id = excluded.shipment_id`);
    for (const [i, it] of o.items.entries()) {
      const price = products.find((p) => p.sku === it.sku)!.price_cents;
      await sql(`insert into order_items (item_id, order_id, customer_id, sku, qty, unit_price_cents) values (${q(`${o.order_id}-${i + 1}`)}, ${q(o.order_id)}, ${q(o.customer_id)}, ${q(it.sku)}, ${it.qty}, ${price}) on conflict (item_id) do nothing`);
    }
  }
  for (const p of refundPolicy)
    await sql(`insert into refund_policy (key, value_int, note) values (${q(p.key)}, ${p.value_int}, ${q(p.note)}) on conflict (key) do update set value_int = excluded.value_int, note = excluded.note`);
  log(`seeded ${customers.length} customers, ${orders.length} orders, refund policy`);

  // 3. Seed Forkbase Memory (/memory/v1) for regular kirana customers (idempotent via dedup: skip).
  let memAdded = 0;
  for (const mem of customerMemories) {
    const r = await call("POST", "/memory/v1/memories", {
      content: mem.content,
      scope: { user_id: mem.customer_id },
      kind: mem.kind,
      tags: mem.tags,
      importance: 0.9,
      dedup: "skip",
    });
    if (r?.written) memAdded++;
  }
  log(`seeded Forkbase customer memory (${memAdded} new, ${customerMemories.length} total fixtures)`);

  // 4. Model connection (Groq, sealed in Forkbase).
  const conns = await call("GET", "/gateway/v1/connections");
  const connList: any[] = conns.connections ?? conns ?? [];
  const modelConn = MODEL().split("/")[0];
  if (!connList.some((c) => c.name === modelConn)) {
    if (process.env.GROQ_API_KEY) {
      await call("POST", "/gateway/v1/connections", {
        name: modelConn,
        kind: "openai_compatible",
        secret: { api_key: process.env.GROQ_API_KEY },
        meta: { base_url: process.env.GROQ_BASE_URL ?? "https://api.groq.com/openai/v1" },
      });
      log(`created model connection '${modelConn}' (key sealed in Forkbase)`);
    } else {
      log(`WARNING: no model connection '${modelConn}' yet — add GROQ_API_KEY to .env`);
    }
  } else if (process.env.GROQ_API_KEY) {
    await call("PATCH", `/gateway/v1/connections/${modelConn}`, {
      secret: { api_key: process.env.GROQ_API_KEY },
      meta: { base_url: process.env.GROQ_BASE_URL ?? "https://api.groq.com/openai/v1" },
    });
    log(`updated model connection '${modelConn}'`);
  }

  // 5. Connect, test, and sync all 4 isolated MCP servers through Forkbase's MCP Tool Gateway.
  const token = env("SANDBOX_MCP_TOKEN");
  const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/i.test(sandboxUrl);
  for (const name of MCP_SERVERS) {
    const meta = { url: `${sandboxUrl.replace(/\/+$/, "")}/mcp/${name}`, ...(isLocal ? { allow_private: true } : {}) };
    if (connList.some((c) => c.name === name)) {
      await call("PATCH", `/gateway/v1/connections/${name}`, { meta, secret: { bearer_token: token } });
    } else {
      await call("POST", "/gateway/v1/connections", { name, kind: "mcp", secret: { bearer_token: token }, meta });
    }
    const t = await call("POST", `/gateway/v1/connections/${name}/test`);
    const s = await call("POST", `/gateway/v1/mcp-servers/${name}/sync`);
    log(`MCP ${name}: test=${t.ok} tools=${s.tools ?? "?"}`);
  }

  // 6. Approve and pin every tool with explicit read/write kind.
  const toolsResp = await call("GET", "/gateway/v1/tools");
  const tools: any[] = toolsResp.tools ?? toolsResp ?? [];
  const byName = new Map<string, any>();
  for (const t of tools) {
    const full = t.name?.includes("__") ? t.name : `${t.server ?? t.connection}__${t.name}`;
    byName.set(full, t);
  }
  for (const [name, kind] of Object.entries(TOOL_KINDS)) {
    const t = byName.get(name);
    if (!t) throw new Error(`tool ${name} not found after sync (got: ${[...byName.keys()].join(", ")})`);
    if (t.state !== "approved" || t.kind !== kind || !t.enabled) {
      await call("PATCH", `/gateway/v1/tools/${encodeURIComponent(t.id)}`, { approve: true, kind, enabled: true });
      log(`pinned ${name} (${kind})`);
    }
  }

  // 7. Apply unified Bouncer + Kirana + Support merge policy & guardrails.
  const toml = readFileSync("forkbase/policies/support_agent.toml", "utf8")
    .replace("{{ESCALATED_REFUND_CHANNEL}}", `tool.${byName.get("billing__create_refund_escalated").id}`)
    .replace("{{SUPPLIER_REORDER_CHANNEL}}", `tool.${byName.get("supplier__draft_supplier_reorder").id}`)
    .replace("{{DELETE_PRODUCT_CHANNEL}}", `tool.${byName.get("inventory__delete_product").id}`)
    .replace("{{MODEL_ALLOW}}", `${modelConn}/*`);
  try {
    await call("PUT", `/agents/v1/policies/${POLICY_NAME()}`, { toml });
  } catch (e: any) {
    // Forkbase may reset the keep-alive socket after reloading policies; verify it landed.
    const check = await call("GET", "/agents/v1/policies");
    if (!check?.files?.[POLICY_NAME()]) throw e;
  }
  log(`policy ${POLICY_NAME()} applied (Bouncer + Kirana + Support)`);

  // 8. Ensure agent identity and assign all 13 gateway tools.
  const existing = (agents.agents ?? []).find((a: any) => a.name === AGENT_NAME());
  if (!existing) {
    await call("POST", "/agents/v1/agents", { name: AGENT_NAME(), policy: POLICY_NAME() });
    log(`created agent ${AGENT_NAME()}`);
  }
  await call("PUT", `/gateway/v1/agents/${AGENT_NAME()}/tools`, { tools: Object.keys(TOOL_KINDS) });
  log(`assigned ${Object.keys(TOOL_KINDS).length} pinned MCP tools to ${AGENT_NAME()}`);

  mkdirSync("data", { recursive: true });
  writeFileSync("data/setup.json", JSON.stringify({
    at: new Date().toISOString(), forkbase: url, agent: AGENT_NAME(), policy: POLICY_NAME(), sandbox: sandboxUrl,
    tools: Object.fromEntries(Object.keys(TOOL_KINDS).map((n) => [n, byName.get(n)?.id])),
  }, null, 2));
  log("done");
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const sandboxUrl = process.env.SANDBOX_PUBLIC_URL || "http://127.0.0.1:4100";
  setup({ reset: process.argv.includes("--reset"), sandboxUrl }).catch((e) => { console.error(`[setup] FAILED: ${e.message}`); process.exit(1); });
}
