// Server component — loads all resources from content/resources/*.json
import ResourcesClientPage from "./ResourcesClientPage";
import { BreadcrumbSchema } from "@/components/seo/JsonLd";

export default async function ResourcesPage() {
  return (
    <>
      <BreadcrumbSchema
        items={[
          { name: "Home", path: "" },
          { name: "Resources", path: "/resources" },
        ]}
      />
      <ResourcesClientPage />
    </>
  );
}
