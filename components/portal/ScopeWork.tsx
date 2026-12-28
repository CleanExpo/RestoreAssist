/** RA-8455: the work a client is asked to approve, beside the button and in the dialog. */
export function ScopeWork({
  work,
  className = "",
}: {
  work: string[] | null | undefined;
  className?: string;
}) {
  if (!work?.length) return null;
  return (
    <div className={`mt-3 text-sm ${className}`}>
      <p className="font-medium">The work</p>
      <ul className="mt-1 list-disc space-y-1 pl-5">
        {work.map((line, i) => (
          <li key={i}>{line}</li>
        ))}
      </ul>
      <p className="mt-2 text-xs opacity-80">
        Your restorer&apos;s own notes and assumptions aren&apos;t shown here. Ask
        them if anything is unclear before you answer.
      </p>
    </div>
  );
}
