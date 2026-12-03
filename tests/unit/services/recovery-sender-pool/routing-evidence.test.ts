import { describe, expect, it } from "vitest";
import {
  sameRoutingAssessment,
  sameRoutingCandidateOptions,
  sameRoutingConfiguration,
  sameRoutingModerationReference,
  sameRoutingTemplate,
} from "../../../../src/services/recovery-sender-pool/routing-evidence.js";

const candidate = {
  conversationId: "basket-a",
  routeId: "route-a",
  shopId: "shop-a",
  optionKey: "basket-a",
  controlRevision: 1,
  facts: { price: 599.99 },
};
const assessment = {
  id: "moderation-a",
  hash: "a".repeat(64),
  policyVersion: "policy-a",
  requestedModel: "moderation",
  returnedModel: "moderation",
  providerRequestId: "request-a",
  operationRows: [{ id: "operation-a", version: 1 }],
  scores: { hate: 0.000003373722476473661 },
};
const configuration = {
  schemaVersion: 1,
  rowId: "config-a",
  version: 1,
  environment: "production",
  verifiedShopId: "shop-a",
  prompt: { revisionId: "prompt-a", contentHash: "a".repeat(64) },
  model: {
    catalogueEditVersion: 1,
    availabilityId: "availability-a",
    availabilityEditVersion: 1,
    selectionSource: "FIXED_CATALOGUE",
    resolved: {
      environment: "PRODUCTION",
      sourceScope: "PLATFORM",
      sourceShopId: null,
      catalogueEntryId: "model-a",
      provider: "openai",
      providerModelId: "gpt-4o-mini",
      configurationSchemaVersion: 1,
      configuration: { temperature: 0.1 },
    },
  },
};
const template = {
  definitionId: "template-a",
  localeId: "locale-a",
  languageTag: "en",
  sourceHash: "a".repeat(64),
  contentHash: "b".repeat(64),
  preparedHash: "c".repeat(64),
  slotEditVersion: 1,
};

describe("routing evidence without aggregate fingerprints", () => {
  it("preserves an offered option despite basket presentation changes", () => {
    expect(
      sameRoutingCandidateOptions(
        [candidate],
        [{ ...candidate, facts: { price: 600 } }],
      ),
    ).toBe(true);
  });
  it.each([
    { conversationId: "basket-b" },
    { routeId: "route-b" },
    { shopId: "shop-b" },
    { optionKey: "basket-b" },
    { controlRevision: 2 },
  ])("refuses changed option identity %j", (change) => {
    expect(
      sameRoutingCandidateOptions([candidate], [{ ...candidate, ...change }]),
    ).toBe(false);
  });
  it("does not accept malformed or reordered candidates", () => {
    expect(sameRoutingCandidateOptions([{}], [{}])).toBe(false);
    const other = { ...candidate, conversationId: "basket-b" };
    expect(
      sameRoutingCandidateOptions([candidate, other], [other, candidate]),
    ).toBe(false);
  });
  it("ignores provider score representation but retains moderation identity", () => {
    expect(
      sameRoutingAssessment(assessment, {
        ...assessment,
        scores: { hate: 0.00000337372247647366 },
      }),
    ).toBe(true);
    expect(
      sameRoutingAssessment(assessment, {
        ...assessment,
        operationRows: [{ id: "operation-a", version: 2 }],
      }),
    ).toBe(false);
    expect(
      sameRoutingModerationReference(assessment, {
        ...assessment,
        hash: "b".repeat(64),
      }),
    ).toBe(false);
  });
  it("checks the actual configuration and model revisions", () => {
    expect(sameRoutingConfiguration(configuration, configuration)).toBe(true);
    expect(
      sameRoutingConfiguration(configuration, { ...configuration, version: 2 }),
    ).toBe(false);
    expect(
      sameRoutingConfiguration(configuration, {
        ...configuration,
        model: { ...configuration.model, catalogueEditVersion: 2 },
      }),
    ).toBe(false);
    expect(
      sameRoutingConfiguration(configuration, {
        ...configuration,
        prompt: { ...configuration.prompt, revisionId: "prompt-b" },
      }),
    ).toBe(false);
  });
  it("retains the published template and exact prepared content proof", () => {
    expect(sameRoutingTemplate(template, template)).toBe(true);
    expect(
      sameRoutingTemplate(template, { ...template, slotEditVersion: 2 }),
    ).toBe(false);
    expect(
      sameRoutingTemplate(template, {
        ...template,
        preparedHash: "d".repeat(64),
      }),
    ).toBe(false);
  });
});
