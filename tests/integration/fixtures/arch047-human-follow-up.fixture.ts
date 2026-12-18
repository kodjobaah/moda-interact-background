import type { FinalTemplateIdentity } from "../../../src/services/recovery-template-integration/final-template-registration.service.js";
import { humanDispatchFixture } from "./recovery-human-dispatch.fixture.js";
import { createRecoveryIdempotencyKey } from "@modainteract/moda-interact-shared/billing";
import { RecoveryAllowanceService } from "../../../src/services/recovery-allowance/renewal.service.js";
import { OutboundSendFenceService } from "../../../src/services/recovery-conversation/outbound-send-fence.service.js";
import {
  followUpTemplateParameters,
  seedApprovedFollowUpRegistration,
  followUpCheckoutUrl,
} from "./approved-follow-up-registration.fixture.js";

export { followUpTemplateParameters } from "./approved-follow-up-registration.fixture.js";

/** Real PostgreSQL fixture for BG007's immutable Moda-authored Follow-up
 * registration. It is intentionally shared by the final fence and failure/
 * recovery suites; each test owns a distinct template identity within the disposable WABA. */
export async function approvedMerchantFollowUpFixture(label: string) {
  // The ARCH-040 general fixture uses a fictitious 555 number for transport tests.
  // BG007 exercises real STOP phone matching, so use a valid E.164 recipient.
  // Existing ARCH-040 tests retain their original recipient.
  const f = await humanDispatchFixture(label, {
    recipient: "447400123456",
    pooledSender: true,
  });
  const registration = await seedApprovedFollowUpRegistration({
    db: f.db,
    shopId: f.shopId,
    recoveryId: f.recoveryId,
    senderWabaId: f.provider.getProviderAccountId(),
  });
  const { identity } = registration;
  // The historical BG007 billing mock only returned a sourceKey. The current
  // final fence needs a real, exact FOLLOW_UP reservation attached to a PENDING
  // allowance block. Seed the original committed credit and use the production
  // allowance begin/attach services; no billing policy or provider call is mocked
  // inside the final SQL fence. Negative scenarios can still override admission.
  const allowances = new RecoveryAllowanceService(f.db);
  async function reserveFollowUp(attemptId: string) {
    const sourceKey = createRecoveryIdempotencyKey(
      f.shopId,
      `recovery-outreach:${attemptId}`,
    );
    const prior = await f.db.usageReservation.findUnique({
      where: { sourceKey },
    });
    if (prior) {
      const block = await f.db.conversationAllowanceBlock.findFirst({
        where: {
          conversationId: f.conversationId,
          creditReservationId: prior.id,
          fundingKind: "FOLLOW_UP",
          state: "PENDING",
        },
      });
      if (
        !block ||
        prior.shopId !== f.shopId ||
        prior.status !== "RESERVED" ||
        !prior.counterId
      ) {
        throw new Error("Fixture follow-up funding evidence mismatch");
      }
      return { sourceKey, counterId: prior.counterId, reservationId: prior.id };
    }
    const original = await f.db.recoveryOutreachAttempt.findUniqueOrThrow({
      where: {
        checkoutRecoveryId_sequence: {
          checkoutRecoveryId: f.recoveryId,
          sequence: 1,
        },
      },
    });
    const originalKey = createRecoveryIdempotencyKey(
      f.shopId,
      `recovery-outreach:${original.id}`,
    );
    const counterId = await f.db.$transaction(async (tx) => {
      const counter = await tx.shopEntitlementCounter.create({
        data: {
          shopId: f.shopId,
          counter: "LIFETIME_FREE_RECOVERY_CREDITS",
          grantedQuantity: 2,
          committedQuantity: 1,
        },
      });
      const reservation = await tx.usageReservation.create({
        data: {
          shopId: f.shopId,
          counterId: counter.id,
          sourceKey: originalKey,
          quantity: 1,
          status: "COMMITTED",
        },
      });
      const usage = await tx.usageEvent.create({
        data: {
          shopId: f.shopId,
          provider: "SHOPIFY",
          metric: "RECOVERY_CONVERSATION",
          quantity: 1,
          sourceType: "FREE_RECOVERY_RESERVATION",
          sourceId: reservation.id,
          idempotencyKey: createRecoveryIdempotencyKey(f.shopId, originalKey),
        },
      });
      await tx.usageReservation.update({
        where: { id: reservation.id },
        data: { committedUsageEventId: usage.id },
      });
      if (!original.outboundMessageId)
        throw new Error("Fixture original outreach receipt missing");
      await tx.usageEvent.create({
        data: {
          shopId: f.shopId,
          provider: "SHOPIFY",
          metric: "OUTBOUND_AUTOMATED_MESSAGE",
          quantity: 1,
          sourceType: "OUTBOUND_AUTOMATED_MESSAGE",
          sourceId: original.outboundMessageId,
          idempotencyKey: `recovery-outreach:${original.id}`,
        },
      });
      return counter.id;
    });
    const intent = await allowances.beginFollowUp({
      shopId: f.shopId,
      recoveryId: f.recoveryId,
      attemptId,
      limits: { outboundHardLimit: 20, terminalMessageReservedSlots: 1 },
    });
    const reserved = await f.db.$transaction(async (tx) => {
      await tx.shopEntitlementCounter.update({
        where: { id: counterId },
        data: { reservedQuantity: { increment: 1 } },
      });
      return tx.usageReservation.create({
        data: {
          shopId: f.shopId,
          counterId,
          sourceKey,
          quantity: 1,
          status: "RESERVED",
        },
      });
    });
    await allowances.attachFollowUp(intent, sourceKey);
    return { sourceKey, counterId, reservationId: reserved.id };
  }
  f.billing.admitAndRevalidate.mockImplementation(async (input) => {
    const { sourceKey } = await reserveFollowUp(input.sequenceTwoAttemptId);
    return { kind: "admitted", admission: { sourceKey } };
  });

  async function cleanup() {
    try {
      await registration.cleanup();
    } finally {
      await f.close();
    }
  }
  return {
    f,
    identity,
    registrationId: registration.registrationId,
    reserveFollowUp,
    dispatcher() {
      return f.dispatcher(undefined, undefined, undefined, undefined, {
        fence: new OutboundSendFenceService(f.db, async () => null),
        followUpTemplates: {
          resolve: async () => preparedFollowUp(identity),
        } as never,
      });
    },
    cleanup,
  };
}

/** Run the real command, sequence-two claim, and BG006 SQL fence together.
 * BG001 preparation itself is tested separately; this adapter supplies its
 * completed immutable payload without allowing merchant-authored parameters.
 */
export function preparedFollowUp(identity: FinalTemplateIdentity) {
  const parameters = followUpTemplateParameters();
  return {
    kind: "prepared" as const,
    prepared: { purpose: "FOLLOW_UP_NO_OFFER" },
    send: {
      templateName: identity.providerTemplateName,
      languageCode: identity.providerLanguageCode,
      textHeader: parameters.header[0]!,
      bodyParameters: parameters.body,
      dynamicUrlButton: {
        index: 0,
        text: encodeURIComponent(followUpCheckoutUrl),
      },
      recoveryPromise: { kind: "NO_OFFER" as const },
      templateRegistration: identity,
    },
  };
}
