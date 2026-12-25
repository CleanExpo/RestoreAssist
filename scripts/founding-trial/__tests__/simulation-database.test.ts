import type { PrismaClient } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { assertEmpty, assertSimulationUrl, wholeNumber } from "../simulation-database";

describe("the simulation's database", () => {
  it("must be local, named for it, and reached by nothing but its address", () => {
    for (const url of [
      "postgresql://u:p@localhost:5432/ft_sim",
      "postgresql://u:p@127.0.0.1:5432/ft_sim3?schema=public",
    ]) {
      expect(() => assertSimulationUrl(url)).not.toThrow();
    }
    for (const url of [
      undefined,
      "not a url",
      "postgresql://u:p@db.example.test:5432/ft_sim",
      "postgresql://u:p@localhost:5432/ft_sim?host=db.example.test",
      "postgresql://u:p@localhost:5432/ft_sim?hostaddr=203.0.113.9",
      "postgresql://u:p@localhost:5432/restoreassist",
      "postgresql://u:p@localhost:5432/simple_restoration",
    ]) {
      expect(() => assertSimulationUrl(url), String(url)).toThrow("Simulation refused");
    }
  });

  it("must hold nothing, because the simulation works on whatever it finds", async () => {
    const db = (feedback: number) => {
      const table = (n: number) => ({ count: async () => n });
      return {
        user: table(0),
        organization: table(0),
        foundingTrialEnrolment: table(0),
        feedback: table(feedback),
        outboundEmailDelivery: table(0),
      } as unknown as PrismaClient;
    };
    await expect(assertEmpty(db(0))).resolves.toBeUndefined();
    await expect(assertEmpty(db(1))).rejects.toThrow("already holds records");
  });

  it("takes only whole numbers of businesses", () => {
    expect(wholeNumber(undefined, 1000, 1)).toBe(1000);
    expect(wholeNumber("250", 1000, 1)).toBe(250);
    for (const bad of ["0", "-1", "2.5", "many", ""]) expect(() => wholeNumber(bad, 1000, 1)).toThrow();
  });
});
