/** What a form holds that is not as it was opened. Empty and not there are the same. */
export function changedFields<T extends object>(now: T, opened: NoInfer<Partial<T>>): Partial<T> {
  return Object.fromEntries(
    Object.entries(now).filter(
      ([field, value]) => (value ?? "") !== (opened[field as keyof T] ?? ""),
    ),
  ) as Partial<T>;
}
