import { randomBytes, timingSafeEqual } from "node:crypto";
import http from "node:http";
import { Readable } from "node:stream";

/**
 * The key proxy for protected mode. It holds the real OpenCode key in this
 * (runner-user) process. The model process runs as another unix user and gets
 * only the proxy URL and a one-run token. It cannot read this process's
 * memory or environment.
 *
 * It listens on 127.0.0.1 only, answers only `Bearer <token>`, forwards only
 * the allowed POST paths, and stops when the review step ends.
 */

export const DEFAULT_UPSTREAM = "https://opencode.ai/inference/go/openai/v1";

/** Request path (under /v1) -> upstream path. */
export const ALLOWED_PATHS = new Map([
  ["/v1/chat/completions", "/chat/completions"],
  ["/v1/responses", "/responses"],
]);

const DROP_REQUEST = new Set([
  "host",
  "authorization",
  "content-length",
  "connection",
  "accept-encoding",
  "transfer-encoding",
  "x-api-key",
  "cookie",
]);
const DROP_RESPONSE = new Set([
  "content-encoding",
  "content-length",
  "transfer-encoding",
  "connection",
  "set-cookie",
]);

/**
 * @param {unknown} header
 * @param {string} token
 * @returns {boolean}
 */
export function tokenMatches(header, token) {
  const expected = Buffer.from(`Bearer ${token}`);
  const actual = Buffer.from(String(header ?? ""));
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

/**
 * @param {{key: string, token: string, upstream?: string, fetchImpl?: typeof fetch}} options
 * @returns {http.Server} a server that is not listening yet
 */
export function createKeyProxy(options) {
  const { key, token } = options;
  if (!key || !token) throw new Error("key and token are required");
  const upstream = (options.upstream ?? DEFAULT_UPSTREAM).replace(/\/$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;

  return http.createServer(async (request, response) => {
    /**
     * @param {number} status
     * @param {string} message
     */
    const fail = (status, message) => {
      response.statusCode = status;
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ error: message }));
    };
    try {
      if (!tokenMatches(request.headers.authorization, token))
        return fail(401, "bad token");
      const requestPath = (request.url ?? "/").split("?")[0];
      const target = ALLOWED_PATHS.get(requestPath);
      if (request.method !== "POST" || target === undefined)
        return fail(403, "path not allowed");

      /** @type {Record<string, string>} */
      const headers = {};
      for (const [name, value] of Object.entries(request.headers)) {
        if (!DROP_REQUEST.has(name) && typeof value === "string")
          headers[name] = value;
      }
      headers.authorization = `Bearer ${key}`;
      const upstreamResponse = await fetchImpl(`${upstream}${target}`, {
        method: "POST",
        headers,
        body: /** @type {any} */ (Readable.toWeb(request)),
        // @ts-ignore -- Node's fetch needs duplex for a streamed body.
        duplex: "half",
        redirect: "error",
      });
      response.statusCode = upstreamResponse.status;
      for (const [name, value] of upstreamResponse.headers) {
        if (!DROP_RESPONSE.has(name)) response.setHeader(name, value);
      }
      if (!upstreamResponse.body) return response.end();
      Readable.fromWeb(/** @type {any} */ (upstreamResponse.body))
        .on("error", () => response.destroy())
        .pipe(response);
    } catch {
      // Never echo the error: it can hold the upstream URL or a header.
      if (!response.headersSent) fail(502, "upstream failed");
      else response.destroy();
    }
  });
}

/**
 * Start the proxy on a random loopback port.
 * @param {{key: string, upstream?: string, fetchImpl?: typeof fetch}} options
 * @returns {Promise<{baseUrl: string, token: string, close: () => Promise<void>}>}
 */
export async function startKeyProxy(options) {
  const token = randomBytes(24).toString("hex");
  const server = createKeyProxy({ ...options, token });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(undefined));
  });
  const address = /** @type {import("node:net").AddressInfo} */ (
    server.address()
  );
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    token,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
