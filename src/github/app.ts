// GitHub App authentication with WebCrypto only (works in Workers and Node).

const encoder = new TextEncoder();

export function base64url(input: ArrayBuffer | Uint8Array | string): string {
  const bytes = typeof input === "string" ? encoder.encode(input) : input instanceof Uint8Array ? input : new Uint8Array(input);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function derLength(n: number): number[] {
  if (n < 0x80) return [n];
  const bytes: number[] = [];
  for (let v = n; v > 0; v >>= 8) bytes.unshift(v & 0xff);
  return [0x80 | bytes.length, ...bytes];
}

/** Wrap a PKCS#1 RSAPrivateKey in a PKCS#8 PrivateKeyInfo envelope. */
export function pkcs1ToPkcs8(pkcs1: Uint8Array): Uint8Array {
  const version = [0x02, 0x01, 0x00];
  // AlgorithmIdentifier { rsaEncryption 1.2.840.113549.1.1.1, NULL }
  const algorithm = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  const octet = [0x04, ...derLength(pkcs1.length)];
  const bodyLength = version.length + algorithm.length + octet.length + pkcs1.length;
  const out = new Uint8Array(1 + derLength(bodyLength).length + bodyLength);
  let at = 0;
  for (const b of [0x30, ...derLength(bodyLength), ...version, ...algorithm, ...octet]) out[at++] = b;
  out.set(pkcs1, at);
  return out;
}

/**
 * Import a GitHub App private key. GitHub hands out PKCS#1 PEMs
 * ("BEGIN RSA PRIVATE KEY"); WebCrypto only accepts PKCS#8, so PKCS#1 is
 * wrapped on the fly. PKCS#8 PEMs ("BEGIN PRIVATE KEY") work as-is.
 * Literal "\n" sequences are accepted because secrets are often pasted that way.
 */
export async function importPrivateKey(pem: string): Promise<CryptoKey> {
  const normalized = pem.replace(/\\n/g, "\n").trim();
  const isPkcs1 = /-----BEGIN RSA PRIVATE KEY-----/.test(normalized);
  if (!isPkcs1 && !/-----BEGIN PRIVATE KEY-----/.test(normalized)) {
    throw new Error("GITHUB_APP_PRIVATE_KEY is not a PEM private key");
  }
  const body = normalized.replace(/-----[A-Z ]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
  return crypto.subtle.importKey("pkcs8", isPkcs1 ? pkcs1ToPkcs8(der) : der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
}

/** Mint the short-lived RS256 JWT a GitHub App uses to authenticate as itself. */
export async function createAppJwt(appId: string, key: CryptoKey, now: number = Date.now()): Promise<string> {
  const iat = Math.floor(now / 1000) - 60; // allow for clock drift
  const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64url(JSON.stringify({ iat, exp: iat + 9 * 60, iss: String(appId) }));
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, encoder.encode(`${header}.${payload}`));
  return `${header}.${payload}.${base64url(signature)}`;
}

export interface InstallationToken {
  token: string;
  expiresAt: number;
}

export interface TokenScope {
  /** Restrict the token to these repository names (same owner as the installation). */
  repositories?: string[];
  permissions?: Record<string, "read" | "write">;
}

export const GITHUB_API = "https://api.github.com";
export const GITHUB_HEADERS = {
  accept: "application/vnd.github+json",
  "x-github-api-version": "2022-11-28",
  "user-agent": "standards-loop",
};

export class GitHubApp {
  private key: Promise<CryptoKey> | null = null;
  private cache = new Map<string, InstallationToken>();

  constructor(
    private appId: string,
    private privateKeyPem: string,
    private fetcher: typeof fetch = (input, init) => fetch(input, init),
  ) {}

  async jwt(): Promise<string> {
    this.key ??= importPrivateKey(this.privateKeyPem);
    return createAppJwt(this.appId, await this.key);
  }

  /** Mint (or reuse) an installation access token. Unscoped tokens are cached until 5 minutes before expiry. */
  async installationToken(installationId: number, scope?: TokenScope): Promise<string> {
    const cacheKey = `${installationId}:${JSON.stringify(scope ?? {})}`;
    const cached = this.cache.get(cacheKey);
    if (cached && cached.expiresAt - Date.now() > 5 * 60_000) return cached.token;
    const response = await this.fetcher(`${GITHUB_API}/app/installations/${installationId}/access_tokens`, {
      method: "POST",
      headers: { ...GITHUB_HEADERS, authorization: `Bearer ${await this.jwt()}`, "content-type": "application/json" },
      body: JSON.stringify(scope ?? {}),
    });
    if (!response.ok) throw new Error(`installation token request failed: ${response.status} ${await response.text()}`);
    const body = (await response.json()) as { token: string; expires_at: string };
    this.cache.set(cacheKey, { token: body.token, expiresAt: Date.parse(body.expires_at) });
    return body.token;
  }
}
