# Where the two lanes disagreed

On the final runs: nowhere. All eight rows have the same result from both lanes, on all three devices.

One row changed between lane B's own runs, so it is recorded here.

| Row | Earlier run | Final run | What happened |
|---|---|---|---|
| J10, links that were never issued | FAIL on all devices | PASS on all devices | The signing link answered "Too many requests" instead of "Invalid or expired signing link". |

The signing link allows 20 loads in 15 minutes per address, and both lanes had been opening it from the same machine. That
fits what was seen, but it is not proven: the limit may also count different visitors together. That question is D-12
(UNI-4187). It was not tested on production, because hitting the limit on purpose could block a real client from signing.

The earlier report was replaced by the final one, so `evidence/lane-b/results.json` shows only the final run. Lane B's own
note of the refusal is in `lane-b-verdict.json`, under `missed`.
