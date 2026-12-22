/** One pinned HTTP GET over node:http(s). Built-in fetch cannot pin the connection to a checked address without the undici package, so this uses `lookup`. */
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { pipeline } from "node:stream";
import type { Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import type { PinnedAddress } from "./guard.js";

export interface TransportRequest {
  url: URL;
  /** The address the guard checked; the socket connects here whatever DNS says now. */
  pin: PinnedAddress;
  headers: Record<string, string>;
  signal: AbortSignal;
}

export interface TransportResponse {
  status: number;
  /** Lower-case names. */
  headers: Record<string, string>;
  /** Decoded body. The caller stops reading to stop the download and aborts the signal to close the socket. */
  body: AsyncIterable<Uint8Array>;
}

export type Transport = (req: TransportRequest) => Promise<TransportResponse>;

export const nodeTransport: Transport = ({ url, pin, headers, signal }) =>
  new Promise((resolve, reject) => {
    const https = url.protocol === "https:";
    const req = (https ? httpsRequest : httpRequest)(
      {
        hostname: url.hostname.replace(/^\[|\]$/g, ""),
        port: url.port || (https ? 443 : 80),
        path: url.pathname + url.search,
        method: "GET",
        headers,
        agent: false,
        signal,
        // reason: DNS is not asked again, so a rebinding answer cannot replace the checked address
        lookup: (_host, opts, cb) => {
          if ((opts as { all?: boolean }).all) (cb as unknown as (e: null, a: { address: string; family: number }[]) => void)(null, [{ address: pin.address, family: pin.family }]);
          else cb(null, pin.address, pin.family);
        },
      },
      (res) => {
        const flat: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) flat[k] = Array.isArray(v) ? v.join(", ") : v;
        const enc = (flat["content-encoding"] ?? "").toLowerCase().trim();
        const decoder = enc === "gzip" || enc === "x-gzip" ? createGunzip() : enc === "deflate" ? createInflate() : enc === "br" ? createBrotliDecompress() : undefined;
        const body: Readable = decoder ? pipeline(res, decoder, () => {}) : res;
        resolve({ status: res.statusCode ?? 0, headers: flat, body });
      },
    );
    req.on("error", reject);
    req.end();
  });
