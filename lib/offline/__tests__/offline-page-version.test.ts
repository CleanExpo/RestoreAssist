/**
 * A phone that already has the app keeps the /offline page it was given until
 * public/sw.js changes. So a change to that page needs a new NIR_VERSION, or
 * only new installs ever see it.
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";

/** When this fails: bump NIR_VERSION in public/sw.js, then put the new pair here. */
const SHIPPED = { version: "nir-v2.4", page: "22cab8b3a6ab9c34" };

it("the offline page and the version that delivers it change together", () => {
  const hash = createHash("sha256");
  for (const name of readdirSync("app/offline").sort()) {
    if (/\.tsx?$/.test(name)) hash.update(name).update(readFileSync(`app/offline/${name}`, "utf8").replace(/\r\n/g, "\n"));
  }
  const version = /const NIR_VERSION = "([^"]+)"/.exec(readFileSync("public/sw.js", "utf8"))?.[1];
  expect({ version, page: hash.digest("hex").slice(0, 16) }).toEqual(SHIPPED);
});
