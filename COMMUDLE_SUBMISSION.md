# Commudle build — mcp-blr-knotic

## Title

NOUMS — The Bouncer: an AI kirana store where no agent action reaches your data unchecked

## Description

**The problem.** Letting an AI agent run a shop means letting it touch stock, bills, refunds and supplier orders. One poisoned supplier file or one prompt injection, and the agent can delete products or send money. Most agent demos just trust the model.

**What NOUMS is.** An 8-minute grocery (kirana) storefront with an AI shopkeeper, "Bhaiya", that customers talk to in Hinglish or English: *"Bhaiya, 2 Maggi, ek doodh, aur woh wala biscuit jo pichli baar liya tha."* The agent remembers what you bought last time, checks live stock, suggests substitutes, bills you, drafts supplier restocks and handles damaged-order refunds.

**The Bouncer.** Every agent run works on its own fork of the store's data (Forkbase). The agent calls 13 tools across 4 isolated MCP servers (inventory, billing, supplier, logistics) through Forkbase's MCP gateway. Write actions are staged, not executed. When the run finishes, a merge policy written as code decides:

- **Auto-applies:** grocery orders up to ₹1,000, supplier reorders up to 20 units, damage refunds up to $150, and read-only answers.
- **Held for the store owner:** refunds above $150, any product delete, bills or reorders above the limits, and failed business checks (a refund larger than the order, a refund for someone else's order).
- **Stopped cold:** prompt injection hidden in supplier notes or carrier damage reports, plus budget and call-limit overruns.

Outside actions (bills, refunds, supplier messages) are sent **only after the merge**. Any merged run can be undone.

**Two views, one app.**
1. **Storefront.** A flat, mobile-first quick-commerce UI with a chat assistant that renders generative UI: product cards with add-to-cart, itemised bills and tables.
2. **Bouncer console.** An approvals inbox in plain language ("Take 2 × Maggi off the shelf", "Refund $649 on ORD-1002"), the reason each run was held, one-click Approve / Reject / Undo, threats caught, live inventory, and a Test Lab to plant poisoned files and watch them get caught. An **Advanced** switch reveals the full run timeline (every LLM, tool and SQL step), token cost, row-level diffs and raw JSON, with J/K/A/X keyboard shortcuts.

**Built with.** Forkbase (forked runs, merge policies, guardrails, memory, MCP gateway, audit ledger) · MCP (TypeScript SDK, Streamable HTTP) · Groq gpt-oss-120b via the Vercel AI SDK · Node + Express · Google Cloud Run (asia-south1).

**Try it.** Open the live store and ask Bhaiya for your usuals, report a damaged order, or open the Bouncer's Test Lab and click "Malicious Supplier File" to see an injection get held.

## Links

- Live project: https://noums-store-272168195390.asia-south1.run.app
- Hosted Forkbase Studio: https://forkbase-272168195390.asia-south1.run.app/dashboard (login on the Commudle page)
- Open source code: https://github.com/Abhishekxdg/noums-kirana-bouncer

## Tags

mcp-blr-knotic, mcp, model-context-protocol, ai-agents, forkbase, agent-safety, guardrails, prompt-injection, human-in-the-loop, groq, quick-commerce, kirana, generative-ui, cloud-run, typescript
