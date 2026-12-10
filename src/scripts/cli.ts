// CLI entry point for running a single support turn directly from the terminal.
// Usage: npm run ask -- cus_ava "My order ORD-1001 arrived damaged. Please check and resolve it."

import "dotenv/config";
import { runSupportAgent } from "../agent/runner.ts";

const [customerId, ...rest] = process.argv.slice(2);
const message = rest.join(" ");
if (!customerId || !message) {
  console.error('Usage: npm run ask -- <customer_id> "<message>"');
  process.exit(1);
}

runSupportAgent({ customerId, message })
  .then((res) => {
    console.log(`\nRun:     ${res.runId}`);
    const reasons = Array.isArray(res.outcome.reasons) ? res.outcome.reasons : res.outcome.reasons ? [String(res.outcome.reasons)] : [];
    console.log(`Outcome: ${res.outcome.status}${reasons.length ? ` (${reasons.join("; ")})` : ""}`);
    console.log(`Tools:   ${res.trace.map((t) => `${t.tool}(${t.ok ? "ok" : "err"})`).join(", ") || "none"}`);
    if (res.guardrailHits.length) console.log(`Hits:    ${JSON.stringify(res.guardrailHits)}`);
    console.log(`\nReply:\n${res.reply}\n`);
  })
  .catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
