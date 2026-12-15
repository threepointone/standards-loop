// Create (or update) the fix agent, and for FIX_MODE=cloud the hosted
// environment. Run once; the ids it prints go into Worker secrets.
//
//   npm run provision -- --mode self_hosted            # agent only
//   npm run provision -- --mode cloud                  # agent + cloud environment
//   npm run provision -- --agent-id agent_01... [--model claude-opus-5-5]   # update in place
//   npm run provision -- --mode cloud --put-secrets    # also run `wrangler secret put` for the ids
//
// Credentials: `ant auth login` (recommended) or ANTHROPIC_API_KEY in your shell.
// Nothing secret is printed.

import { spawnSync } from "node:child_process";
import Anthropic from "@anthropic-ai/sdk";
import { cloudEnvironmentParams, DEFAULT_FIX_MODEL, fixAgentParams } from "../src/fix/agent-config";

function flag(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`);
  return at >= 0 ? process.argv[at + 1] : undefined;
}

const mode = flag("mode") ?? "self_hosted";
if (mode !== "self_hosted" && mode !== "cloud") throw new Error("--mode must be self_hosted or cloud");
const model = flag("model") ?? DEFAULT_FIX_MODEL;
const putSecrets = process.argv.includes("--put-secrets");

const client = new Anthropic();
const params = fixAgentParams(model);

let agentId = flag("agent-id");
if (agentId) {
  const current = await client.beta.agents.retrieve(agentId);
  const updated = await client.beta.agents.update(agentId, { version: current.version, model: params.model, system: params.system, tools: params.tools, description: params.description });
  console.log(`Updated agent ${updated.id} to version ${updated.version} (model ${model}).`);
} else {
  const agent = await client.beta.agents.create(params);
  agentId = agent.id;
  console.log(`Created agent ${agent.id} (version ${agent.version}, model ${model}).`);
}

let environmentId = flag("environment-id");
if (mode === "cloud" && !environmentId) {
  const environment = await client.beta.environments.create(cloudEnvironmentParams());
  environmentId = environment.id;
  console.log(`Created cloud environment ${environment.id}.`);
}

function put(name: string, value: string) {
  const result = spawnSync("npx", ["wrangler", "secret", "put", name], { input: value, stdio: ["pipe", "inherit", "inherit"] });
  if (result.status !== 0) throw new Error(`wrangler secret put ${name} failed`);
}

if (putSecrets) {
  put("FIX_AGENT_ID", agentId);
  if (environmentId) put("FIX_ENVIRONMENT_ID", environmentId);
} else {
  console.log(`\nThese ids are not sensitive. Set them on the Worker:\n`);
  console.log(`  echo ${agentId} | npx wrangler secret put FIX_AGENT_ID`);
  if (environmentId) console.log(`  echo ${environmentId} | npx wrangler secret put FIX_ENVIRONMENT_ID`);
}
if (mode === "self_hosted" && !environmentId) {
  console.log(`\nSelf-hosted: create the environment in the Claude Console (it also issues the environment key), then:\n  npx wrangler secret put FIX_ENVIRONMENT_ID`);
}
