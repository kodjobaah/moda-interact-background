import { Prisma } from "@prisma/client";

export class RecoveryReservationConcurrencyConflict extends Error {}

export function isRecoveryReservationUniqueConflict(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  );
}

export function isRecoveryReservationRetryableConflict(
  error: unknown,
): boolean {
  return (
    error instanceof RecoveryReservationConcurrencyConflict ||
    (error instanceof Prisma.PrismaClientKnownRequestError &&
      (error.code === "P2002" || error.code === "P2034"))
  );
}
