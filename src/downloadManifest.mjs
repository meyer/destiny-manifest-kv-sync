import { format } from "node:util";

import { setFailed } from "@actions/core";
import {
  getDestinyManifest,
  getDestinyManifestComponent,
} from "bungie-api-ts/destiny2";

import { bungieHttpClient } from "./bungieHttpClient.mjs";
import { kvBulkPut, kvGetValue, kvPutValue } from "./cloudflareKv.mjs";
import { invariant } from "./utils.mjs";

/**
 * The manifest version last synced to this namespace. Stored in KV rather than
 * an Actions cache so it cannot be evicted, and so any consumer can ask which
 * version a namespace is on.
 */
const MANIFEST_VERSION_KEY = "_meta/manifestVersion";

const DRY_RUN = !!process.env.DRY_RUN;
const FORCE_SYNC = !!process.env.FORCE_SYNC;

const skippedTables = new Set([
  "DestinyArtDyeReferenceDefinition",
  "DestinyArtDyeChannelDefinition",
  // just use DestinyInventoryItemDefinition
  "DestinyInventoryItemLiteDefinition",
]);

const run = async () => {
  if (DRY_RUN) {
    console.info("Running in dry run mode — will not upload to KV");
  }

  console.info("Fetching manifest…");
  const manifest = await getDestinyManifest(bungieHttpClient).then(
    (value) => value.Response,
  );
  const manifestVersion = manifest.version;

  console.info("Current manifest version: " + manifestVersion);

  // Every key/value pair is a billed write, so re-uploading an unchanged
  // manifest costs money and achieves nothing. Bail out before downloading
  // any tables.
  const syncedVersion = await kvGetValue(MANIFEST_VERSION_KEY);
  console.info(
    "Last synced manifest version: " + (syncedVersion ?? "(none recorded)"),
  );

  if (syncedVersion === manifestVersion) {
    if (FORCE_SYNC) {
      console.info("Manifest is unchanged, but FORCE_SYNC is set — syncing");
    } else if (DRY_RUN) {
      console.info(
        "Manifest is unchanged — a real run would stop here. Continuing so " +
          "the dry run still exercises the download path.",
      );
    } else {
      console.info("Manifest is unchanged — nothing to do");
      return;
    }
  }

  const enPaths = manifest.jsonWorldComponentContentPaths.en;
  invariant(enPaths, "No en paths in jsonWorldComponentContentPaths");

  /** @type {Array<keyof import("bungie-api-ts/destiny2").AllDestinyManifestComponents>} */
  const tableNames = /** @type {any} */ (
    Object.keys(enPaths)
      .filter((tableName) => {
        if (skippedTables.has(tableName)) {
          console.debug("Skipping table " + tableName);
          return false;
        }
        return true;
      })
      .toSorted()
  );

  /** @type {Array<{ key: string, value: string }>} */
  const kvItems = [];

  const tableInfo = await Promise.all(
    tableNames.map(async (tableName) => {
      const tableData = await getDestinyManifestComponent(bungieHttpClient, {
        tableName,
        destinyManifest: manifest,
        language: "en",
      });

      const resultEntries = Object.entries(tableData);

      for (const [entryHash, entry] of resultEntries) {
        kvItems.push({
          key: `${tableName}/${entryHash}`,
          value: JSON.stringify(entry),
        });
      }

      return format(
        "Table %s contains %s entr%s",
        tableName,
        resultEntries.length,
        resultEntries.length === 1 ? "y" : "ies",
      );
    }),
  );

  for (const l of tableInfo) {
    console.log(l);
  }

  console.info("Total KV items: %d", kvItems.length);

  if (DRY_RUN) {
    console.info("Dry run complete — skipping KV upload");
    return;
  }

  await kvBulkPut(kvItems);

  // Written last, and only on success, so a partial upload is retried on the
  // next run rather than recorded as complete.
  await kvPutValue(MANIFEST_VERSION_KEY, manifestVersion);
  console.info("Recorded manifest version " + manifestVersion);
};

try {
  await run();
} catch (error) {
  setFailed(/** @type {any} */ (error));
}
