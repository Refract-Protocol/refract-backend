import { BadRequestException } from "@nestjs/common";
import { DisputeController } from "./dispute.controller";
import { DisputeService } from "./dispute.service";
import type { DatabaseService } from "../../db/database.service";
import type { MetricsService } from "../../metrics/metrics.service";

const DISPUTE_ID = "3f2504e0-4f89-41d3-9a0c-0305e82c3301";

function build() {
  const db = { query: jest.fn(), getClient: jest.fn() };
  const metrics = { recordOpenDisputes: jest.fn() };
  const service = new DisputeService(db as unknown as DatabaseService, metrics as unknown as MetricsService);
  return { db, service };
}

describe("DisputeService resolution reason", () => {
  it.each(["upheld", "reversed", "withdrawn"] as const)(
    "rejects resolving as %s with an empty or whitespace-only note before any state change",
    async (to) => {
      const { db, service } = build();
      for (const note of [undefined, "", "   ", "\n\t"]) {
        await expect(
          service.transition(DISPUTE_ID, { to, note, replacementDecisionId: "dec-2", actor: "ops" }),
        ).rejects.toBeInstanceOf(BadRequestException);
      }
      expect(db.getClient).not.toHaveBeenCalled();
      expect(db.query).not.toHaveBeenCalled();
    },
  );

  it("does not require a note to move a dispute under review", async () => {
    const { db, service } = build();
    db.getClient.mockRejectedValue(new Error("reached the database"));
    await expect(service.transition(DISPUTE_ID, { to: "under_review", actor: "ops" })).rejects.toThrow(
      "reached the database",
    );
  });

  it("rejects opening a dispute with a blank reason", async () => {
    const { db, service } = build();
    for (const reason of ["", "   "]) {
      await expect(
        service.open({ decisionId: "dec-1", reason, bondReference: "bond-1", actor: "ops" }),
      ).rejects.toBeInstanceOf(BadRequestException);
    }
    expect(db.getClient).not.toHaveBeenCalled();
  });
});

describe("DisputeController resolution reason", () => {
  it.each([undefined, "", "   "])("returns 400 when resolving with note %p", async (note) => {
    const { db, service } = build();
    const controller = new DisputeController(service);
    const err = await controller
      .transition({} as never, DISPUTE_ID, { to: "upheld", note })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BadRequestException);
    expect((err as BadRequestException).getStatus()).toBe(400);
    expect(db.getClient).not.toHaveBeenCalled();
  });
});
