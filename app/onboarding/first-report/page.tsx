import { redirect } from "next/navigation";
import { getServerSession } from "next-auth";
import Link from "next/link";

import { authOptions } from "@/lib/auth";
import { firstReportSteps } from "@/lib/onboarding/first-report-steps";
import { prisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Create your first report",
  robots: { index: false, follow: false },
};

export default async function FirstReportPage() {
  const session = await getServerSession(authOptions);
  if (!session?.user?.id) {
    redirect("/login?callbackUrl=/onboarding/first-report");
  }

  const sample = await prisma.report.findFirst({
    where: { userId: session.user.id, isSample: true },
    select: { id: true, title: true },
  });
  const steps = firstReportSteps(sample);

  return (
    <main className="mx-auto max-w-xl px-4 py-16">
      <p className="text-sm font-medium text-brand-harbour">Step 1 of your trial</p>
      <h1 className="mt-2 text-3xl font-semibold tracking-tight text-brand-navy">
        Create your first report
      </h1>
      <p className="mt-3 text-base leading-relaxed text-slate-600">
        Three steps. The sample water-damage job is used when your workspace already has one.
      </p>
      <ol className="mt-8 space-y-4">
        {steps.map((step, index) => (
          <li
            key={step.title}
            className="rounded-2xl border border-slate-200 bg-white p-5"
          >
            <p className="text-sm font-medium text-slate-500">{index + 1}</p>
            <h2 className="mt-1 text-lg font-semibold text-brand-navy">{step.title}</h2>
            <p className="mt-2 text-sm leading-relaxed text-slate-600">{step.body}</p>
            <Link
              href={step.href}
              className="mt-3 inline-block text-sm font-medium text-brand-harbour underline"
            >
              {step.hrefLabel}
            </Link>
          </li>
        ))}
      </ol>
      <p className="mt-8 text-sm text-slate-600">
        <Link href="/dashboard/onboarding?welcome=1" className="font-medium text-brand-harbour underline">
          See the rest of your setup checklist
        </Link>
      </p>
    </main>
  );
}
