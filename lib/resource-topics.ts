/**
 * How the published guides are grouped and named wherever the site links to
 * them: the /resources page and the "Related guides" list on each guide.
 *
 * Every guide in data/content/resources must appear here exactly once, or it
 * has no link pointing to it and only the sitemap knows it exists.
 * lib/__tests__/resource-topics.test.ts fails when one is missing.
 *
 * Labels name no standards body or designation (founder order RA-8844).
 */
export interface ResourceLink {
  slug: string;
  label: string;
}

export interface ResourceTopic {
  name: string;
  guides: readonly ResourceLink[];
}

export const RESOURCE_TOPICS: readonly ResourceTopic[] = [
  {
    name: "Assessing water damage",
    guides: [
      { slug: "iicrc-damage-classes", label: "Water damage classes and categories" },
      { slug: "iicrc-s500-overview", label: "The water damage standard: an overview" },
      { slug: "contamination-sewage-cleanup", label: "Sewage clean-up" },
      { slug: "storm-damage-assessment", label: "Storm damage assessment" },
      { slug: "asbestos-in-water-damage", label: "Asbestos in water damage jobs" },
      { slug: "occupant-safety-water-damage", label: "Occupant safety during restoration" },
    ],
  },
  {
    name: "Moisture and drying",
    guides: [
      { slug: "moisture-mapping-guide", label: "Moisture mapping" },
      { slug: "building-materials-moisture-limits", label: "Moisture limits by building material" },
      { slug: "structural-drying-science", label: "How structural drying works" },
      { slug: "psychrometric-calculations", label: "Psychrometric calculations" },
      { slug: "drying-goal-achievement", label: "Confirming a drying goal" },
      { slug: "thermal-imaging-inspections", label: "Thermal imaging inspections" },
    ],
  },
  {
    name: "Drying equipment",
    guides: [
      { slug: "equipment-placement-ratios", label: "Equipment placement ratios" },
      { slug: "air-mover-placement-guide", label: "Air mover placement" },
      { slug: "dehumidifier-selection-guide", label: "Choosing a dehumidifier" },
      { slug: "iicrc-equipment-calculator", label: "Drying equipment calculator" },
    ],
  },
  {
    name: "Mould, fire and contents",
    guides: [
      { slug: "mould-testing-sampling", label: "Mould surface sampling and testing" },
      { slug: "mould-remediation-s520", label: "Mould remediation stages" },
      { slug: "antimicrobial-treatment-guide", label: "Antimicrobial treatment" },
      { slug: "fire-smoke-restoration-s770", label: "Fire and smoke restoration" },
      { slug: "contents-restoration-pack-out", label: "Contents restoration and pack-out" },
    ],
  },
  {
    name: "Reports and insurance",
    guides: [
      { slug: "australian-insurance-claims", label: "Water damage insurance claims" },
      { slug: "insurance-scope-writing-tips", label: "Writing a restoration scope" },
      { slug: "documentation-insurance-photos", label: "Photo documentation for claims" },
      { slug: "quality-control-restoration", label: "Quality control and daily logs" },
    ],
  },
  {
    name: "Using RestoreAssist",
    guides: [
      { slug: "restoreassist-getting-started", label: "Your first inspection" },
      { slug: "scope-narrative-generator", label: "Scope narrative generator" },
      { slug: "ascora-job-import", label: "Importing Ascora jobs" },
    ],
  },
];

/** The other guides on the same topic, for the foot of a guide. */
export function getRelatedGuides(slug: string): readonly ResourceLink[] {
  const topic = RESOURCE_TOPICS.find((t) =>
    t.guides.some((guide) => guide.slug === slug),
  );
  return topic ? topic.guides.filter((guide) => guide.slug !== slug) : [];
}
