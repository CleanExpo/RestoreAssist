# The improvement loop

## 1. The loop

1. Walk through a job as the owner, office staff, technician, homeowner and assessor. Record where each person gets stuck and what they were trying to do.
2. Compare the same task in competing products. Note what helps someone finish it, such as a way to retry without re-entering details.
3. Write a scenario for one failure. Describe the outcome the person needs at each step.
4. Reproduce the failure, fix it and run the same check again.
5. Keep the passing scenario as a regression so the next change cannot silently undo the fix.

## 2. Capability and regression suites

The **capability suite** holds hard tasks that expose known gaps. A low pass rate is expected. Use the failures to decide what to improve next.

The **regression suite** protects behaviour we have proved works. Aim for a pass rate near 100%. A failed regression blocks the merge. Graduate a capability scenario only when a check demonstrates the fix.

Prefer deterministic graders. For example, count the saved readings and compare their locations with the inputs. If a result needs judgement, such as whether an invitation makes sense to a homeowner, give an isolated LLM judge the task, the result and a clear rubric. Keep the agent’s reasoning out of the judge’s context.

See [Demystifying evals for AI agents](https://www.anthropic.com/engineering/demystifying-evals-for-ai-agents) (09/01/2026) for suite design and [How we built our multi-agent research system](https://www.anthropic.com/research/multi-agent-research-system) (13/06/2025) for grading outcomes against a rubric.

## 3. How a failure becomes a scenario

1. Record the walkthrough filename and numbered finding in `sourceFinding`. Reproduce the problem with synthetic job details.
2. Create `data/content/scenarios/<id>.json` using `lib/scenarios/schema.ts`. Choose a unique kebab-case ID and set `status` to `capability`.
3. Write three to five steps. Pair each `action` with an observable `expected` result after the fix. For an offline reading, check that it stays visible while waiting and appears exactly once after synchronisation.
4. Run `lib/scenarios/__tests__/scenarios.test.ts` to check the library’s structure and coverage. This test does not exercise the journeys.
5. Add a check that fails on the original behaviour. For an example, see `app/api/inspections/__tests__/indooroopilly.golden.integration.test.ts`, which replays a stale form save and checks that both moisture readings survive.
6. Run the check after the fix. Set `status` to `regression` only when the check proves the scenario passes. Keep the check in the merge suite.

[Best practices for Claude Code](https://code.claude.com/docs/en/best-practices) explains how to give an agent a way to verify its work.

## 4. Part 1 (this PR) and what comes next

- **Part 1** adds the scenario library and fixes the harness path. `lib/ai/evaluation-harness.ts` now loads `data/content/training/scope-examples.json` through the `@/content` alias.
- **Part 2** will expand the golden set and add a nightly evaluation workflow that writes results to the existing `EvaluationRun` table.
- **Part 3** will run persona walkthroughs in CI with a seeded test account.
- **Part 4** will add technician practice mode.

Edition-aware scoring is pending the S500 PR.
