/**
 * RA-8899 PR2: shown in place of a writer control when the report's claim
 * profile has no AI writers. The wording comes from claimWritersNotice().
 */
export function WritersUnavailableNotice({ notice }: { notice: string }) {
  return (
    <p
      role="status"
      className="rounded-lg border border-brand-mist p-6 text-brand-slate dark:border-slate-700 dark:text-slate-300"
    >
      {notice}
    </p>
  );
}
