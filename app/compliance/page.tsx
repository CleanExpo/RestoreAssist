"use client";

import Link from "next/link";
import BillingGate from "@/components/capacitor/BillingGate";

const fieldMappings = [
  {
    requirement: "Water damage category classification (1–3)",
    section: "AS-IICRC S500:2025 §4.1",
    feature: "IICRC Classification module",
    reportSection: "Section 3 — IICRC Classification",
  },
  {
    requirement: "Water damage class classification (1–4)",
    section: "AS-IICRC S500:2025 §4.2",
    feature: "IICRC Classification module",
    reportSection: "Section 3 — IICRC Classification",
  },
  {
    requirement: "Psychrometric data — temperature, relative humidity, GPP",
    section: "AS-IICRC S500:2025 §6.3",
    feature: "Environmental readings log (multi-day)",
    reportSection: "Section 2 — Environmental Conditions",
  },
  {
    requirement: "Moisture readings with location and material type",
    section: "AS-IICRC S500:2025 §7.1",
    feature: "Moisture mapping — room, surface, reading value",
    reportSection: "Section 4 — Moisture Readings",
  },
  {
    requirement: "Drying goal verification and dry standard confirmation",
    section: "AS-IICRC S500:2025 §11.4",
    feature: "Verification checklist with pass/fail per reading",
    reportSection: "Section 8 — Verification Checklist",
  },
  {
    requirement: "Equipment deployment — type, quantity, placement dates",
    section: "AS-IICRC S500:2025 §8.3",
    feature: "Equipment log with deployment and retrieval dates",
    reportSection: "Section 5 — Equipment Log",
  },
  {
    requirement: "Contamination protocols for Category 2/3 water",
    section: "AS-IICRC S500:2025 §9.1–9.2",
    feature: "Scope items with category-specific remediation steps",
    reportSection: "Section 6 — Scope of Works",
  },
  {
    requirement: "Affected area identification with dimensions",
    section: "AS-IICRC S500:2025 §10.2",
    feature: "Affected areas with room, surface, and area measurements",
    reportSection: "Section 5 — Affected Areas",
  },
  {
    requirement: "Health and safety documentation",
    section: "AS-IICRC S500:2025 §8",
    feature: "WHS section with hazard identification",
    reportSection: "Section 7 — Scope of Works",
  },
  {
    requirement: "Photo documentation of damage and equipment",
    section: "AS-IICRC S500:2025 §9.2",
    feature: "Photo upload per area and per equipment placement",
    reportSection: "Embedded in relevant sections",
  },
  {
    requirement: "Standards citations for insurer audit trail",
    section: "AS-IICRC S500:2025 §9.2",
    feature: "Auto-generated standards reference section",
    reportSection: "Section 9 — IICRC Standards Referenced",
  },
  {
    requirement: "Signatory confirmation for completion",
    section: "AS-IICRC S500:2025 §9.2",
    feature: "Digital signature capture (technician and client)",
    reportSection: "Section 10 — Signatures",
  },
];

const reportSections = [
  {
    num: "1",
    title: "Property Information",
    standard: "AS-IICRC S500:2025 §9.2",
    desc: "Address, insurer, claim number, date of loss, inspecting technician",
  },
  {
    num: "2",
    title: "Environmental Conditions",
    standard: "AS-IICRC S500:2025 §6.3 / §12.4",
    desc: "Temperature, relative humidity, grains per pound across monitoring days",
  },
  {
    num: "3",
    title: "IICRC Classification",
    standard: "AS-IICRC S500:2025 §4.1–4.2",
    desc: "Water category (1–3) and damage class (1–4) with rationale",
  },
  {
    num: "4",
    title: "Moisture Readings",
    standard: "AS-IICRC S500:2025 §7.1",
    desc: "Room-by-room readings: surface, material, reading value, target",
  },
  {
    num: "5",
    title: "Affected Areas & Equipment",
    standard: "AS-IICRC S500:2025 §8.3 / §10.2",
    desc: "Area dimensions, affected materials, equipment type and deployment dates",
  },
  {
    num: "6",
    title: "Scope of Works",
    standard: "AS-IICRC S500:2025 §9.1–9.2 / §13",
    desc: "Line-item remediation tasks with category-specific protocols",
  },
  {
    num: "7",
    title: "Cost Estimate",
    standard: "Insurance industry standard",
    desc: "Itemised costs with GST, labour, materials, and equipment",
  },
  {
    num: "8",
    title: "Verification Checklist",
    standard: "AS-IICRC S500:2025 §11.4",
    desc: "Pass/fail drying verification for adjuster and insurer review",
  },
  {
    num: "9",
    title: "IICRC Standards Referenced",
    standard: "AS-IICRC S500:2025 §9.2",
    desc: "Auto-generated list of all AS-IICRC S500:2025 sections cited in the report",
  },
  {
    num: "10",
    title: "Signatures",
    standard: "AS-IICRC S500:2025 §9.2",
    desc: "Digital technician and client signatures with timestamp",
  },
];

export default function CompliancePage() {
  const darkMode = false;

  const bg = darkMode ? "bg-brand-canvas" : "bg-brand-cloud";
  const text = darkMode ? "text-brand-cloud" : "text-brand-navy";
  const muted = darkMode ? "text-brand-mist" : "text-brand-slate";
  const card = darkMode
    ? "bg-brand-navy/60 border-brand-slate/30"
    : "bg-white border-brand-slate/20";
  const tableHead = darkMode
    ? "bg-brand-navy text-brand-gold"
    : "bg-brand-navy text-brand-gold";
  const tableRow = darkMode
    ? "border-brand-slate/20 hover:bg-brand-navy/40"
    : "border-slate-200 hover:bg-slate-50";
  const badge =
    "inline-block rounded px-2 py-0.5 text-xs font-medium bg-brand-bronze/20 text-brand-bronze";

  return (
    <div className={`min-h-screen transition-colors duration-300 ${bg}`}>
      {/* Hero */}
      <section className="pt-48 pb-20 px-6 relative overflow-hidden">
        <div className="absolute inset-0 pointer-events-none">
          <div className="absolute top-24 right-16 w-96 h-96 bg-brand-bronze/10 rounded-full blur-3xl" />
          <div className="absolute bottom-8 left-8 w-72 h-72 bg-brand-navy/20 rounded-full blur-3xl" />
        </div>
        <div className="max-w-5xl mx-auto relative">
          <span className={`${badge} mb-4 inline-block`}>
            AS-IICRC S500:2025
          </span>
          <h1
            className={`text-5xl md:text-6xl font-bold mb-6 leading-tight ${text}`}
            style={{ fontFamily: '"Open Sauce Sans", Inter, sans-serif' }}
          >
            AS-IICRC S500:2025
            <br />
            <span className="text-brand-bronze">Compliance in RestoreAssist</span>
          </h1>
          <p className={`text-xl max-w-3xl leading-relaxed ${muted}`}>
            A field-by-field reference showing how RestoreAssist maps to the
            AS-IICRC S500:2025 standard for professional water damage restoration.
            Built for Australian restoration contractors, insurers, and
            assessors.
          </p>
        </div>
      </section>

      {/* What is AS-IICRC S500:2025 */}
      <section className="py-16 px-6">
        <div className="max-w-5xl mx-auto">
          <div className={`rounded-xl border p-8 ${card}`}>
            <h2
              className={`text-3xl font-bold mb-4 ${text}`}
              style={{ fontFamily: '"Open Sauce Sans", Inter, sans-serif' }}
            >
              What is AS-IICRC S500:2025?
            </h2>
            <div className={`space-y-4 leading-relaxed ${muted}`}>
              <p>
                The IICRC S500 is the internationally recognised standard for
                professional water damage restoration. In Australia the current
                edition is{" "}
                <strong className={text}>AS-IICRC S500:2025</strong>. It sets the
                minimum documentation, classification, drying verification, and
                equipment requirements that restoration contractors must follow
                to demonstrate competent practice.
              </p>
              <p>
                For Australian restoration companies, the standard matters most
                in three situations: insurer claim audits, adjuster reviews, and
                any dispute where the quality or completeness of your
                documentation is challenged. A report that cannot show, section
                by section, how its findings line up with AS-IICRC S500:2025 is a
                liability.
              </p>
              <p>
                RestoreAssist was built around AS-IICRC S500:2025 from the ground up.
                Every data field the technician fills in maps to a specific
                section of the standard. The exported PDF includes an
                auto-generated standards citation section, so an insurer can see
                which section each finding references. That is alignment with
                the standard, not certification: the contractor remains
                responsible for the work.
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* Field Mapping Table */}
      <section className="py-16 px-6">
        <div className="max-w-6xl mx-auto">
          <h2
            className={`text-3xl font-bold mb-3 ${text}`}
            style={{ fontFamily: '"Open Sauce Sans", Inter, sans-serif' }}
          >
            How RestoreAssist Maps to AS-IICRC S500:2025
          </h2>
          <p className={`mb-8 ${muted}`}>
            Each row shows a standard requirement, the RestoreAssist feature
            that captures it, and the report section where it appears.
          </p>
          <div className="overflow-x-auto rounded-xl border border-brand-slate/30">
            <table className="w-full text-sm">
              <thead>
                <tr className={tableHead}>
                  <th className="text-left px-4 py-3 font-semibold w-[30%]">
                    AS-IICRC S500:2025 Requirement
                  </th>
                  <th className="text-left px-4 py-3 font-semibold w-[15%]">
                    Standard Section
                  </th>
                  <th className="text-left px-4 py-3 font-semibold w-[28%]">
                    RestoreAssist Feature
                  </th>
                  <th className="text-left px-4 py-3 font-semibold w-[27%]">
                    Report Section
                  </th>
                </tr>
              </thead>
              <tbody>
                {fieldMappings.map((row, i) => (
                  <tr
                    key={i}
                    className={`border-t transition-colors ${tableRow}`}
                  >
                    <td className={`px-4 py-3 ${text}`}>{row.requirement}</td>
                    <td className="px-4 py-3">
                      <span className={badge}>{row.section}</span>
                    </td>
                    <td className={`px-4 py-3 ${muted}`}>{row.feature}</td>
                    <td className={`px-4 py-3 ${muted}`}>
                      {row.reportSection}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>

      {/* Report Structure */}
      <section className="py-16 px-6">
        <div className="max-w-5xl mx-auto">
          <h2
            className={`text-3xl font-bold mb-3 ${text}`}
            style={{ fontFamily: '"Open Sauce Sans", Inter, sans-serif' }}
          >
            Sample Report Structure
          </h2>
          <p className={`mb-8 ${muted}`}>
            Every RestoreAssist PDF follows this section structure. Each heading
            maps to the relevant AS-IICRC S500:2025 section for insurer reference.
          </p>
          <div className="space-y-3">
            {reportSections.map((s) => (
              <div
                key={s.num}
                className={`flex items-start gap-4 rounded-lg border p-4 ${card}`}
              >
                <div className="flex-shrink-0 w-8 h-8 rounded-full bg-brand-navy flex items-center justify-center text-brand-gold font-bold text-sm">
                  {s.num}
                </div>
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-3 flex-wrap">
                    <span className={`font-semibold ${text}`}>{s.title}</span>
                    <span className={badge}>{s.standard}</span>
                  </div>
                  <p className={`text-sm mt-1 ${muted}`}>{s.desc}</p>
                </div>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* CTA */}
      <section className="py-20 px-6">
        <div className="max-w-3xl mx-auto text-center">
          <div className={`rounded-2xl border p-10 ${card}`}>
            <h2
              className={`text-3xl font-bold mb-4 ${text}`}
              style={{ fontFamily: '"Open Sauce Sans", Inter, sans-serif' }}
            >
              Generate your first S500-aligned report
            </h2>
            <p className={`mb-8 text-lg ${muted}`}>
              Start a free trial and produce a fully AS-IICRC S500:2025-mapped report
              from your next inspection — no setup fee, no credit card required.
            </p>
            <div className="flex flex-col sm:flex-row gap-4 justify-center">
              <BillingGate fallback={null}>
                <Link
                  href="/signup"
                  className="inline-block rounded-lg bg-brand-gold px-8 py-3 font-semibold text-brand-canvas hover:bg-brand-bronze transition-colors"
                >
                  Start free trial
                </Link>
              </BillingGate>
              <Link
                href="/how-it-works"
                className={`inline-block rounded-lg border px-8 py-3 font-semibold transition-colors ${
                  darkMode
                    ? "border-brand-slate/50 text-brand-mist hover:border-brand-gold hover:text-brand-bronze"
                    : "border-brand-slate/30 text-brand-slate hover:border-brand-navy hover:text-brand-navy"
                }`}
              >
                See how it works
              </Link>
            </div>
          </div>
        </div>
      </section>

    </div>
  );
}
