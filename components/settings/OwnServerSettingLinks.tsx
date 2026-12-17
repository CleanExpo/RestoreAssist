import Link from "next/link";

const LINKS = [
  {
    href: "/dashboard/settings/phones",
    title: "Connect a phone",
    detail: "Scan a code to open your company's RestoreAssist on a phone",
  },
];

/** Settings that exist only on a company's own server. */
export function OwnServerSettingLinks() {
  return (
    <>
      {LINKS.map(({ href, title, detail }) => (
        <Link
          key={href}
          href={href}
          className="flex items-center justify-between gap-4 rounded-xl border border-slate-200/80 dark:border-slate-700/80 bg-slate-100/40 dark:bg-slate-800/40 px-5 py-4 hover:bg-slate-100/70 dark:hover:bg-slate-800/70 transition-colors"
        >
          <div className="min-w-0">
            <p className="font-medium text-slate-900 dark:text-white">{title}</p>
            <p className="text-sm text-slate-600 dark:text-slate-400 mt-0.5">{detail}</p>
          </div>
          <span className="text-sm text-brand-harbour-700 dark:text-brand-harbour-400 shrink-0">
            Open
          </span>
        </Link>
      ))}
    </>
  );
}
