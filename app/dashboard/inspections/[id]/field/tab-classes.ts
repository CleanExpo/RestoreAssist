/**
 * RA-8964: class names for the Field mode tab bar, kept in one place so the
 * contrast guard tests exactly what the page renders.
 *
 * `text-brand-gold` is a dark-surface colour (about 2:1 on the light page), so
 * the active tab uses the harbour blue in the light theme and gold in dark.
 */
export const FIELD_TAB_BASE = "flex-1 py-3 text-sm font-medium transition-colors";

export const FIELD_TAB_ACTIVE =
  "text-brand-harbour border-b-2 border-brand-harbour dark:text-brand-gold dark:border-brand-gold";

export const FIELD_TAB_INACTIVE =
  "text-brand-slate hover:text-brand-navy dark:text-white/60 dark:hover:text-white/80";

/** Tab counter badge, sat inside the tab. */
export const FIELD_TAB_BADGE =
  "ml-1 text-xs bg-brand-navy/5 dark:bg-white/10 px-1.5 py-0.5 rounded-full";
