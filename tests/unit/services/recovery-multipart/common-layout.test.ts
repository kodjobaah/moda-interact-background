import { describe, it, expect } from "vitest";
import {
  buildRecoveryMultipartDeliveryPlan,
  digestRecoveryMultipartDeliveryPlan,
  type PreparedWrapper,
  type CommonRecoveryLayoutReference,
} from "@modainteract/moda-interact-shared/commerce/presentation";
import {
  stableJson,
  digest,
} from "../../../../src/services/conversation-wrappers/projection.js";
import {
  commonLayoutVariables,
  renderCommonLayoutBoundaries,
  readCommonLayoutReceipt,
  commonLayoutBody,
  humanCommonLayoutApplicationKey,
  type CommonLayoutReceipt,
} from "../../../../src/services/recovery-multipart/common-layout.js";
import {
  requireFrozenMultipart,
  readFrozenMultipart,
  humanMultipartMessageId,
  sha256,
  type FrozenMultipart,
} from "../../../../src/services/recovery-multipart/frozen.js";
import { parsePreparedEvidence } from "../../../../src/services/recovery-conversation/human-prepared-command.service.js";
const url = "https://store.example/checkouts/trusted";
const prepared: PreparedWrapper = {
  schemaVersion: 1,
  family: "MODA_CONVERSATION_WRAPPER",
  responseSlot: "response.body",
  header: [
    { kind: "text", value: "A custom welcome from " },
    { kind: "variable", name: "shop.name" },
    { kind: "text", value: "\nBrowse " },
    { kind: "variable", name: "shop.websiteUrl" },
  ],
  body: [{ kind: "responseSlot", name: "response.body" }],
  footer: [],
  conditionals: [
    {
      when: "checkout.available",
      tokens: [
        { kind: "text", value: "\n--- your saved basket ---\n" },
        { kind: "variable", name: "checkout.url" },
      ],
    },
  ],
};
function frame(
  body = "  Exact staff text\nhttps://other.example/product\nCheckout-like words remain.  ",
): CommonLayoutReceipt {
  const commonRef: CommonRecoveryLayoutReference = {
    schemaVersion: 1,
    definitionId: "definition",
    sourceHash: digest("source"),
    localeId: "locale",
    languageTag: "en",
    contentHash: digest(stableJson(prepared)),
    prepared,
  };
  const variables = commonLayoutVariables(
    "shop",
    "store.example",
    " Store Name ",
    url,
  )!;
  return {
    schemaVersion: 2,
    kind: "RECOVERY_COMMON_LAYOUT",
    shopId: "shop",
    commonRef,
    variables,
    boundaries: renderCommonLayoutBoundaries(
      commonRef,
      variables,
      body,
      "shop",
      "conversation",
    )!,
  };
}
function source(common = frame()): FrozenMultipart {
  const plan = buildRecoveryMultipartDeliveryPlan({
    checkoutUrl: url,
    checkoutFooter: "FINAL_PART",
    parts: [
      {
        role: "HEADER",
        plan: {
          schemaVersion: 1,
          kind: "TEXT",
          body: common.boundaries.header,
        },
      },
      {
        role: "ANSWER",
        plan: {
          schemaVersion: 1,
          kind: "TEXT",
          body: common.boundaries.body + common.boundaries.footer,
        },
      },
    ],
  });
  return {
    schemaVersion: 1,
    kind: "RECOVERY_MULTIPART_PREPARATION",
    messageId: "message",
    body: commonLayoutBody(common),
    checkoutUrl: url,
    recipient: "447400123456",
    recoveryId: "recovery",
    actor: "AGENT",
    receipt: {
      sourceKind: "MESSAGE",
      sourceId: "message",
      shopId: "shop",
      conversationId: "conversation",
      inboundVersion: 1,
      controlRevision: 2,
      firstPair: null,
    },
    recoveryShopHeader: common,
    policyRef: null,
    command: null,
    sender: { providerAccountId: "account", providerPhoneNumberId: "phone" },
    plan,
    planDigest: digestRecoveryMultipartDeliveryPlan(plan, sha256),
    frozenAt: "2026-11-13T00:00:00.000Z",
    deadlineAt: "2026-11-13T00:02:00.000Z",
  };
}
describe("ARCH075 published9 common layout v2 reader", () => {
  it("honors custom rendered header/footer and exact authored bytes without adding legacy copy", () => {
    const common = frame();
    expect(readCommonLayoutReceipt(common)).toEqual(common);
    expect(commonLayoutBody(common)).toContain(common.boundaries.body);
    expect(common.boundaries.header).toContain(
      "A custom welcome from Store Name",
    );
    expect(common.boundaries.footer).toContain("--- your saved basket ---");
    expect(requireFrozenMultipart(source(common))).toEqual(source(common));
    expect(commonLayoutBody(common)).not.toContain("──────────");
  });
  it("validates a reply that consists of the trusted checkout link", () => {
    const common = frame();
    const boundaries = renderCommonLayoutBoundaries(
      common.commonRef,
      common.variables,
      url,
      common.shopId,
      "conversation",
      { acceptExactAiEnvelope: true },
    );
    expect(boundaries).toEqual({ ...common.boundaries, body: "" });
    if (!boundaries) throw new Error("Missing checkout reply boundaries");
    const linkOnly = { ...common, boundaries };
    expect(readCommonLayoutReceipt(linkOnly)).toEqual(linkOnly);
    expect(commonLayoutBody(linkOnly).split(url)).toHaveLength(2);
  });
  it("uses explicit saved-domain hostname when name is absent/unsafe and rejects unsafe website", () => {
    expect(
      commonLayoutVariables("shop", "store.example", null, url)?.["shop.name"],
    ).toBe("store.example");
    expect(
      commonLayoutVariables("shop", "store.example", "Bad\nName", url)?.[
        "shop.name"
      ],
    ).toBe("store.example");
    expect(
      commonLayoutVariables("shop", "bad.invalid", "Name", url),
    ).toBeNull();
  });
  it.each(["hash", "header", "footer", "body", "vars", "extra"] as const)(
    "refuses tampered %s before any send",
    (kind) => {
      const raw = structuredClone(frame()) as unknown as Record<
        string,
        unknown
      >;
      if (kind === "hash")
        raw.commonRef = {
          ...(raw.commonRef as object),
          contentHash: "0".repeat(64),
        };
      if (["header", "footer", "body"].includes(kind))
        raw.boundaries = { ...(raw.boundaries as object), [kind]: "injected" };
      if (kind === "vars")
        raw.variables = {
          ...(raw.variables as object),
          "checkout.url": "https://foreign.example/checkout",
        };
      if (kind === "extra") raw.untrustedContext = {};
      if (kind === "body")
        expect(
          readFrozenMultipart({ ...source(), recoveryShopHeader: raw }),
        ).toBeNull();
      else expect(readCommonLayoutReceipt(raw)).toBeNull();
    },
  );
  it("rejects omitted authored answer with valid Shared plan syntax", () => {
    const original = source();
    const common = original.recoveryShopHeader as CommonLayoutReceipt;
    const plan = buildRecoveryMultipartDeliveryPlan({
      checkoutUrl: url,
      checkoutFooter: "FINAL_PART",
      parts: [
        original.plan.parts[0]!,
        {
          role: "ANSWER",
          plan: {
            schemaVersion: 1,
            kind: "TEXT",
            body: common.boundaries.footer,
          },
        },
      ],
    });
    expect(
      readFrozenMultipart({
        ...original,
        plan,
        planDigest: digestRecoveryMultipartDeliveryPlan(plan, sha256),
      }),
    ).toBeNull();
  });
  it("accepts only true RENDERED SHARED human evidence and binds exact original command/body/reference", () => {
    const common = frame(),
      body = commonLayoutBody(common),
      commandId = "command";
    const evidence = {
      schemaVersion: 1,
      outcome: "RENDERED",
      audience: "SHARED",
      wrapperDefinitionId: common.commonRef.definitionId,
      localeId: common.commonRef.localeId,
      contentHash: common.commonRef.contentHash,
      slotEditVersion: 1,
      applicationKey: humanCommonLayoutApplicationKey({
        commandId,
        conversationId: "conversation",
        shopId: "shop",
        slotEditVersion: 1,
        textBody: common.boundaries.body,
        body,
        receipt: common,
      }),
      bodySha256: digest(body),
      recoveryCheckoutUrl: url,
      recoveryShopHeader: common,
    };
    expect(parsePreparedEvidence(body, evidence, new Date())).toMatchObject({
      outcome: "RENDERED",
      audience: "SHARED",
      recoveryShopHeader: common,
    });
    expect(
      parsePreparedEvidence(
        body,
        { ...evidence, outcome: "PASSTHROUGH", reason: "NOT_CONFIGURED" },
        new Date(),
      ),
    ).toBeNull();
    expect(
      parsePreparedEvidence(
        body,
        { ...evidence, audience: "HUMAN" },
        new Date(),
      ),
    ).toBeNull();
    const original = source(common);
    expect(
      requireFrozenMultipart({
        ...original,
        actor: "HUMAN",
        messageId: humanMultipartMessageId(commandId),
        receipt: {
          ...original.receipt,
          sourceKind: "HUMAN_COMMAND",
          sourceId: commandId,
        },
        command: { id: commandId, leaseToken: "lease" },
      }).body,
    ).toBe(body);
  });
});

describe("single-part recovery reply", () => {
  it(
    "accepts the complete reply and rejects changes to its canonical body",
    () => {
      const old = source(),
        common = old.recoveryShopHeader as CommonLayoutReceipt;
      expect(
        JSON.stringify(requireFrozenMultipart(JSON.parse(JSON.stringify(old)))),
      ).toBe(JSON.stringify(old));
      const plan = buildRecoveryMultipartDeliveryPlan({
        checkoutUrl: url,
        parts: [
          {
            role: "ANSWER",
            plan: { schemaVersion: 1, kind: "TEXT", body: old.body },
          },
        ],
      });
      const frozen = {
        ...old,
        plan,
        planDigest: digestRecoveryMultipartDeliveryPlan(plan, sha256),
      };
      expect(requireFrozenMultipart(frozen)).toEqual(frozen);
      for (const body of [
        common.boundaries.footer,
        old.body + common.boundaries.body,
        old.body.replace(url, "https://foreign.example/checkout"),
      ]) {
        const bad = {
          ...plan,
          parts: [
            { role: "ANSWER", plan: { schemaVersion: 1, kind: "TEXT", body } },
          ],
        };
        expect(
          readFrozenMultipart({
            ...frozen,
            plan: bad,
            planDigest: digestRecoveryMultipartDeliveryPlan(
              bad as never,
              sha256,
            ),
          }),
        ).toBeNull();
      }
    },
  );
});
