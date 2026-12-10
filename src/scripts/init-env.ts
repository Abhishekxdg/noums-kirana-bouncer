// Generates .env with random sandbox tokens if not present.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";

if (existsSync(".env")) {
  console.log("[init-env] .env already exists; leaving untouched.");
  process.exit(0);
}

const tok = () => `sbx_${randomBytes(24).toString("hex")}`;
const template = readFileSync(".env.example", "utf8")
  .replace("SANDBOX_MCP_TOKEN=", `SANDBOX_MCP_TOKEN=${tok()}`)
  .replace("SANDBOX_ADMIN_TOKEN=", `SANDBOX_ADMIN_TOKEN=${tok()}`);

writeFileSync(".env", template);
console.log("[init-env] Created .env. Fill in FORKBASE_URL, FORKBASE_SERVICE_KEY, and GROQ_API_KEY.");
