import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { generateKeyPairSync } from "node:crypto";
import { defineConfig } from "vitest/config";
import { fakeOutbound } from "./test/workers/outbound.ts";

// A throwaway RSA key for the Workers-runtime tests, in the PKCS#1 form GitHub issues.
const TEST_APP_KEY = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }) as string;

export default defineConfig({
  test: {
    projects: [
      {
        // Pure logic with fakes: parser, OSV, engine bookkeeping, Managed Agents client.
        test: { name: "unit", include: ["test/unit/**/*.test.ts"], environment: "node" },
      },
      {
        // Things that depend on the Workers runtime: the Durable Object's SQL store,
        // WebCrypto key import, the webhook routes.
        plugins: [
          cloudflareTest({
            wrangler: { configPath: "./wrangler.jsonc" },
            miniflare: {
              // Every outbound fetch from the Worker and its Durable Objects lands here.
              outboundService: fakeOutbound,
              bindings: {
                GITHUB_WEBHOOK_SECRET: "test-github-secret",
                GITHUB_APP_ID: "4242",
                GITHUB_APP_PRIVATE_KEY: TEST_APP_KEY,
                ANTHROPIC_API_KEY: "test-key-not-real",
                ANTHROPIC_WEBHOOK_SIGNING_KEY: "whsec_dGVzdC1zaWduaW5nLWtleS1ub3QtcmVhbC0wMTIzNDU2Nzg5",
              },
            },
          }),
        ],
        test: { name: "workers", include: ["test/workers/**/*.test.ts"], testTimeout: 90_000 },
      },
      {
        // Real Chromium + axe-core against the demo site running under `wrangler dev`.
        test: { name: "integration", include: ["test/integration/**/*.test.ts"], environment: "node", testTimeout: 120_000, hookTimeout: 120_000 },
      },
    ],
  },
});
