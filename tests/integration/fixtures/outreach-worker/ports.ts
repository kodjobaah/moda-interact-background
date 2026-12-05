import type { PrismaClient } from "@prisma/client";
import { expect, vi } from "vitest";
import { moderationAssessmentService } from "../../../../src/services/conversation-moderation/moderation-assessment.service.js";
import { whatsAppService } from "../../../../src/services/whatsapp.service.js";
import {
  RecoveryTemplatePreparer,
  recoveryTemplatePreparer,
} from "../../../../src/services/recovery-template-preparation/recovery-template-preparer.service.js";
import { PrismaRecoveryTemplateRepository } from "../../../../src/services/recovery-template-preparation/recovery-template-repository.js";
import type { PreparedRecoveryTemplate } from "../../../../src/services/recovery-template-preparation/recovery-template.types.js";
import { currentCommonReferenceMatches } from "../../../../src/services/recovery-multipart/common-layout.js";
import {
  createMediaFixture,
  type MediaFault,
} from "../outreach-composite/media.js";
import { publicOrigin } from "../outreach-composite/catalogue.js";
import {
  expectCredits,
  lifecycleModeration,
  type LifecycleCheckout,
} from "../outreach-lifecycle/authority.js";
import type { FollowUpWorkerHarness } from "./harness.js";

/** The worker still calls the real automated template coordinator, claim,
 * admission, SQL fence and finalizer. Swap only network/media dependencies at
 * the preparer boundary and run the actual persisted moderation assessor. */
export function installFollowUpWorkerPorts(input: {
  db: PrismaClient;
  h: FollowUpWorkerHarness;
  f: LifecycleCheckout;
  fault: MediaFault;
  afterAllowedModeration?: () => Promise<void>;
  expectedReservedBeforePrepare?: number;
}) {
  const { db, h, f, fault } = input;
  const moderation = lifecycleModeration(db);
  const preparations: {
    attemptId: string;
    prepared: PreparedRecoveryTemplate;
  }[] = [];
  const assessments: string[] = [];
  const spies: Array<{ mockRestore(): void }> = [];
  const restore = () => {
    for (const spy of spies.reverse()) spy.mockRestore();
  };
  try {
    spies.push(
      vi
        .spyOn(whatsAppService, "sendWhatsAppTemplate")
        .mockImplementation(async (request) => {
          // No unmatched or real Graph API calls may leave this worker test.
          expect(request.to).toBe(f.attempt.recipient);
          expect(preparations).toHaveLength(1);
          expect(request.templateName).toBe(
            preparations[0]!.prepared.providerTemplateName,
          );
          return h.provider.provider.sendWhatsAppTemplate(request);
        }),
    );
    spies.push(
      vi
        .spyOn(whatsAppService, "sendWhatsAppText")
        .mockImplementation(async () => {
          throw new Error("Unexpected free-form send in follow-up worker test");
        }),
    );
    spies.push(
      vi
        .spyOn(whatsAppService, "sendWhatsAppImage")
        .mockImplementation(async () => {
          throw new Error("Unexpected image send in follow-up worker test");
        }),
    );
    spies.push(
      vi
        .spyOn(recoveryTemplatePreparer, "prepare")
        .mockImplementation(async (request) => {
          expect(request.shopId).toBe(f.shop.id);
          expect(request.stage).toBe("FOLLOW_UP");
          const attempt = await db.recoveryOutreachAttempt.findUniqueOrThrow({
            where: {
              checkoutRecoveryId_sequence: {
                checkoutRecoveryId: f.recovery.id,
                sequence: 2,
              },
            },
          });
          expect(attempt).toMatchObject({
            status: "PENDING",
            initiatedBy: "AUTOMATION",
            initiationKey: `scheduled-no-response:${f.recovery.id}`,
            outboundMessageId: null,
          });
          expect(attempt.claimedAt).not.toBeNull();
          expect(request.productImage).toMatchObject({
            shopId: f.shop.id,
            checkoutRecoveryId: f.recovery.id,
            generation: f.recovery.generation,
            productId: f.request.productImage!.productId,
            variantId: f.request.productImage!.variantId,
            outreachAttemptId: attempt.id,
          });
          // The coordinator does not set the stage on the product request itself;
          // the real preparer sets it when selecting the frozen binding.
          if (!request.productImage)
            throw new Error(
              "Worker did not bind the claimed attempt to media preparation",
            );
          await expectCredits(
            db,
            f.shop.id,
            input.expectedReservedBeforePrepare ?? 0,
            1,
          );
          const media = await createMediaFixture(
            db,
            { ...request.productImage, stage: "FOLLOW_UP" },
            fault,
          );
          const preparer = new RecoveryTemplatePreparer(
            new PrismaRecoveryTemplateRepository(db),
            async () => h.accountId,
            async () => null,
            [new URL(publicOrigin).hostname],
            () => new Date(),
            media.logger,
            () => media.resolver,
            (ref) =>
              db.$transaction((tx) => currentCommonReferenceMatches(tx, ref)),
            media.prepare,
          );
          const result = await preparer.prepare(request);
          if (result.outcome !== "prepared")
            throw new Error(`Worker preparation refused: ${result.reason}`);
          expect(result.purpose).toBe("FOLLOW_UP_NO_OFFER");
          if (fault === "none") {
            expect(result.outreachComposite?.image.provenance).toMatchObject({
              shopId: f.shop.id,
              checkoutRecoveryId: f.recovery.id,
              outreachAttemptId: attempt.id,
              stage: "FOLLOW_UP",
              platform: f.shop.platform,
              logo: null,
            });
          } else {
            expect(result.outreachComposite).toBeUndefined();
            expect(media.logger.warn).toHaveBeenCalledWith(
              "recovery.outreach.composite_omitted",
              expect.objectContaining({ reason: "PRODUCT_IMAGE_UNAVAILABLE" }),
            );
          }
          preparations.push({ attemptId: attempt.id, prepared: result });
          return result;
        }),
    );
    spies.push(
      vi
        .spyOn(moderationAssessmentService, "assessText")
        .mockImplementation(async (request) => {
          expect(request.shopId).toBe(f.shop.id);
          expect(request.conversationId).toBe(f.conversation.id);
          expect(request.subject.kind).toBe("AUTOMATION_MESSAGE");
          expect(preparations).toHaveLength(1);
          const result = await moderation.assessText(request);
          expect(result.kind).toBe("allow");
          if (request.subject.kind !== "AUTOMATION_MESSAGE")
            throw new Error("Expected outbound automation moderation");
          await expectCredits(db, f.shop.id, 1, 1);
          assessments.push(request.subject.messageId);
          expect(assessments).toHaveLength(1);
          await input.afterAllowedModeration?.();
          return result;
        }),
    );
    spies.push(
      vi
        .spyOn(moderationAssessmentService, "requireCurrentAllowance")
        .mockImplementation((request) =>
          moderation.requireCurrentAllowance(request),
        ),
    );
    return { preparations, assessments, restore };
  } catch (error) {
    restore();
    throw error;
  }
}
