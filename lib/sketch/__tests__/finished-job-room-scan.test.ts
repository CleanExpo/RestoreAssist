/** RA-7968 - a finished job must never write off a room scan's receipt. */
import { afterEach, beforeEach, expect, it } from "vitest";
import { finishedJob, json, otherLocked } from "@/lib/__tests__/helpers/finished-job-queues";
import {
  __setRoomPlanCustodyStoreForTests,
  createMemoryRoomPlanCustodyStore,
  enqueueRoomPlanCapture,
  flushRoomPlanServerReceipts,
  getRoomPlanCapture,
} from "../roomplan-custody-queue";

beforeEach(() => __setRoomPlanCustodyStoreForTests(createMemoryRoomPlanCustodyStore()));
afterEach(() => __setRoomPlanCustodyStoreForTests(null));

const scan = () =>
  enqueueRoomPlanCapture({ inspectionId: "done", floorNumber: 0, capturedRoom: { rooms: [] } });

it("[room-scan-queue] keeps a refused scan waiting and sends it after a reopen", async () => {
  const { id } = await scan();
  expect(await flushRoomPlanServerReceipts("done", async () => finishedJob())).toEqual({
    sent: 0,
    rejected: [],
  });
  expect((await getRoomPlanCapture(id))?.serverReceipt).toBe("pending");
  await flushRoomPlanServerReceipts("done", async () => json({}, 201));
  expect((await getRoomPlanCapture(id))?.serverReceipt).toBe("sent");
});

it("[room-scan-queue] still rejects another locked answer", async () => {
  const { id } = await scan();
  await flushRoomPlanServerReceipts("done", async () => otherLocked());
  expect((await getRoomPlanCapture(id))?.serverReceipt).toBe("rejected");
});
