export function containsBannedStandardNames(text: string): boolean {
  return /\b(iicrc|ansi|s\s?5\d\d)\b/i.test(text);
}
