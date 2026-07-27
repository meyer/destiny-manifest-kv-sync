import { format } from "node:util";

import { getThingOrThrow, sliceThingIntoChunks } from "./utils.mjs";

/** Cloudflare caps a single bulk write at 10,000 key/value pairs. */
const MAX_BULK_DATA_ITEMS = 10000;

/** Split each batch into five requests that are sent in parallel. */
const BULK_PUT_CHUNK_SIZE = MAX_BULK_DATA_ITEMS / 5;

/** @type {(path: string) => string} */
const kvUrl = (path) =>
  format(
    "https://api.cloudflare.com/client/v4/accounts/%s/storage/kv/namespaces/%s/%s",
    getThingOrThrow(
      process.env.CLOUDFLARE_ACCOUNT_ID,
      "process.env.CLOUDFLARE_ACCOUNT_ID is not set",
    ),
    getThingOrThrow(
      process.env.CLOUDFLARE_NAMESPACE_ID,
      "process.env.CLOUDFLARE_NAMESPACE_ID is not set",
    ),
    path,
  );

/** @type {() => Record<string, string>} */
const authHeaders = () => ({
  Authorization: `Bearer ${getThingOrThrow(
    process.env.CLOUDFLARE_API_TOKEN,
    "process.env.CLOUDFLARE_API_TOKEN is not set",
  )}`,
});

/** @type {(items: Array<{ key: string, value: string }>) => Promise<void>} */
const bulkPutRequest = async (items) => {
  const response = await fetch(kvUrl("bulk"), {
    method: "PUT",
    headers: { ...authHeaders(), "Content-Type": "application/json" },
    body: JSON.stringify(items),
  });

  const responseText = await response.text();

  let responseJson;
  try {
    responseJson = JSON.parse(responseText);
  } catch {
    throw new Error("Received a non-JSON response: " + responseText);
  }

  if (
    responseJson &&
    typeof responseJson === "object" &&
    responseJson.success !== true
  ) {
    throw new Error("response.success was not `true`: " + responseText);
  }

  if (response.status !== 200) {
    throw new Error(response.status + " " + response.statusText);
  }
};

/**
 * Write key/value pairs to KV, chunked to stay inside Cloudflare's bulk limits.
 * Every pair counts as one billed write, so callers should avoid writing values
 * that have not changed.
 * @type {(items: Array<{ key: string, value: string }>) => Promise<void>}
 */
export const kvBulkPut = async (items) => {
  const batches = sliceThingIntoChunks(items, MAX_BULK_DATA_ITEMS);

  let batchIndex = 0;
  for (const batch of batches) {
    const startNum = batchIndex * MAX_BULK_DATA_ITEMS;
    const timeLabel = format(
      "%d of %d: items %d-%d",
      batchIndex + 1,
      batches.length,
      startNum + 1,
      startNum + batch.length,
    );

    console.time(timeLabel);
    await Promise.all(
      sliceThingIntoChunks(batch, BULK_PUT_CHUNK_SIZE).map(
        async (chunk, index) => {
          console.log("Batch %d: %d items", index + 1, chunk.length);
          await bulkPutRequest(chunk);
        },
      ),
    );
    console.timeEnd(timeLabel);

    batchIndex++;
  }
};

/**
 * Read a single value from KV. Resolves to `null` when the key does not exist.
 * @type {(key: string) => Promise<string | null>}
 */
export const kvGetValue = async (key) => {
  const response = await fetch(kvUrl("values/" + encodeURIComponent(key)), {
    headers: authHeaders(),
  });

  if (response.status === 404) {
    return null;
  }

  if (!response.ok) {
    throw new Error(
      format(
        "Could not read KV key %s: %d %s",
        key,
        response.status,
        response.statusText,
      ),
    );
  }

  return await response.text();
};

/** @type {(key: string, value: string) => Promise<void>} */
export const kvPutValue = async (key, value) => {
  await bulkPutRequest([{ key, value }]);
};
