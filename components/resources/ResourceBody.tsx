import Link from "next/link";
import ReactMarkdown, { type Components } from "react-markdown";
import type { ResourceArticle, ResourceTable } from "@/lib/resources";

const DISPLAY = "font-[family-name:var(--font-landing-display)]";
const LINK =
  "font-medium text-brand-navy underline decoration-slate-300 underline-offset-4 hover:decoration-brand-navy";

const COMPONENTS: Components = {
  h2: ({ children }) => (
    <h2
      className={`${DISPLAY} mb-3 mt-10 text-xl font-semibold tracking-tight text-brand-navy sm:text-2xl`}
    >
      {children}
    </h2>
  ),
  h3: ({ children }) => (
    <h3
      className={`${DISPLAY} mb-2 mt-6 text-lg font-semibold tracking-tight text-brand-navy`}
    >
      {children}
    </h3>
  ),
  p: ({ children }) => (
    <p className="my-4 leading-relaxed text-slate-600">{children}</p>
  ),
  ul: ({ children }) => (
    <ul className="my-4 list-disc space-y-2 pl-6 leading-relaxed text-slate-600">
      {children}
    </ul>
  ),
  ol: ({ children }) => (
    <ol className="my-4 list-decimal space-y-2 pl-6 leading-relaxed text-slate-600">
      {children}
    </ol>
  ),
  strong: ({ children }) => (
    <strong className="font-semibold text-brand-navy">{children}</strong>
  ),
  a: ({ href = "", children }) => (
    <Link href={href} className={LINK}>
      {children}
    </Link>
  ),
};

function GuideTable({ table }: { table: ResourceTable }) {
  return (
    <div
      className="my-8 overflow-x-auto"
      role="region"
      aria-label={table.caption}
      tabIndex={0}
    >
      <table className="w-full min-w-[34rem] border-collapse text-left text-sm text-slate-600">
        <caption className="pb-3 text-left font-semibold text-brand-navy">
          {table.caption}
        </caption>
        <thead>
          <tr className="border-b border-slate-300 text-brand-navy">
            {table.columns.map((column) => (
              <th key={column} scope="col" className="py-3 pr-4 align-bottom font-semibold">
                {column}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {table.rows.map(([name, ...cells]) => (
            <tr key={name} className="border-b border-slate-200 align-top">
              <th scope="row" className="whitespace-nowrap py-3 pr-4 font-semibold text-brand-navy">
                {name}
              </th>
              {cells.map((cell, i) => (
                <td key={table.columns[i + 1]} className="py-3 pr-4 leading-relaxed">
                  {cell}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const TABLE_MARKER = /^\{\{table:(\d+)\}\}$/m;

/**
 * The text of a guide. The articles are written in Markdown; they used to be
 * printed as plain paragraphs, which showed readers the raw ### and ** marks
 * and ran every list together. Raw HTML in an article is not rendered.
 */
export function ResourceBody({
  resource,
}: {
  resource: Pick<ResourceArticle, "transcript" | "tables" | "sources">;
}) {
  const { transcript, tables = [], sources } = resource;
  // Splitting on the marker's captured number gives text, number, text, ...
  const parts = transcript.split(TABLE_MARKER);

  return (
    <div className="mt-10 max-w-3xl">
      {parts.map((part, i) => {
        if (i % 2 === 0) {
          return (
            <ReactMarkdown key={i} components={COMPONENTS}>
              {part}
            </ReactMarkdown>
          );
        }
        const table = tables[Number(part) - 1];
        return table ? <GuideTable key={i} table={table} /> : null;
      })}

      {sources?.length ? (
        <section aria-labelledby="sources" className="mt-10 text-sm">
          <h2 id="sources" className={`${DISPLAY} text-lg font-semibold text-brand-navy`}>
            Sources
          </h2>
          <ul className="mt-3 list-disc space-y-2 pl-6 text-slate-600">
            {sources.map((source) => (
              <li key={source.url}>
                <a href={source.url} rel="noopener" className={LINK}>
                  {source.label}
                </a>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
