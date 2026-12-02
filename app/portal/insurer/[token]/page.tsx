import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { canSeeMoney, redactMoney } from "@/lib/auth/redact-money";
import { formatMoney } from "@/lib/locale/format";
import {
  clientReportPagePhotos,
  loadClientReportView,
} from "@/lib/portal/client-report-view";
import { verifyReportReaderToken } from "@/lib/report-share/access";
import {
  reportAlignedStandard,
  standardCite,
} from "@/lib/nir-standards-mapping";

interface PageProps {
  params: Promise<{ token: string }>;
}

/**
 * /portal/insurer/[token]
 * Tokenised, read-only insurer review surface (RA-429).
 * No login required — HMAC-signed token grants 30-day access to one report.
 */
export default async function InsurerPortalPage({ params }: PageProps) {
  const { token } = await params;

  const verified = await verifyReportReaderToken(token);
  if (
    !verified ||
    (verified.scope !== "INSURER" && verified.scope !== "LEGACY_HMAC")
  ) {
    return <ExpiredPage />;
  }

  // RA-8847: everything on this page comes from the client view.
  const view = await loadClientReportView(verified.reportId);
  if (!view) {
    return <ExpiredPage />;
  }

  // RA-8494: the link does not lift the money rule for a technician who opens
  // it while signed in.
  const session = await getServerSession(authOptions);
  const withholdPrice = Boolean(session?.user?.id) && !(await canSeeMoney(session));
  const report = withholdPrice ? redactMoney(view) : view;

  const areasArr = report.rooms;
  const moistureArr = report.moistureReadings;
  const eqArr = report.equipment;
  const { photos, notShown } = await clientReportPagePhotos(report);
  const price = (n: number | null) =>
    n === null ? "To be confirmed" : formatMoney(Math.round(n * 100), "AU");

  const inspDate = report.inspectionDate
    ? new Date(report.inspectionDate).toLocaleDateString("en-AU", {
        day: "2-digit",
        month: "long",
        year: "numeric",
      })
    : null;

  const pdfUrl = `/api/reports/${report.id}/pdf?token=${token}`;

  // RA-7665 / RA-8282: name the standard the report is aligned to for its
  // claim type, as a reference. Never "compliant".
  const alignedStd = reportAlignedStandard(
    report.claimType,
    report.hazardType,
  );
  const alignedCite = alignedStd ? `IICRC ${standardCite(alignedStd)}` : null;

  return (
    <main className="min-h-screen bg-slate-50">
      {/* Header */}
      <header className="bg-brand-navy text-white">
        <div className="max-w-3xl mx-auto px-4 py-4 flex items-center justify-between">
          <div>
            <span className="text-lg font-bold tracking-tight text-brand-harbour-400">
              RestoreAssist
            </span>
            <p className="text-xs text-slate-400 mt-0.5">
              Insurer Report Review Portal
            </p>
          </div>
          <a
            href={pdfUrl}
            className="flex items-center gap-2 px-4 py-2 bg-brand-harbour-500 hover:bg-brand-harbour-400 rounded-lg text-sm font-semibold transition-colors"
          >
            <svg
              className="w-4 h-4"
              fill="none"
              viewBox="0 0 24 24"
              stroke="currentColor"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                strokeWidth={2}
                d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4"
              />
            </svg>
            Download PDF Report
          </a>
        </div>
      </header>

      <div className="max-w-3xl mx-auto px-4 py-6 space-y-4">
        {/* Report meta */}
        <div className="bg-white rounded-xl border border-slate-200 p-5">
          <div className="flex items-start justify-between gap-4 flex-wrap">
            <div>
              <p className="text-xs font-semibold text-slate-400 uppercase tracking-wide mb-1">
                {alignedCite
                  ? `Inspection report aligned to ${alignedCite}`
                  : "Inspection report"}
              </p>
              <h1 className="text-xl font-bold text-slate-900">
                {report.reportNumber ??
                  `Report ${report.id.slice(0, 8).toUpperCase()}`}
              </h1>
              <p className="text-sm text-slate-600 mt-1">
                {report.propertyAddress}
              </p>
              {inspDate && (
                <p className="text-xs text-slate-400 mt-0.5">
                  Inspection date: {inspDate}
                </p>
              )}
            </div>
            <div className="text-right text-sm">
              <p className="font-semibold text-slate-800">
                {report.user?.businessName ?? report.user?.name ?? "—"}
              </p>
              {report.user?.businessABN && (
                <p className="text-xs text-slate-400">
                  ABN {report.user.businessABN}
                </p>
              )}
              {report.user?.email && (
                <p className="text-xs text-slate-400">{report.user.email}</p>
              )}
            </div>
          </div>
        </div>

        {/* Classification */}
        <div className="bg-white rounded-xl border border-slate-200 p-5">
          <h2 className="text-sm font-semibold text-slate-700 mb-3">
            Water Damage Classification
            <span className="ml-2 text-xs font-normal text-slate-400">
              IICRC S500:2021 §3, §7.1
            </span>
          </h2>
          <div className="grid grid-cols-2 gap-3">
            <div className="bg-slate-50 rounded-lg p-3">
              <p className="text-xs text-slate-400 mb-0.5">Water Category</p>
              <p className="text-sm font-bold text-slate-800">
                {report.waterCategory
                  ? `Category ${report.waterCategory}`
                  : "—"}
              </p>
            </div>
            <div className="bg-slate-50 rounded-lg p-3">
              <p className="text-xs text-slate-400 mb-0.5">Damage Class</p>
              <p className="text-sm font-bold text-slate-800">
                {report.waterClass ? `Class ${report.waterClass}` : "—"}
              </p>
            </div>
            {report.sourceOfWater && (
              <div className="bg-slate-50 rounded-lg p-3 col-span-2">
                <p className="text-xs text-slate-400 mb-0.5">Source of Water</p>
                <p className="text-sm text-slate-800">{report.sourceOfWater}</p>
              </div>
            )}
          </div>
        </div>

        {/* Affected areas */}
        {areasArr.length > 0 && (
          <div className="bg-white rounded-xl border border-slate-200 p-5">
            <h2 className="text-sm font-semibold text-slate-700 mb-3">
              Affected Areas
            </h2>
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="bg-brand-navy text-white">
                    {[
                      "Room / Area",
                      "Material",
                      "Category",
                      "Class",
                      "Area (m²)",
                    ].map((h) => (
                      <th key={h} className="text-left px-3 py-2 font-semibold">
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {areasArr.map((area, i) => (
                    <tr
                      key={i}
                      className={i % 2 === 0 ? "bg-white" : "bg-slate-50"}
                    >
                      <td className="px-3 py-1.5 text-slate-700">
                        {area.name ?? "—"}
                      </td>
                      <td className="px-3 py-1.5 text-slate-700">
                        {area.material ?? "—"}
                      </td>
                      <td className="px-3 py-1.5 text-slate-700">
                        {area.category ? `Cat ${area.category}` : "—"}
                      </td>
                      <td className="px-3 py-1.5 text-slate-700">
                        {area.class ?? "—"}
                      </td>
                      <td className="px-3 py-1.5 text-slate-700">
                        {area.area ?? "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* Moisture readings */}
        {moistureArr.length > 0 && (
          <div className="bg-white rounded-xl border border-slate-200 p-5">
            <h2 className="text-sm font-semibold text-slate-700 mb-1">
              Moisture Readings
              <span className="ml-2 text-xs font-normal text-slate-400">
                IICRC S500:2021 §8
              </span>
            </h2>
            <p className="text-xs text-slate-400 mb-3">
              Drying goal: all affected materials must reach equilibrium MC per
              S500:2021 §12.
            </p>
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="bg-brand-navy text-white">
                    {[
                      "Location",
                      "Material",
                      "Reading (%)",
                      "Status",
                      "Date",
                    ].map((h) => (
                      <th key={h} className="text-left px-3 py-2 font-semibold">
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {moistureArr.map((r, i) => {
                    const statusColor =
                      r.status === "ABOVE GOAL"
                        ? "text-destructive font-semibold"
                        : r.status === "MONITORING"
                          ? "text-amber-600 font-semibold"
                          : r.status === "WITHIN GOAL"
                            ? "text-success font-semibold"
                            : "text-slate-400";
                    return (
                      <tr
                        key={i}
                        className={i % 2 === 0 ? "bg-white" : "bg-slate-50"}
                      >
                        <td className="px-3 py-1.5 text-slate-700">
                          {r.location ?? "—"}
                        </td>
                        <td className="px-3 py-1.5 text-slate-700">
                          {r.material ?? "—"}
                        </td>
                        <td className="px-3 py-1.5 text-slate-700">
                          {/* RA-8508: only moisture content is a percentage. */}
                          {r.moistureLevel === null
                            ? "—"
                            : !r.unit || ["%", "PERCENT_MC"].includes(r.unit)
                              ? `${r.moistureLevel}%`
                              : `${r.moistureLevel} ${r.unit}`}
                        </td>
                        <td className={`px-3 py-1.5 ${statusColor}`}>
                          {r.status}
                        </td>
                        <td className="px-3 py-1.5 text-slate-700">
                          {r.date
                            ? new Date(r.date).toLocaleDateString("en-AU")
                            : "—"}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* Equipment log */}
        {eqArr.length > 0 && (
          <div className="bg-white rounded-xl border border-slate-200 p-5">
            <h2 className="text-sm font-semibold text-slate-700 mb-3">
              Equipment Deployment Log
              <span className="ml-2 text-xs font-normal text-slate-400">
                IICRC S500:2021 §9.2.3
              </span>
            </h2>
            <div className="overflow-x-auto">
              <table className="w-full text-xs">
                <thead>
                  <tr className="bg-brand-navy text-white">
                    {[
                      "Equipment Type",
                      "Brand / Model",
                      "Serial No.",
                      "Location",
                    ].map((h) => (
                      <th key={h} className="text-left px-3 py-2 font-semibold">
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {eqArr.map((eq, i: number) => (
                    <tr
                      key={i}
                      className={i % 2 === 0 ? "bg-white" : "bg-slate-50"}
                    >
                      <td className="px-3 py-1.5 text-slate-700">
                        {eq.type ?? "—"}
                      </td>
                      <td className="px-3 py-1.5 text-slate-700">
                        {eq.brandModel ?? "—"}
                      </td>
                      <td className="px-3 py-1.5 text-slate-400 font-mono">
                        {eq.serial ?? "—"}
                      </td>
                      <td className="px-3 py-1.5 text-slate-700">
                        {eq.location ?? "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* Work to be done */}
        {report.scopeItems.length > 0 && (
          <div className="bg-white rounded-xl border border-slate-200 p-5">
            <h2 className="text-sm font-semibold text-slate-700 mb-3">
              Work to be Done
            </h2>
            <ul className="space-y-1 text-sm text-slate-700">
              {report.scopeItems.map((item, i) => (
                <li key={i}>
                  {item.description}
                  {item.quantity !== null &&
                    ` — ${item.quantity} ${item.unit ?? ""}`}
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* Price: withheld from a signed-in caller who may not see money */}
        {!withholdPrice && (
          <div className="bg-white rounded-xl border border-slate-200 p-5">
            <h2 className="text-sm font-semibold text-slate-700 mb-3">Price</h2>
            {report.costEstimates.length > 0 && (
              <ul className="mb-3 space-y-1 text-sm text-slate-700">
                {report.costEstimates.map((line, i) => (
                  <li key={i} className="flex justify-between gap-4">
                    <span>
                      {line.description}
                      {line.quantity !== null &&
                        ` — ${line.quantity} ${line.unit ?? ""}`}
                    </span>
                    <span className="shrink-0">{price(line.total)}</span>
                  </li>
                ))}
              </ul>
            )}
            <p className="flex justify-between gap-4 border-t border-slate-200 pt-2 text-sm font-bold text-slate-900">
              <span>Estimated total</span>
              <span>{price(report.totalCost)}</span>
            </p>
          </div>
        )}

        {/* Photos */}
        {report.photoCount > 0 && (
          <div className="bg-white rounded-xl border border-slate-200 p-5">
            <h2 className="text-sm font-semibold text-slate-700 mb-3">
              Photos
            </h2>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
              {photos.map((photo, i) => (
                <img
                  key={i}
                  src={photo.src}
                  alt={`Inspection evidence ${i + 1}`}
                  className="h-32 w-full rounded-lg object-cover"
                />
              ))}
            </div>
            {notShown > 0 && (
              <p className="mt-3 text-xs text-slate-500">
                {notShown} more {notShown === 1 ? "photo is" : "photos are"} not
                shown on this page. Use Download PDF.
              </p>
            )}
          </div>
        )}

        {/* PDF CTA */}
        <div className="bg-brand-navy rounded-xl p-5 flex items-center justify-between gap-4">
          <div>
            <p className="text-sm font-semibold text-white">
              Full PDF Report Available
            </p>
            <p className="text-xs text-slate-400 mt-0.5">
              {alignedCite
                ? `Download the complete report, aligned to ${alignedCite}, for your records.`
                : "Download the complete report for your records."}
            </p>
          </div>
          <a
            href={pdfUrl}
            className="shrink-0 flex items-center gap-2 px-4 py-2.5 bg-brand-harbour-500 hover:bg-brand-harbour-400 rounded-lg text-sm font-semibold text-white transition-colors"
          >
            Download PDF
          </a>
        </div>
      </div>

      <footer className="max-w-3xl mx-auto px-4 py-6 text-center mt-4">
        <p className="text-xs text-slate-400">
          This report has been prepared in accordance with{" "}
          <span className="font-semibold">IICRC S500:2021</span> — Standard and
          Reference Guide for Professional Water Damage Restoration.
        </p>
        <p className="text-xs text-slate-300 mt-1">
          Powered by{" "}
          <span className="font-semibold text-brand-harbour-600">RestoreAssist</span>
        </p>
      </footer>
    </main>
  );
}

function ExpiredPage() {
  return (
    <main className="min-h-screen bg-slate-50 flex items-center justify-center p-4">
      <div className="max-w-md w-full bg-white rounded-2xl shadow-sm border border-slate-200 p-8 text-center">
        <div className="w-12 h-12 bg-red-100 rounded-full flex items-center justify-center mx-auto mb-4">
          <svg
            className="w-6 h-6 text-destructive"
            fill="none"
            viewBox="0 0 24 24"
            stroke="currentColor"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M12 9v2m0 4h.01M21 12a9 9 0 11-18 0 9 9 0 0118 0z"
            />
          </svg>
        </div>
        <h1 className="text-xl font-semibold text-slate-900 mb-2">
          Link Expired or Invalid
        </h1>
        <p className="text-slate-500 text-sm">
          This insurer report link has expired or is invalid. Please contact the
          restoration company for an updated link.
        </p>
      </div>
    </main>
  );
}
