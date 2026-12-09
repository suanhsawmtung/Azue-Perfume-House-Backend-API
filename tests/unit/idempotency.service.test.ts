import { IdempotencyScope } from "@prisma/client";
import {
  hashIdempotencyPayload,
} from "../../src/services/idempotency/idempotency.service";

describe("idempotency foundation", () => {
  it("hashes logically equivalent object payloads identically", () => {
    expect(hashIdempotencyPayload({ b: 2, a: 1 })).toBe(
      hashIdempotencyPayload({ a: 1, b: 2 }),
    );
  });

  it("keeps operation scopes explicit", () => {
    expect(IdempotencyScope.ORDER_CREATE).toBe("ORDER_CREATE");
    expect(IdempotencyScope.PAYMENT_SUBMISSION).toBe("PAYMENT_SUBMISSION");
  });
});
