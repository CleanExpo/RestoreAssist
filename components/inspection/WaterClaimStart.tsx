interface WaterClaimStartProps {
  incident: string;
  onIncidentChange: (value: string) => void;
  disabled?: boolean;
}

/** The water claim starts with the existing, saved incident field, not a copied job. */
export default function WaterClaimStart({
  incident,
  onIncidentChange,
  disabled,
}: WaterClaimStartProps) {
  return (
    <section
      aria-labelledby="water-claim-start"
      className="space-y-4 rounded-lg border border-border bg-card p-4 text-card-foreground sm:p-6"
    >
      <div>
        <h3 id="water-claim-start" className="text-lg font-semibold">
          Start the water claim
        </h3>
        <p className="mt-1 text-sm text-muted-foreground">
          Confirm the client, unit and address below. Record reported facts,
          what you saw and what still needs checking as separate facts.
        </p>
      </div>
      <div>
        <label htmlFor="water-claim-incident" className="block text-sm font-medium">
          Incident and first attendance
        </label>
        <p id="water-claim-incident-help" className="mt-1 text-sm text-muted-foreground">
          Note who reported the source, when it happened, what you saw on arrival
          and what you did to make the site safe. Leave unknowns unconfirmed.
        </p>
        <textarea
          id="water-claim-incident"
          aria-describedby="water-claim-incident-help"
          rows={4}
          disabled={disabled}
          value={incident}
          onChange={(event) => onIncidentChange(event.target.value)}
          className="mt-2 w-full rounded-md border border-input bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
      </div>
      <dl className="grid gap-3 text-sm lg:grid-cols-3">
        <div>
          <dt className="font-semibold">
            <a href="#nir-affected-areas" className="underline underline-offset-4">Report evidence</a>
          </dt>
          <dd className="mt-1 text-muted-foreground">
            Map affected rooms and materials. Link photos and readings to their
            locations. Label estimates and areas you could not inspect.
          </dd>
        </div>
        <div>
          <dt className="font-semibold">Restoration scope</dt>
          <dd className="mt-1 text-muted-foreground">
            Separate make-safe work from lift-out and structural drying. Record
            who approved each stage. Put reinstatement and trade work under
            work by others unless separately engaged.
          </dd>
        </div>
        <div>
          <dt className="font-semibold">Office estimate review</dt>
          <dd className="mt-1 text-muted-foreground">
            Record equipment placement, swaps and removal times. The office
            verifies quantities, current approved rates and GST before release.
            Leave unknown charges pending.
          </dd>
        </div>
      </dl>
    </section>
  );
}
