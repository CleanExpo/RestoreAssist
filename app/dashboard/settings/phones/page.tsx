import Image from "next/image";
import { notFound, redirect } from "next/navigation";
import { getServerSession } from "next-auth";
import QRCode from "qrcode";

import { authOptions } from "@/lib/auth";
import { isLicenceEnforcedNow } from "@/lib/licence/licence";
import { ownServerAddress } from "@/lib/self-host/server-address";

export const dynamic = "force-dynamic";

/**
 * Connect a phone: a QR code that opens this company's own sign-in page.
 * The code holds the address only, so a photo of it gives nobody access.
 */
export default async function PhonesPage() {
  if (!isLicenceEnforcedNow()) notFound();
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) redirect("/login");

  const address = ownServerAddress();
  const qrDataUrl = address
    ? await QRCode.toDataURL(`${address}/login`, { width: 256 })
    : null;

  return (
    <main className="max-w-9xl mx-auto space-y-6 p-6">
      <header>
        <h1 className="text-2xl font-semibold">Connect a phone</h1>
        <p className="mt-1 text-sm text-muted-foreground">
          Open your company&apos;s RestoreAssist on a phone or tablet.
        </p>
      </header>

      {qrDataUrl ? (
        <section className="rounded-lg border bg-card p-4">
          <ol className="list-decimal space-y-1 pl-5 text-sm">
            <li>Open the camera on the phone and point it at this code.</li>
            <li>Tap the link that appears.</li>
            <li>Sign in with your own RestoreAssist account.</li>
          </ol>
          <div className="mt-4 inline-block rounded-lg bg-white p-3">
            <Image
              src={qrDataUrl}
              alt="QR code for your company's RestoreAssist sign-in page"
              width={256}
              height={256}
              unoptimized
            />
          </div>
          <p className="mt-3 text-sm">
            Or type this address into the phone&apos;s browser:
          </p>
          <p className="break-all font-mono text-sm font-medium">{address}</p>
          <p className="mt-3 text-sm text-muted-foreground">
            The code holds only this address. It does not sign anyone in.
          </p>
        </section>
      ) : (
        <p role="alert" className="rounded-lg border bg-card p-4 text-sm">
          Your company&apos;s web address is not set, so there is no code to
          scan yet. Ask the person who looks after your server to set{" "}
          <code>NEXT_PUBLIC_APP_URL</code> to the address you use to open
          RestoreAssist, then deploy it again.
        </p>
      )}
    </main>
  );
}
