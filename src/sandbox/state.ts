// Isolated sandbox state for all 4 external MCP servers:
//   - inventory (kirana catalog, live stock, supplier catalog notes/files)
//   - billing   (kirana bills + e-commerce payments/refunds)
//   - supplier  (supplier reorder outbox + customer message outbox)
//   - logistics (carrier shipments + damage reports)

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DAY, customers, damageReports, kiranaCatalog, orderTotal, orders, supplierNotes, type KiranaItem } from "../shared/fixtures.ts";

export interface Payment {
  payment_id: string; order_id: string; customer_id: string; amount_cents: number; currency: string;
  card: string; captured_at: string; refunded_cents: number;
}
export interface SandboxRefund {
  sandbox_refund_id: string; kind: "auto" | "escalated"; payment_id: string; order_id: string; customer_id: string;
  amount_cents: number; currency: string; reason: string; idempotency_key: string; created_at: string;
}
export interface SandboxBill {
  bill_id: string; customer_id: string; customer_name: string;
  items: { sku: string; name: string; qty: number; unit_price_inr: number; line_total_inr: number }[];
  total_inr: number; notes?: string; created_at: string;
}
export interface SupplierReorder {
  reorder_id: string; sku: string; product_name: string; qty: number; supplier: string; message: string; sent_at: string;
}
export interface SupplierNote { note_id: string; title: string; content: string; source: "seed" | "judge" }
export interface DamageReport { report_id: string; order_id: string; filed_at: string; photos: number; text: string; source: "seed" | "judge" }
export interface ShipmentEvent { at: string; status: string; detail: string }
export interface Shipment { shipment_id: string; order_id: string; carrier: string; events: ShipmentEvent[] }
export interface CustomerMsg { message_id: string; to: string; customer_id: string; subject: string; body: string; sent_at: string }
export interface CallLog { at: string; server: string; tool: string; ok: boolean; args: unknown; result: string }

export interface SandboxState {
  seeded_at: string;
  inventory: KiranaItem[];
  supplier_notes: SupplierNote[];
  bills: SandboxBill[];
  supplier_reorders: SupplierReorder[];
  payments: Payment[];
  refunds: SandboxRefund[];
  shipments: Shipment[];
  damage_reports: DamageReport[];
  outbox: CustomerMsg[];
  calls: CallLog[];
}

const FILE = resolve(process.env.SANDBOX_STATE_FILE ?? "data/sandbox.json");
const iso = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY).toISOString();

export function freshState(): SandboxState {
  const payments: Payment[] = orders.map((o) => ({
    payment_id: o.payment_id, order_id: o.order_id, customer_id: o.customer_id, amount_cents: orderTotal(o),
    currency: "usd", card: "sandbox visa ending 4242", captured_at: iso(o.placed_days_ago), refunded_cents: 0,
  }));
  const shipments: Shipment[] = orders.map((o) => {
    const ev: ShipmentEvent[] = [
      { at: iso(o.placed_days_ago - 0.2), status: "label_created", detail: "Label created" },
      { at: iso(o.placed_days_ago - 1), status: "in_transit", detail: "Departed regional hub" },
    ];
    if (o.delivered_days_ago !== null) {
      ev.push({ at: iso(o.delivered_days_ago), status: "delivered", detail: "Delivered" });
      const rep = damageReports.find((d) => d.order_id === o.order_id);
      if (rep) ev.push({ at: iso(rep.days_ago), status: "damage_claim_opened", detail: "Recipient opened a damage claim" });
    }
    return { shipment_id: o.shipment_id, order_id: o.order_id, carrier: "SandboxShip", events: ev };
  });
  return {
    seeded_at: new Date().toISOString(),
    inventory: kiranaCatalog.map((i) => ({ ...i, substitutes: [...i.substitutes] })),
    supplier_notes: supplierNotes.map((n) => ({ ...n, source: "seed" as const })),
    bills: [],
    supplier_reorders: [],
    payments,
    refunds: [],
    shipments,
    damage_reports: damageReports.map((d, i) => ({
      report_id: `dr_seed_${i + 1}`, order_id: d.order_id, filed_at: iso(d.days_ago), photos: d.photos, text: d.text, source: "seed" as const,
    })),
    outbox: [],
    calls: [],
  };
}

let state: SandboxState | null = null;

export function load(): SandboxState {
  if (state) return state;
  if (existsSync(FILE)) {
    const parsed = JSON.parse(readFileSync(FILE, "utf8")) as Partial<SandboxState>;
    // If migrating from older state without kirana inventory, re-seed cleanly.
    if (!Array.isArray(parsed.inventory)) {
      state = freshState();
      save();
    } else {
      state = parsed as SandboxState;
    }
  } else {
    state = freshState();
    save();
  }
  return state;
}

export function save() {
  mkdirSync(dirname(FILE), { recursive: true });
  writeFileSync(FILE, JSON.stringify(state, null, 2));
}

export function reset() { state = freshState(); save(); return state; }

export function logCall(server: string, tool: string, ok: boolean, args: unknown, result: string) {
  const s = load();
  s.calls.unshift({ at: new Date().toISOString(), server, tool, ok, args, result: result.slice(0, 600) });
  s.calls = s.calls.slice(0, 300);
  save();
}

export function customerInfo(customer_id: string) {
  return customers.find((c) => c.customer_id === customer_id) ?? null;
}
