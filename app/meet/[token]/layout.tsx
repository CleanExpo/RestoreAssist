import type { Metadata } from "next";

// This route is reached through an unguessable token, so its URL is the only
// thing between the public and a person's name and photo. The root layout says
// "index, follow"; without this override a secret URL would say so too.
export const metadata: Metadata = {
  title: "Meet your technician",
  description: "See who is coming to your home.",
  robots: { index: false, follow: false },
};

/** Pass-through layout; it exists so the noindex metadata above applies to this route. */
export default function MeetLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return children;
}
