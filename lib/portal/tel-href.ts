export function telHref(phone: string): string {
  return "tel:" + phone.trim().replace(/(?!^\+)\D/g, "");
}
