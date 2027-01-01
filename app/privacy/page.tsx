import type { Metadata } from "next";
import { MarketingShell } from "@/components/landing/home";
import { CONTAINER } from "@/components/landing/home/motion";

export const metadata: Metadata = {
  title: "Privacy Policy — RestoreAssist",
  description:
    "Privacy Policy for RestoreAssist and RestoreAssist CET applications.",
  alternates: { canonical: "/privacy" },
  robots: { index: true, follow: true },
};

const EFFECTIVE_DATE = "14 May 2026";
const CONTACT_EMAIL = "privacy@restoreassist.app";
const BUSINESS_ADDRESS =
  "Unite-Group Nexus Pty Ltd, Brisbane, Queensland 4000, Australia";

export default function PrivacyPage() {
  return (
    <MarketingShell>
      <div className="border-b border-slate-200/90 bg-[#F3F5F7]">
        <div className={`${CONTAINER} py-14 sm:py-16`}>
        <h1 className="font-[family-name:var(--font-landing-display)] text-3xl font-semibold tracking-tight text-brand-navy mb-2 sm:text-4xl">
          Privacy Policy
        </h1>
        <p className="text-sm text-slate-600 mb-10">
          Effective: {EFFECTIVE_DATE}
        </p>

        <div className="prose prose-slate max-w-none space-y-8 text-sm leading-relaxed">
          <section>
            <h2 className="font-[family-name:var(--font-landing-display)] text-lg font-semibold tracking-tight text-brand-navy mb-3">
              1. Who we are
            </h2>
            <p>
              RestoreAssist is a property restoration management platform
              operated by Unite-Group Nexus Pty Ltd ABN 95 691 477 844, trading
              as Restore Assist (&ldquo;we&rdquo;, &ldquo;us&rdquo;,
              &ldquo;our&rdquo;). This policy applies to the RestoreAssist web
              application, the RestoreAssist field iOS and Android application (
              <em>com.restoreassist.app</em>), and the RestoreAssist CET kiosk
              application (<em>com.restoreassist.cet</em>).
            </p>
            <p className="mt-2">
              Contact:{" "}
              <a
                href={`mailto:${CONTACT_EMAIL}`}
                className="text-brand-harbour hover:text-brand-navy underline-offset-2 hover:underline"
              >
                {CONTACT_EMAIL}
              </a>
            </p>
          </section>

          <section>
            <h2 className="font-[family-name:var(--font-landing-display)] text-lg font-semibold tracking-tight text-brand-navy mb-3">
              2. Information we collect
            </h2>
            <h3 className="font-medium text-brand-navy mb-2">
              2.1 Account and business information
            </h3>
            <p>
              When you create a RestoreAssist account we collect your name,
              email address, business name, ABN, and business address. This
              information is used to provision your account, generate reports,
              and comply with applicable law.
            </p>

            <h3 className="font-medium text-brand-navy mt-4 mb-2">
              2.2 Inspection and report data
            </h3>
            <p>
              We collect data you enter during property inspections including
              moisture readings, photographs, floor plans, scope of works, and
              property addresses. This data belongs to you and is used solely to
              generate inspection reports and to power the RestoreAssist
              platform features you use.
            </p>

            <h3 className="font-medium text-brand-navy mt-4 mb-2">
              2.3 Photographs and files
            </h3>
            <p>
              Photographs uploaded to RestoreAssist are stored on
              Cloudinary&rsquo;s content delivery network and are accessible
              only to authorised users of your account.
            </p>

            <h3 className="font-medium text-brand-navy mt-4 mb-2">
              2.4 Video viewing data (CET app)
            </h3>
            <p>
              The RestoreAssist CET application records anonymous video viewing
              events including a random session identifier (no personally
              identifiable information), video completion percentage, and device
              type (iPad, Android tablet). This data is used for analytics
              purposes to help restoration companies understand which
              educational videos clients watch. No names, email addresses, or
              personal details are collected from clients using the CET app.
            </p>

            <h3 className="font-medium text-brand-navy mt-4 mb-2">
              2.5 Usage and technical data
            </h3>
            <p>
              We collect standard web server logs including IP addresses,
              browser type, and pages visited. This information is used for
              security monitoring and service improvement.
            </p>

            <h3 className="font-medium text-brand-navy mt-4 mb-2">
              2.6 Support voice conversations
            </h3>
            <p>
              If you start a conversation with our voice support assistant, we
              record the audio of that conversation and transcribe it to text so
              we can respond to and resolve your enquiry. The audio and
              transcript are processed by ElevenLabs, our conversational-voice
              provider, whose infrastructure is located overseas (United States
              and Singapore). We collect and process this voice data only to
              provide support. If you would prefer not to use the voice
              assistant, you can contact us in writing at{" "}
              <a
                href={`mailto:${CONTACT_EMAIL}`}
                className="text-brand-harbour hover:text-brand-navy underline-offset-2 hover:underline"
              >
                {CONTACT_EMAIL}
              </a>{" "}
              instead.
            </p>

            <h3 className="font-medium text-brand-navy mt-4 mb-2">
              2.7 On-site voice checklists
            </h3>
            <p>
              Technicians can answer an on-site checklist, such as the fire and
              smoke make-safe walkthrough, by speaking. Speech is turned into
              text by the technician&apos;s own browser, which may send the
              audio to the company that makes it for that purpose (for example
              Google for Chrome, Apple for Safari and Microsoft for Edge).
              RestoreAssist receives only the resulting text,
              which is stored in the job file as part of the inspection record.
              The checklist tells the technician this before the microphone is
              used, and every answer can be typed instead.
            </p>
          </section>

          <section>
            <h2 className="font-[family-name:var(--font-landing-display)] text-lg font-semibold tracking-tight text-brand-navy mb-3">
              3. How we use your information
            </h2>
            <ul className="list-disc pl-5 space-y-1">
              <li>To provide and improve the RestoreAssist platform</li>
              <li>
                To generate inspection reports and scope-of-works documents
              </li>
              <li>To process payments via Stripe</li>
              <li>
                To communicate with you about your account and service updates
              </li>
              <li>To comply with our legal obligations under Australian law</li>
              <li>
                To provide analytics reports to restoration company
                administrators (CET video views)
              </li>
            </ul>
            <p className="mt-3">
              We do not sell your personal information to third parties. We do
              not use your data to train AI models without your explicit
              consent.
            </p>
          </section>

          <section>
            <h2 className="font-[family-name:var(--font-landing-display)] text-lg font-semibold tracking-tight text-brand-navy mb-3">
              4. Third-party services
            </h2>
            <p>
              RestoreAssist uses the following third-party services to deliver
              the platform:
            </p>
            <ul className="list-disc pl-5 mt-2 space-y-1">
              <li>
                <strong>Cloudinary</strong> — Photo and video storage and
                delivery (cloudinary.com)
              </li>
              <li>
                <strong>Stripe</strong> — Payment processing (stripe.com)
              </li>
              <li>
                <strong>Anthropic / OpenAI / Google</strong> — Optional
                AI-powered report analysis features, used only when you supply
                your own API key (&ldquo;Bring Your Own Key&rdquo;) or when you
                explicitly invoke an AI feature. Report content is not retained
                by AI providers for training.
              </li>
              <li>
                <strong>ElevenLabs</strong> — Text-to-speech narration for CET
                educational videos
              </li>
              <li>
                <strong>Amazon Web Services</strong> — Video rendering
                infrastructure (Remotion Lambda)
              </li>
              <li>
                <strong>Vercel</strong> — Application hosting infrastructure
              </li>
            </ul>
          </section>

          <section id="retention">
            <h2 className="font-[family-name:var(--font-landing-display)] text-lg font-semibold tracking-tight text-brand-navy mb-3">
              5. Data storage, security, and retention
            </h2>
            <p>
              Data is stored on servers located in Australia or the United
              States. We implement industry-standard security measures including
              encrypted connections (HTTPS), encrypted data at rest, and access
              controls. Passwords are never stored in plaintext.
            </p>
            <p className="mt-2">
              Retention periods vary by data class to honour the longest
              applicable statute. A blanket 7-year policy was updated on 18
              April 2026 to reflect obligations under state building-defect and
              dust-disease regimes that exceed that window.
            </p>
            <div className="mt-3 overflow-x-auto">
              <table className="w-full text-xs border-collapse border border-slate-200">
                <thead className="bg-[#F3F5F7]">
                  <tr>
                    <th className="text-left px-3 py-2 border border-slate-200">
                      Data class
                    </th>
                    <th className="text-left px-3 py-2 border border-slate-200">
                      Minimum retention
                    </th>
                    <th className="text-left px-3 py-2 border border-slate-200">
                      Statutory authority
                    </th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td className="px-3 py-2 border border-slate-200">
                      Tax invoices &amp; BAS working papers
                    </td>
                    <td className="px-3 py-2 border border-slate-200">
                      7 years
                    </td>
                    <td className="px-3 py-2 border border-slate-200">
                      Taxation Administration Act s.262A
                    </td>
                  </tr>
                  <tr>
                    <td className="px-3 py-2 border border-slate-200">
                      Payroll &amp; superannuation records
                    </td>
                    <td className="px-3 py-2 border border-slate-200">
                      7 years
                    </td>
                    <td className="px-3 py-2 border border-slate-200">
                      Fair Work Act s.535
                    </td>
                  </tr>
                  <tr>
                    <td className="px-3 py-2 border border-slate-200">
                      General contractual records
                    </td>
                    <td className="px-3 py-2 border border-slate-200">
                      6 years
                    </td>
                    <td className="px-3 py-2 border border-slate-200">
                      Competition and Consumer Act s.236
                    </td>
                  </tr>
                  <tr>
                    <td className="px-3 py-2 border border-slate-200">
                      QLD structural-defect records
                    </td>
                    <td className="px-3 py-2 border border-slate-200">
                      6 years 6 months from practical completion
                    </td>
                    <td className="px-3 py-2 border border-slate-200">
                      QBCC Act s.67AQ
                    </td>
                  </tr>
                  <tr>
                    <td className="px-3 py-2 border border-slate-200">
                      NSW building statutory warranty
                    </td>
                    <td className="px-3 py-2 border border-slate-200">
                      6 years (major) / 2 years (minor)
                    </td>
                    <td className="px-3 py-2 border border-slate-200">
                      Home Building Act 1989 s.18E
                    </td>
                  </tr>
                  <tr>
                    <td className="px-3 py-2 border border-slate-200">
                      VIC domestic building
                    </td>
                    <td className="px-3 py-2 border border-slate-200">
                      10 years
                    </td>
                    <td className="px-3 py-2 border border-slate-200">
                      Building Act 1993 s.134
                    </td>
                  </tr>
                  <tr>
                    <td className="px-3 py-2 border border-slate-200">
                      Dust-disease exposure records (asbestos, silica)
                    </td>
                    <td className="px-3 py-2 border border-slate-200 font-semibold">
                      Indefinite
                    </td>
                    <td className="px-3 py-2 border border-slate-200">
                      Dust Diseases Act 1942 (NSW) &amp; state analogues
                    </td>
                  </tr>
                  <tr>
                    <td className="px-3 py-2 border border-slate-200">
                      WHS incident records
                    </td>
                    <td className="px-3 py-2 border border-slate-200">
                      5 years min (30+ years for exposure records)
                    </td>
                    <td className="px-3 py-2 border border-slate-200">
                      WHS Act 2011 &amp; state variants
                    </td>
                  </tr>
                  <tr>
                    <td className="px-3 py-2 border border-slate-200">
                      General personal information
                    </td>
                    <td className="px-3 py-2 border border-slate-200">
                      Until purpose satisfied or retention obligation expires
                    </td>
                    <td className="px-3 py-2 border border-slate-200">
                      Privacy Act APP 11.2
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
            <p className="mt-3 text-xs text-slate-600">
              On request (see section 7), we will destroy personal information
              once the longest applicable retention period has expired. Building
              and dust-disease records may outlive account closure.
            </p>
          </section>

          <section>
            <h2 className="font-[family-name:var(--font-landing-display)] text-lg font-semibold tracking-tight text-brand-navy mb-3">
              6. Camera and device permissions
            </h2>
            <p>
              The RestoreAssist field app (<em>com.restoreassist.app</em>) and
              the CET app (<em>com.restoreassist.cet</em>) may request access to
              your device camera to photograph meters, damage, and site
              conditions. Camera access is used only when you explicitly
              initiate a photo capture within the app. Photos are not accessed,
              uploaded, or transmitted without your action.
            </p>
            <p className="mt-2">
              The field app may request Bluetooth access to connect to moisture
              meters and environmental sensors. Bluetooth is used only to
              receive meter readings and is not used to track your location.
            </p>
            <p className="mt-2">
              The field app may request precise and approximate location access
              while in use, exclusively to stamp GPS coordinates onto inspection
              photographs and moisture readings. This is required for the
              chain-of-custody manifest that backs each photo, which records a
              SHA-256 hash of the captured photo together with the capture time
              and, where permitted, the GPS coordinates. Location data is not
              collected when no photo or reading is being captured and is never
              tracked in the background.
            </p>
          </section>

          <section id="exif-metadata">
            <h2 className="font-[family-name:var(--font-landing-display)] text-lg font-semibold tracking-tight text-brand-navy mb-3">
              6a. Photo metadata (EXIF, GPS, device fingerprint)
            </h2>
            <p>
              Every photograph captured through the RestoreAssist field app is
              stored together with its EXIF header (camera model, capture
              timestamp, exposure settings) and, where you have granted
              location permission, the GPS coordinates at the moment of
              capture. This metadata is required by AS-IICRC S500:2025 §10.5 for
              admissible chain-of-custody, and a SHA-256 hash of the captured
              photo is recorded as part of that manifest.
            </p>
            <p className="mt-2">
              EXIF and GPS metadata are not shared with third parties beyond
              the storage providers listed in section 4. They remain accessible
              only to authorised users on your account.
            </p>
          </section>

          <section id="international-transfers">
            <h2 className="font-[family-name:var(--font-landing-display)] text-lg font-semibold tracking-tight text-brand-navy mb-3">
              6b. International data transfers
            </h2>
            <p>
              RestoreAssist operates on a mixed-geography stack. Personal
              information may be processed in the following jurisdictions:
            </p>
            <ul className="list-disc pl-5 mt-2 space-y-1">
              <li>
                <strong>Australia</strong> — primary database (Supabase
                Postgres, AWS Sydney region) and file storage (Cloudinary
                ap-southeast-2)
              </li>
              <li>
                <strong>United States</strong> — application hosting (Vercel),
                payment processing (Stripe)
              </li>
              <li>
                <strong>United States and Singapore</strong> — support voice
                conversations, processed by ElevenLabs when you use the voice
                support assistant (see section 2.6)
              </li>
              <li>
                <strong>Global</strong> — optional AI inference (Anthropic,
                OpenAI, Google), used only when you invoke an AI feature or
                supply your own API key
              </li>
            </ul>
            <p className="mt-2">
              By using RestoreAssist you consent to your personal information
              being transferred to and processed in these jurisdictions. We
              take reasonable steps (vendor due-diligence, contractual data
              processing addenda, encryption in transit and at rest) to ensure
              your information receives an equivalent standard of protection
              to that required by Australian Privacy Principle 8.
            </p>
          </section>

          <section id="children">
            <h2 className="font-[family-name:var(--font-landing-display)] text-lg font-semibold tracking-tight text-brand-navy mb-3">
              6c. Children
            </h2>
            <p>
              RestoreAssist is an occupational tool for licenced restoration
              technicians, insurance assessors, and business operators. The
              service is not directed at children. We do not knowingly collect
              personal information from anyone under 18. If you believe a
              child has provided personal information to us, please contact{" "}
              <a
                href={`mailto:${CONTACT_EMAIL}`}
                className="text-brand-harbour hover:text-brand-navy underline-offset-2 hover:underline"
              >
                {CONTACT_EMAIL}
              </a>{" "}
              and we will delete the information.
            </p>
          </section>

          <section id="account-deletion">
            <h2 className="font-[family-name:var(--font-landing-display)] text-lg font-semibold tracking-tight text-brand-navy mb-3">
              6d. Account deletion
            </h2>
            <p>
              You can delete your RestoreAssist account at any time from{" "}
              <strong>Settings → Account → Delete account</strong> inside the
              app, or by emailing{" "}
              <a
                href={`mailto:${CONTACT_EMAIL}?subject=Account%20deletion%20request`}
                className="text-brand-harbour hover:text-brand-navy underline-offset-2 hover:underline"
              >
                {CONTACT_EMAIL}
              </a>{" "}
              with the subject line &ldquo;Account deletion request&rdquo;.
              Deletion requests submitted by email are completed within 30
              days. Records that we are legally required to retain (see
              section 5) will be quarantined from active access and destroyed
              once their statutory retention period expires.
            </p>
          </section>

          <section>
            <h2 className="font-[family-name:var(--font-landing-display)] text-lg font-semibold tracking-tight text-brand-navy mb-3">
              7. Your rights under Australian privacy law
            </h2>
            <p>
              Under the Privacy Act 1988 (Cth) and the Australian Privacy
              Principles, you have the right to:
            </p>
            <ul className="list-disc pl-5 mt-2 space-y-1">
              <li>Access the personal information we hold about you</li>
              <li>Request correction of inaccurate information</li>
              <li>Request deletion of your account and associated data</li>
              <li>Make a complaint about how we handle your information</li>
            </ul>
            <p className="mt-3">
              To exercise any of these rights, contact{" "}
              <a
                href={`mailto:${CONTACT_EMAIL}`}
                className="text-brand-harbour hover:text-brand-navy underline-offset-2 hover:underline"
              >
                {CONTACT_EMAIL}
              </a>
              . We will respond within 30 days.
            </p>
          </section>

          <section>
            <h2 className="font-[family-name:var(--font-landing-display)] text-lg font-semibold tracking-tight text-brand-navy mb-3">
              8. Cookies
            </h2>
            <p>
              We use essential cookies to maintain your login session and
              application preferences. We do not use third-party advertising or
              tracking cookies. You can disable cookies in your browser
              settings, though this may affect the functionality of the web
              application.
            </p>
            <p>
              If you allow marketing cookies, we can link a campaign to your
              signup. We remember your choice for 90 days. The optional
              first-party cookie stores campaign tags, the referring website
              and the time for up to 90 days. On selected public pages we also
              record which page you opted in on. We may recognise Google or
              Meta as the source from an ad click ID without storing that ID.
              Withdraw consent
              under Marketing cookies below to remove it from this browser.
              This stops future campaign attribution. It does not erase campaign
              details already saved with a previous signup.
            </p>
          </section>

          <section>
            <h2 className="font-[family-name:var(--font-landing-display)] text-lg font-semibold tracking-tight text-brand-navy mb-3">
              9. Changes to this policy
            </h2>
            <p>
              We may update this policy from time to time. We will notify you of
              material changes via email or a prominent notice in the
              application. Continued use of RestoreAssist after the effective
              date of a revised policy constitutes your acceptance of the
              changes.
            </p>
          </section>

          <section>
            <h2 className="font-[family-name:var(--font-landing-display)] text-lg font-semibold tracking-tight text-brand-navy mb-3">
              10. Contact
            </h2>
            <p>
              For privacy enquiries or complaints:{" "}
              <a
                href={`mailto:${CONTACT_EMAIL}`}
                className="text-brand-harbour hover:text-brand-navy underline-offset-2 hover:underline"
              >
                {CONTACT_EMAIL}
              </a>
            </p>
            <p className="mt-2 text-xs text-slate-600">
              Restore Assist by Unite-Group Nexus Pty Ltd | Australia | ABN 95
              691 477 844
            </p>
            <p className="mt-1 text-xs text-slate-600">
              Postal address: {BUSINESS_ADDRESS}
            </p>
          </section>
        </div>
      </div>
      </div>
    </MarketingShell>
  );
}
