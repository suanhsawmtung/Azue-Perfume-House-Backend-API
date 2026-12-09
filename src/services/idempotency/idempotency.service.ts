import { createHash } from "node:crypto";
import { IdempotencyScope, IdempotencyStatus, Prisma } from "@prisma/client";

export type IdempotencyInput = {
  key: string;
  scope: IdempotencyScope;
  userId?: number;
  requestPayload: unknown;
};

const canonicalize = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, nested]) => [key, canonicalize(nested)]),
    );
  }
  return value;
};

export const hashIdempotencyPayload = (payload: unknown) =>
  createHash("sha256").update(JSON.stringify(canonicalize(payload))).digest("hex");

export const createIdempotencyRecord = async (
  tx: Prisma.TransactionClient,
  input: IdempotencyInput,
) => tx.idempotencyKey.create({
  data: {
    key: input.key,
    scope: input.scope,
    userId: input.userId ?? null,
    requestHash: hashIdempotencyPayload(input.requestPayload),
  },
});

export const findIdempotencyRecord = async (
  tx: Prisma.TransactionClient,
  key: string,
  scope: IdempotencyScope,
) => tx.idempotencyKey.findUnique({ where: { scope_key: { scope, key } } });

export const completeIdempotencyRecord = async (
  tx: Prisma.TransactionClient,
  id: number,
  resource: { resourceType: string; resourceId: number; resourceCode?: string; responseJson?: Prisma.InputJsonValue },
) => {
  const data: Prisma.IdempotencyKeyUpdateInput = {
    status: IdempotencyStatus.COMPLETED,
    resourceType: resource.resourceType,
    resourceId: resource.resourceId,
    resourceCode: resource.resourceCode ?? null,
  };
  if (resource.responseJson !== undefined) data.responseJson = resource.responseJson;
  return tx.idempotencyKey.update({ where: { id }, data });
};
