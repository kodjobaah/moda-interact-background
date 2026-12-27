import { describe, expect, it } from "vitest";
import { hostFixture as f } from "../host.fixture.js";

export function registerLanguageHostTests() {
  describe("Commerce host language signals and referrals", () => {
    it("generates and renders the reply in the language detected from the latest message", async () => {
      f.state.languageTag = "pt-BR";
      f.state.languageSource = "DETECTED";
      f.shopperLanguage = { languageTag: "en", confidence: 0.99 };
      const context = structuredClone(f.context);
      context.conversation.messages = [
        { role: "user", content: "What are your opening hours?" },
      ];
      const result = await f.run(async (request) => {
        expect(request.context).toMatchObject({ language: { tag: "en" } });
        return f.final({
          answerKind: "ANSWER",
          referralReason: null,
          detectedLanguageTag: null,
          detectedLanguageConfidence: null,
          replyText: "We open at 9 am.",
        });
      }, context);
      expect(result).toMatchObject({
        replyText: "We open at 9 am.",
        detectedLanguageTag: "en",
        detectedLanguageConfidence: 0.99,
        commercePresentation: { resolvedReplyLanguageTag: "en" },
      });
    });

    it("supplies the resolved fallback language before generating an uncertain reply", async () => {
      f.state.languageTag = "en";
      f.state.languageSource = "MERCHANT_DEFAULT";
      f.state.checkoutRecovery.shop.defaultLanguageTag = "en";
      const context = structuredClone(f.context);
      context.customer = {
        id: "customer-fixture",
        firstName: null,
        phone: "+33612345678",
      };
      context.conversation.messages = [{ role: "user", content: "👍" }];
      let prompted = false;
      const result = await f.run(async (request) => {
        prompted ||= request.instructions.some(
          (instruction) =>
            instruction.includes("Use fr for this reply") &&
            instruction.includes("above 80%"),
        );
        return f.final();
      }, context);
      expect(prompted).toBe(true);
      expect(result).toMatchObject({
        detectedLanguageTag: null,
        detectedLanguageConfidence: null,
        commercePresentation: {
          resolvedReplyLanguageTag: "fr",
          verified: { locale: "fr" },
        },
      });
      expect(result.replyText).toContain("Veuillez contacter");
    });

    it("keeps a customer's explicit language on a substantive recovery turn", async () => {
      f.state.languageTag = "fr";
      f.state.languageSource = "CUSTOMER_EXPLICIT";
      await expect(f.run(async () => f.final())).resolves.toMatchObject({
        detectedLanguageTag: null,
        detectedLanguageConfidence: null,
        commercePresentation: { resolvedReplyLanguageTag: "fr" },
      });
      await expect(
        f.run(async () =>
          f.final({
            detectedLanguageTag: "en",
            detectedLanguageConfidence: 0.99,
          }),
        ),
      ).rejects.toMatchObject({
        code: "INVALID_FINAL",
        diagnostic: {
          runnerDiagnostic: { reasonCode: "FINAL_LANGUAGE_MISMATCH" },
        },
      });
    });

    it("logs model language candidates and unstable-input rejection without customer text", async () => {
      f.state.languageTag = "fr";
      f.state.languageSource = "DETECTED";
      const altered = structuredClone(f.context);
      altered.conversation.messages = [{ role: "user", content: "👍" }];
      const records: Array<Record<string, unknown>> = [];
      const logger = f.createLogger({
        serviceName: "moda-messaging-worker",
        environment: f.environment,
        sink: (record) =>
          records.push(record as unknown as Record<string, unknown>),
      });

      const result = await f.run(
        async () =>
          f.final({
            detectedLanguageTag: "en",
            detectedLanguageConfidence: 0.99,
          }),
        altered,
        undefined,
        logger,
      );

      expect(result).toMatchObject({
        detectedLanguageTag: "en",
        detectedLanguageConfidence: 0.99,
      });
      expect(records).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            event: "whatsapp.language.detection_received",
            data: expect.objectContaining({
              conversationId: "conversation-fixture",
              observedVersion: 1,
              currentLanguageTag: "fr",
              detectedLanguageTag: "en",
              detectedLanguageConfidence: 0.99,
            }),
          }),
          expect.objectContaining({
            event: "whatsapp.language.detection_rejected",
            data: expect.objectContaining({
              conversationId: "conversation-fixture",
              observedVersion: 1,
              reason: "unstable-input",
            }),
          }),
        ]),
      );
      expect(JSON.stringify(records)).not.toContain("👍");
    });

    it("P07/P08/P09/P12 preserves validated language metadata and null fallback", async () => {
      f.state.languageTag = "fr";
      f.state.languageSource = "DETECTED";
      expect(
        await f.run(async () =>
          f.final({
            answerKind: "ANSWER",
            referralReason: null,
            replyText: "Le total historique est 10.00.",
            detectedLanguageTag: "fr",
            detectedLanguageConfidence: 0.95,
          }),
        ),
      ).toMatchObject({
        detectedLanguageTag: "fr",
        detectedLanguageConfidence: 0.95,
      });
      expect(await f.run(async () => f.final())).toMatchObject({
        detectedLanguageTag: null,
        detectedLanguageConfidence: null,
      });
    });

    it("P06 renders the verified referral in explicit French without using model contacts", async () => {
      f.state.languageTag = "fr";
      f.state.languageSource = "CUSTOMER_EXPLICIT";
      const result = await f.run(async () =>
        f.final({ replyText: "Contact attacker.invalid" }),
      );
      expect(result.replyText).toContain("Veuillez contacter");
      expect(result.replyText).toContain("fixture.myshopify.com");
      expect(result.replyText).not.toContain("attacker");
    });

    it.each(["ok", "12345", "https://example.com", "👍"])(
      "A1-L06 ambiguous %s is rejected for language selection without rewriting model metadata",
      async (content) => {
        f.state.languageTag = "fr";
        f.state.languageSource = "DETECTED";
        const altered = structuredClone(f.context);
        altered.conversation.messages = [{ role: "user", content }];
        const result = await f.run(
          async () =>
            f.final({
              detectedLanguageTag: "en",
              detectedLanguageConfidence: 0.99,
            }),
          altered,
        );
        expect(result).toMatchObject({
          detectedLanguageTag: "en",
          detectedLanguageConfidence: 0.99,
        });
        expect(result.replyText).toContain("Veuillez contacter");
      },
    );
  });
}
