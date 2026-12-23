import { Prisma } from "@prisma/client";

export const safeUserSelect = {
  firstName: true,
  lastName: true,
  username: true,
  email: true,
} satisfies Prisma.UserSelect;

export const safeUserWithIdSelect = {
  id: true,
  ...safeUserSelect,
} satisfies Prisma.UserSelect;

export type SafeUser = {
  id: number;
  firstName: string | null;
  lastName: string | null;
  username: string;
  email: string;
};