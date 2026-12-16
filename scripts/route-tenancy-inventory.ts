// CLI entry for the route tenant-isolation inventory.
//
//   npx tsx scripts/route-tenancy-inventory.ts            check: exit 1 on drift or a gap
//   npx tsx scripts/route-tenancy-inventory.ts --write    regenerate docs/security/route-tenancy-inventory.json
//   npx tsx scripts/route-tenancy-inventory.ts --pin <route> <verdict> <note>
//        record a person's review of one route, pinned to the bytes just read
//
// The logic lives in ./lib/route-tenancy-inventory; import that, never this file.
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  FAILING_CLASSES,
  buildInventory,
  readReviews,
  routeSha256,
  serialiseInventory,
  type ReviewVerdict,
} from "./lib/route-tenancy-inventory";

const root = process.cwd();
const inventoryFile = path.join(root, "docs", "security", "route-tenancy-inventory.json");
const reviewsFile = path.join(root, "docs", "security", "route-tenancy-reviews.json");
const schemaSource = readFileSync(path.join(root, "prisma", "schema.prisma"), "utf8");
const args = process.argv.slice(2);

if (args[0] === "--pin") {
  const [, route, verdict, ...note] = args;
  if (!route || !verdict || note.length === 0) {
    console.error("usage: --pin <route> <verdict> <note>");
    process.exit(2);
  }
  const reviews = readReviews(root);
  reviews.reviews[route] = {
    sha256: routeSha256(readFileSync(path.join(root, route), "utf8")),
    verdict: verdict as ReviewVerdict,
    note: note.join(" "),
  };
  writeFileSync(reviewsFile, `${JSON.stringify(reviews, null, 2)}\n`);
  process.exit(0);
}

const reviewFile = readReviews(root);
const inventory = buildInventory({
  root,
  schemaSource,
  reviews: reviewFile.reviews,
  findings: reviewFile.findings,
});
const text = serialiseInventory(inventory);
if (args[0] === "--write") {
  writeFileSync(inventoryFile, text);
  console.log(`wrote ${inventory.routes.length} routes`, inventory.summary);
  process.exit(0);
}
const gaps = inventory.routes.filter((r) => FAILING_CLASSES.includes(r.class));
let committed = "";
try {
  committed = readFileSync(inventoryFile, "utf8");
} catch {
  /* missing file is drift */
}
if (gaps.length || committed !== text) {
  for (const g of gaps) console.error(`${g.class}: ${g.route}`);
  if (committed !== text) console.error("inventory file is out of date: run with --write");
  process.exit(1);
}
console.log(`ok: ${inventory.routes.length} routes`, inventory.summary);
