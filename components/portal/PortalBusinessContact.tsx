import { type BusinessContact, telHref } from "@/lib/portal/business-contact";

export function PortalBusinessContact({ business }: { business?: BusinessContact | null }) {
  if (!business?.name && !business?.phone) return null;
  return (
    <div className="mb-4 text-sm text-white">
      {business.name && <p>{business.name}</p>}
      {business.phone && (
        <a className="inline-block py-3 underline" href={telHref(business.phone)}>
          Call {business.phone}
        </a>
      )}
    </div>
  );
}
