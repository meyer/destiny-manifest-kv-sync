import ky, { HTTPError } from "ky";
import pMap from "p-map";

import { getThingOrThrow, sliceThingIntoChunks } from "./utils.mjs";

/**
 * Key/value pairs per bulk request. Cloudflare's documented cap is 10,000, but
 * definitions are large enough that big requests time out the API's own gateway
 * with a 524. Reliability matters more than throughput for a job that, once the
 * manifest is seeded, should almost never run.
 */
const BULK_PUT_CHUNK_SIZE = 1000;

/** How many bulk requests may be in flight at once. */
const CONCURRENCY = 3;

const api = ky.create({
  prefix: `https://api.cloudflare.com/client/v4/accounts/${getThingOrThrow(
    process.env.CLOUDFLARE_ACCOUNT_ID,
    "process.env.CLOUDFLARE_ACCOUNT_ID is not set",
  )}/storage/kv/namespaces/${getThingOrThrow(
    process.env.CLOUDFLARE_NAMESPACE_ID,
    "process.env.CLOUDFLARE_NAMESPACE_ID is not set",
  )}`,
  headers: {
    Authorization: `Bearer ${getThingOrThrow(
      process.env.CLOUDFLARE_API_TOKEN,
      "process.env.CLOUDFLARE_API_TOKEN is not set",
    )}`,
  },
  // ky defaults to 10s. Bulk writes of this size regularly take longer, and we
  // want Cloudflare's own ~100s gateway timeout to surface as a 524 we can
  // retry rather than an abort on our side.
  timeout: 120_000,
  retry: {
    limit: 4,
    // ky's defaults cover 408/413/429/500/502/503/504. Cloudflare's 52x family
    // is its own, and 524 (gateway timeout) is exactly what we hit.
    statusCodes: [408, 413, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524],
    delay: (attemptCount) => 2 ** attemptCount * 1000,
    backoffLimit: 30_000,
    // `jitter: true` is *full* jitter — `Math.random() * delay` — which can
    // wipe the backoff out entirely. Equal jitter keeps a floor of half the
    // intended delay while still de-synchronising parallel retries.
    jitter: (delay) => delay / 2 + Math.random() * (delay / 2),
  },
});

/** @type {(items: Array<{ key: string, value: string }>) => Promise<void>} */
const bulkPutRequest = async (items) => {
  /** @type {any} */
  const result = await api.put("bulk", { json: items }).json();

  if (result?.success !== true) {
    throw new Error(
      "response.success was not `true`: " + JSON.stringify(result),
    );
  }
};

/**
 * Write key/value pairs to KV, chunked to stay inside Cloudflare's bulk limits.
 * Every pair counts as one billed write, so callers should avoid writing values
 * that have not changed.
 * @type {(items: Array<{ key: string, value: string }>) => Promise<void>}
 */
export const kvBulkPut = async (items) => {
  const chunks = sliceThingIntoChunks(items, BULK_PUT_CHUNK_SIZE);
  console.info(
    "Uploading %d items in %d chunks of up to %d, %d at a time",
    items.length,
    chunks.length,
    BULK_PUT_CHUNK_SIZE,
    CONCURRENCY,
  );

  let completed = 0;

  await pMap(
    chunks,
    async (chunk) => {
      await bulkPutRequest(chunk);
      completed++;
      console.log("Chunk %d of %d done", completed, chunks.length);
    },
    { concurrency: CONCURRENCY },
  );
};

/**
 * Read a single value from KV. Resolves to `null` when the key does not exist.
 * @type {(key: string) => Promise<string | null>}
 */
export const kvGetValue = async (key) => {
  try {
    return await api.get(`values/${encodeURIComponent(key)}`).text();
  } catch (error) {
    if (error instanceof HTTPError && error.response.status === 404) {
      return null;
    }
    throw error;
  }
};

/** @type {(key: string, value: string) => Promise<void>} */
export const kvPutValue = async (key, value) =>
  await bulkPutRequest([{ key, value }]);
