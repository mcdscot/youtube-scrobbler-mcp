#!/usr/bin/env node
/**
 * CI / Cloudflare Workers Builds deploy wrapper.
 *
 * Keeps personal identifiers (D1 database ID, custom domain, listener username)
 * out of the public git repository by injecting them from build environment
 * variables into a temporary Wrangler config at deploy time.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const ROOT = path.resolve(import.meta.dirname, "..");
const SOURCE_CONFIG = path.join(ROOT, "wrangler.jsonc");
const TEMP_CONFIG = path.join(ROOT, ".wrangler.deploy.json");

function stripJsonComments(input) {
  let out = "";
  let inString = false;
  let escape = false;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    const next = input[i + 1];

    if (inString) {
      out += ch;
      if (escape) {
        escape = false;
      } else if (ch === "\\") {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === "/" && next === "/") {
      while (i < input.length && input[i] !== "\n") {
        i += 1;
      }
      if (i < input.length) out += "\n";
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < input.length && !(input[i] === "*" && input[i + 1] === "/")) {
        i += 1;
      }
      i += 1;
      continue;
    }

    out += ch;
  }

  return out;
}

const raw = fs.readFileSync(SOURCE_CONFIG, "utf8");
const config = JSON.parse(stripJsonComments(raw));

const d1DatabaseId = process.env.D1_DATABASE_ID?.trim();
const customDomain = process.env.CUSTOM_DOMAIN?.trim();
const listenerUsername = process.env.LISTENER_USERNAME?.trim();
const workersDevEnv = process.env.WORKERS_DEV?.trim().toLowerCase();

if (Array.isArray(config.d1_databases) && config.d1_databases.length > 0) {
  if (d1DatabaseId) {
    config.d1_databases[0].database_id = d1DatabaseId;
  }
  const resolvedId = config.d1_databases[0].database_id;
  if (!resolvedId || resolvedId.includes("REPLACE_WITH")) {
    console.error(
      "Error: D1_DATABASE_ID environment variable is required when wrangler.jsonc uses a placeholder database_id.",
    );
    process.exit(1);
  }
}

if (listenerUsername) {
  config.vars = { ...(config.vars ?? {}), LISTENER_USERNAME: listenerUsername };
}

if (customDomain) {
  config.routes = [{ pattern: customDomain, custom_domain: true }];
  // Lock down default workers.dev and preview URLs when a custom domain is configured
  config.workers_dev = workersDevEnv === "true";
  config.preview_urls = false;
}

// Keep $schema clean if present and write ephemeral deploy config
fs.writeFileSync(TEMP_CONFIG, `${JSON.stringify(config, null, 2)}\n`, "utf8");

try {
  const extraArgs = process.argv.slice(2);
  const wranglerBin = path.join(ROOT, "node_modules", ".bin", "wrangler");
  execFileSync(wranglerBin, ["deploy", "-c", TEMP_CONFIG, ...extraArgs], {
    cwd: ROOT,
    stdio: "inherit",
  });
} finally {
  fs.rmSync(TEMP_CONFIG, { force: true });
}
