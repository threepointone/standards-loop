// A fake Anthropic API for exercising the real SDK client: every request the
// SDK makes is recorded so tests can assert on the wire shapes.

import Anthropic from "@anthropic-ai/sdk";

export interface Recorded {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Headers;
  body: any;
}

export type Handler = (request: Recorded) => unknown | Response | undefined;

export function fakeAnthropic(handler: Handler): { client: Anthropic; requests: Recorded[] } {
  const requests: Recorded[] = [];
  const fetcher = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input as RequestInfo, init);
    const url = new URL(request.url);
    const text = await request.text();
    const recorded: Recorded = { method: request.method, path: url.pathname, query: url.searchParams, headers: request.headers, body: text ? JSON.parse(text) : undefined };
    requests.push(recorded);
    const result = handler(recorded);
    if (result instanceof Response) return result;
    if (result === undefined) return Response.json({ type: "error", error: { type: "not_found_error", message: `no fake for ${request.method} ${url.pathname}` } }, { status: 404 });
    return Response.json(result);
  };
  const client = new Anthropic({ apiKey: "test-key-not-real", baseURL: "https://api.anthropic.com", fetch: fetcher as typeof fetch, maxRetries: 0 });
  return { client, requests };
}
