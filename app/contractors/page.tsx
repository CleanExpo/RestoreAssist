import type { Metadata } from "next";

import ContractorDirectory from "./ContractorDirectory";

// RA-8542: the directory is a client component, so its metadata lives here.
// Without a canonical of its own the page inherited the home page's.
//
// noindex, follow: the list is fetched by the browser after load, so a crawler
// is served a heading and an empty search form, and no page on the marketing
// site links here. Thin pages are not worth indexing. "follow" stays so the
// crawler can still reach the opted-in profiles at /contractors/<slug>, which
// the sitemap lists. Index it again when the listing is rendered on the server.
export const metadata: Metadata = {
  title: "Find restoration contractors",
  description:
    "Search the RestoreAssist directory of restoration contractors by location and specialisation.",
  alternates: { canonical: "/contractors" },
  robots: { index: false, follow: true },
};

export default function ContractorsPage() {
  return <ContractorDirectory />;
}
