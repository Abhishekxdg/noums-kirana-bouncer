// Thin helpers over the official Forkbase TypeScript SDK (@chronosdb/forkbase).
// Routes the 1.0.0 SDK has no method for go through `fb.request` (the SDK's own escape hatch), to the
// documented HTTP API of the hosted instance. Nothing here imitates Forkbase: every call hits FORKBASE_URL.

import "dotenv/config";
import { createClient, ForkbaseError, type ForkbaseClient } from "@chronosdb/forkbase";

export function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === "") throw new Error(`${name} is not set. Copy .env.example to .env and fill it in.`);
  return v;
}

export const FORKBASE_URL = () => env("FORKBASE_URL").replace(/\/+$/, "");
export const AGENT_NAME = () => env("FORKBASE_AGENT", "support_agent");
export const POLICY_NAME = () => env("FORKBASE_POLICY", "support_agent");
export const MODEL = () => env("FORKBASE_MODEL", "groq/openai/gpt-oss-120b");

let service: ForkbaseClient | null = null;
/** The service-key client. Server-side only: used by setup, the run broker and the operator console. Never given to the model loop. */
export function serviceClient(): ForkbaseClient {
  return (service ??= createClient(FORKBASE_URL(), env("FORKBASE_SERVICE_KEY")));
}

/** A client that holds only one run's fbr_ token. This is all the agent loop ever gets. */
export function runClient(runToken: string): ForkbaseClient {
  return createClient(FORKBASE_URL(), runToken);
}

/** Like fb.request but never throws: returns status + body (for routes where 202/409 are normal answers). */
export async function raw(key: string, method: string, path: string, body?: unknown): Promise<{ status: number; data: any }> {
  const headers: Record<string, string> = { authorization: `Bearer ${key}`, connection: "close" };
  if (!key.startsWith("fb")) headers.apikey = key;
  if (body !== undefined) headers["content-type"] = "application/json";
  const payload = body === undefined ? undefined : JSON.stringify(body);
  let res: Response;
  try {
    res = await fetch(FORKBASE_URL() + path, { method, headers, body: payload });
  } catch {
    res = await fetch(FORKBASE_URL() + path, { method, headers, body: payload });
  }
  const text = await res.text();
  let data: any = text;
  try { data = text ? JSON.parse(text) : null; } catch { /* keep text */ }
  return { status: res.status, data };
}

export function describeError(e: unknown): string {
  if (e instanceof ForkbaseError) return `${e.status} ${e.code}: ${e.message}`;
  return e instanceof Error ? e.message : String(e);
}

export { ForkbaseError };
