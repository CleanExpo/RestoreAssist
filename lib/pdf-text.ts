/**
 * Text as a PDF's built-in fonts can draw it. They know Western European
 * letters only, and print anything else as unrelated symbols. An accent they
 * lack is left off its letter ("Māori" is drawn "Maori"); other letters are left
 * out. `whole` is false when either happened, so the caller can say so.
 */
export function pdfText(value: string): { text: string; whole: boolean } {
  const given = value
    .normalize("NFC")
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/\u2026/g, "...")
    .replace(/\s+/g, " ")
    .trim();
  const drawn = [...given].map((letter) =>
    /[\x20-\x7E\xA0-\xFF]/.test(letter)
      ? letter
      : letter.normalize("NFD").replace(/[^\x20-\x7E]/g, ""),
  );
  return {
    text: drawn.join("").replace(/\s+/g, " ").trim(),
    whole: drawn.join("") === given,
  };
}
