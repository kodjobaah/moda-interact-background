import { beforeEach, describe, expect, it, vi } from "vitest";
import { MetaTemplateManagementService } from "../../../../src/services/meta-template-management/service.js";
import {
  MetaManagementError,
  observedContentHash,
  safeMetaError,
  validatedComponents,
  validatedProviderComponents,
} from "../../../../src/services/meta-template-management/contracts.js";
import { MetaGraphTemplateAdapter } from "../../../../src/services/meta-template-management/meta-graph.adapter.js";

vi.mock("../../../../src/services/platform-configuration/consumers.js", () => ({
  platformConsumerConfiguration: {
    read: vi.fn(async () => ({
      value: {
        accessToken: "test-only-token",
        businessAccountId: "123456",
        phoneNumberId: "999999",
      },
    })),
  },
}));

const now = new Date("2026-10-25T10:00:00Z");
const compiled = [
  {
    type: "BODY",
    text: "Recover your basket {{1}}",
    example: { body_text: [["Ada"]] },
  },
];
const record = {
  id: "reg-1",
  wabaId: "123456",
  providerTemplateName: "moda_recovery_a1",
  providerLanguageCode: "en",
  category: "MARKETING",
  componentsSnapshot: compiled,
  submittedContentHash: "a".repeat(64),
  providerTemplateId: null,
  submissionState: "READY_TO_SUBMIT",
  updatedAt: now,
  lastSubmittedAt: null,
};
const claim = {
  registrationId: "reg-1",
  localeId: "locale-1",
  wabaId: "123456",
  name: "moda_recovery_a1",
  language: "en",
  category: "MARKETING" as const,
  components: compiled,
  contentHash: "a".repeat(64),
  updatedAt: now,
  submittedAt: now,
  providerId: null,
  submissionState: "SUBMITTING",
};
function fixture(canManageTemplates?: () => Promise<boolean>) {
  const repository = {
    load: vi.fn(async () => record),
    claim: vi.fn(async () => claim),
    finishSubmission: vi.fn(async () => true),
    recordPostIntent: vi.fn(async () => {}),
    deferReadyRegistration: vi.fn(async () => true),
    deferReadyCohort: vi.fn(async () => undefined),
    hasPendingObservation: vi.fn(async () => false),
    blockReadyRegistration: vi.fn(async () => true),
    listDue: vi.fn(async () => []),
    recordObservation: vi.fn(async () => ({
      duplicate: false,
      registrationId: "reg-1",
    })),
    recordReconciliation: vi.fn(async () => true),
    prepareAdminReconciliation: vi.fn(async () => ["request-1"]),
  };
  const provider = {
    verifyWaba: vi.fn(async () => {}),
    find: vi.fn(async () => ({ kind: "absent" as const })),
    uploadImageHeaderSample: vi.fn(
      async () => ({ value: "4::trusted-sample-handle" }) as never,
    ),
    create: vi.fn(async (_input: unknown) => ({ id: "meta-1" })),
  };
  const reporting = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const service = new MetaTemplateManagementService(
    repository as never,
    provider,
    reporting as never,
    canManageTemplates,
  );
  return { service, repository, provider, reporting };
}

describe("BG003 Meta template management", () => {
  beforeEach(() => vi.clearAllMocks());

  it("uses the latest Admin setting for polling and webhook jobs", async () => {
    const canManageTemplates = vi.fn(async () => false);
    const f = fixture(canManageTemplates);
    await expect(f.service.processDueRegistrations()).resolves.toEqual({
      inspected: 0,
      processed: 0,
    });
    await expect(
      f.service.processTemplateStatusObservation({
        eventIdentity: "test-observation",
        wabaId: record.wabaId,
        providerTemplateName: record.providerTemplateName,
        providerLanguageCode: "en",
        providerStatus: "APPROVED",
        occurredAt: now.toISOString(),
      }),
    ).resolves.toBe("disabled");
    expect(f.repository.listDue).not.toHaveBeenCalled();
    expect(f.repository.recordObservation).not.toHaveBeenCalled();
    expect(f.provider.find).not.toHaveBeenCalled();
    expect(f.provider.verifyWaba).not.toHaveBeenCalled();

    canManageTemplates.mockResolvedValue(true);
    f.repository.listDue.mockResolvedValue([
      { id: record.id, submissionState: "READY_TO_SUBMIT" },
    ] as never);
    await expect(f.service.processDueRegistrations()).resolves.toEqual({
      inspected: 1,
      processed: 1,
    });
    expect(f.provider.create).toHaveBeenCalledOnce();
  });

  it("normal timer routes Admin requests only through reconciliation, never submission", async () => {
    const f = fixture();
    f.repository.load.mockResolvedValue({
      ...record,
      submissionState: "SUBMITTED",
      providerTemplateId: "987654321",
    } as never);
    f.repository.listDue.mockResolvedValue([
      {
        id: "reg-1",
        submissionState: "SUBMITTED",
        adminReceiptIds: ["request-1"],
      },
    ] as never);
    expect(await f.service.processDueRegistrations(1)).toEqual({
      inspected: 1,
      processed: 1,
    });
    expect(f.repository.prepareAdminReconciliation).toHaveBeenCalledWith(
      expect.objectContaining({ id: "reg-1" }),
      ["request-1"],
    );
    expect(f.repository.recordReconciliation).toHaveBeenCalledWith(
      expect.anything(),
      { kind: "absent" },
      ["request-1"],
    );
    expect(f.provider.find).toHaveBeenCalledOnce();
    expect(f.provider.create).not.toHaveBeenCalled();
    expect(f.repository.claim).not.toHaveBeenCalled();
  });
  it("does not call Graph or CREATE for rejected/stale Admin request snapshots", async () => {
    const f = fixture();
    f.repository.prepareAdminReconciliation.mockResolvedValue([]);
    f.repository.listDue.mockResolvedValue([
      {
        id: "reg-1",
        submissionState: "READY_TO_SUBMIT",
        adminReceiptIds: ["request-1"],
      },
    ] as never);
    expect(await f.service.processDueRegistrations(1)).toEqual({
      inspected: 1,
      processed: 0,
    });
    expect(f.provider.verifyWaba).not.toHaveBeenCalled();
    expect(f.provider.find).not.toHaveBeenCalled();
    expect(f.provider.create).not.toHaveBeenCalled();
  });
  it("submits the frozen Admin-compiled components unchanged using create only", async () => {
    const { service, provider, repository } = fixture();
    await expect(service.submitPreparedRegistration("reg-1")).resolves.toEqual({
      kind: "submitted",
      providerId: "meta-1",
    });
    expect(provider.create).toHaveBeenCalledTimes(1);
    expect(repository.recordPostIntent).toHaveBeenCalledWith(claim);
    expect(
      repository.recordPostIntent.mock.invocationCallOrder[0]!,
    ).toBeLessThan(provider.create.mock.invocationCallOrder[0]!);
    expect(provider.create).toHaveBeenCalledWith({ ...claim }, undefined);
    const posted = provider.create.mock.calls[0]?.[0] as
      { components: unknown } | undefined;
    expect(posted?.components).toBe(compiled);
    expect(repository.finishSubmission).toHaveBeenCalledWith(claim, {
      kind: "submitted",
      providerId: "meta-1",
    });
  });

  it("uploads a trusted sample before claim and sends only a copied IMAGE CREATE payload", async () => {
    const f = fixture();
    const frozen = [{ type: "HEADER", format: "IMAGE" }, ...compiled];
    const imageClaim = { ...claim, components: frozen };
    f.repository.load.mockResolvedValueOnce({
      ...record,
      componentsSnapshot: frozen,
    } as never);
    f.repository.claim.mockResolvedValueOnce(imageClaim as never);
    await expect(
      f.service.submitPreparedRegistration("reg-1"),
    ).resolves.toEqual({ kind: "submitted", providerId: "meta-1" });
    expect(f.provider.uploadImageHeaderSample).toHaveBeenCalledWith(
      record.wabaId,
    );
    expect(
      f.provider.uploadImageHeaderSample.mock.invocationCallOrder[0]!,
    ).toBeLessThan(f.repository.claim.mock.invocationCallOrder[0]!);
    expect(f.provider.create).toHaveBeenCalledWith(
      expect.objectContaining({
        components: [
          {
            type: "HEADER",
            format: "IMAGE",
            example: { header_handle: ["4::trusted-sample-handle"] },
          },
          ...compiled,
        ],
      }),
      { value: "4::trusted-sample-handle" },
    );
    expect(f.repository.claim).toHaveBeenCalledWith(record.id, record.wabaId);
    expect(f.repository.recordPostIntent).toHaveBeenCalledWith(imageClaim);
    expect(f.repository.claim.mock.calls[0]).toEqual([
      record.id,
      record.wabaId,
    ]);
    expect(frozen).toEqual([{ type: "HEADER", format: "IMAGE" }, ...compiled]);
  });

  it("does not claim or create when trusted sample upload fails, and TEXT does not upload", async () => {
    const f = fixture();
    f.repository.load.mockResolvedValueOnce({
      ...record,
      componentsSnapshot: [{ type: "HEADER", format: "IMAGE" }],
    } as never);
    const temporary = new MetaManagementError(
      "META_SAMPLE_UPLOAD_TRANSIENT",
      "uncertain",
    );
    f.provider.uploadImageHeaderSample.mockRejectedValueOnce(temporary);
    await expect(f.service.submitPreparedRegistration("reg-1")).rejects.toBe(
      temporary,
    );
    expect(f.repository.claim).not.toHaveBeenCalled();
    expect(f.repository.recordPostIntent).not.toHaveBeenCalled();
    expect(f.provider.create).not.toHaveBeenCalled();

    const text = fixture();
    await text.service.submitPreparedRegistration("reg-1");
    expect(text.provider.uploadImageHeaderSample).not.toHaveBeenCalled();
  });

  it("defers sample app throttles before intent and stops the remaining due cohort", async () => {
    const f = fixture();
    const retryAt = new Date(Date.now() + 900000).toISOString();
    f.repository.load.mockResolvedValue({
      ...record,
      componentsSnapshot: [{ type: "HEADER", format: "IMAGE" }],
    } as never);
    f.repository.listDue.mockResolvedValue([
      { id: "reg-1", submissionState: "READY_TO_SUBMIT" },
      { id: "reg-2", submissionState: "READY_TO_SUBMIT" },
    ] as never);
    const failure = new MetaManagementError(
      "META_SAMPLE_APP_THROTTLED",
      "uncertain",
      undefined,
      {
        retryAt,
        appId: "123",
        environment: "TEST",
        providerErrorCode: 4,
        httpStatus: 403,
      },
    );
    f.provider.uploadImageHeaderSample.mockRejectedValueOnce(failure);
    expect(await f.service.processDueRegistrations(25)).toEqual({
      inspected: 2,
      processed: 0,
    });
    expect(f.repository.deferReadyRegistration).toHaveBeenCalledWith(
      "reg-1",
      new Date(retryAt),
      failure,
    );
    expect(f.repository.deferReadyCohort).toHaveBeenCalledWith(
      ["reg-1", "reg-2"],
      record.wabaId,
      new Date(retryAt),
    );
    expect(f.provider.uploadImageHeaderSample).toHaveBeenCalledOnce();
    expect(f.repository.claim).not.toHaveBeenCalled();
    expect(f.repository.recordPostIntent).not.toHaveBeenCalled();
    expect(f.provider.create).not.toHaveBeenCalled();
    expect(f.repository.blockReadyRegistration).not.toHaveBeenCalled();
  });
  it("checks a future registration due date before sample upload", async () => {
    const f = fixture();
    f.repository.load.mockResolvedValue({
      ...record,
      nextRetryAt: new Date(Date.now() + 900000),
      componentsSnapshot: [{ type: "HEADER", format: "IMAGE" }],
    } as never);
    expect(await f.service.submitPreparedRegistration(record.id)).toEqual({
      kind: "busy",
      code: "NOT_DUE_TO_SUBMIT",
    });
    expect(f.provider.uploadImageHeaderSample).not.toHaveBeenCalled();
    expect(f.repository.claim).not.toHaveBeenCalled();
  });
  it("blocks without provider I/O if the frozen registration changes between read and claim", async () => {
    const f = fixture();
    f.repository.claim.mockResolvedValueOnce({
      ...claim,
      components: [{ type: "BODY", text: "changed" }],
    } as never);
    await expect(
      f.service.submitPreparedRegistration("reg-1"),
    ).resolves.toEqual({
      kind: "blocked",
      code: "FROZEN_SNAPSHOT_CHANGED_BEFORE_CLAIM",
    });
    expect(f.provider.find).not.toHaveBeenCalled();
    expect(f.provider.create).not.toHaveBeenCalled();
    expect(f.repository.finishSubmission).toHaveBeenCalledWith(
      expect.anything(),
      {
        kind: "blocked",
        code: "FROZEN_SNAPSHOT_CHANGED_BEFORE_CLAIM",
      },
    );
  });

  it("does not POST twice for a provider-confirmed registration", async () => {
    const f = fixture();
    f.repository.load.mockResolvedValueOnce({
      ...record,
      submissionState: "SUBMITTED",
      providerTemplateId: "meta-1",
    } as never);
    await expect(
      f.service.submitPreparedRegistration("reg-1"),
    ).resolves.toEqual({ kind: "already-submitted", providerId: "meta-1" });
    expect(f.provider.create).not.toHaveBeenCalled();
    expect(f.provider.uploadImageHeaderSample).not.toHaveBeenCalled();
  });

  it("never adopts an external name collision on a new Admin registration", async () => {
    const f = fixture();
    f.provider.find.mockResolvedValueOnce({
      kind: "found",
      template: {
        ...claim,
        id: "external",
        status: "APPROVED",
        category: "MARKETING",
        components: compiled,
      },
    } as never);
    await expect(
      f.service.submitPreparedRegistration("reg-1"),
    ).resolves.toEqual({ kind: "blocked", code: "PROVIDER_NAME_COLLISION" });
    expect(f.provider.create).not.toHaveBeenCalled();
    expect(f.repository.recordPostIntent).not.toHaveBeenCalled();
    expect(f.repository.finishSubmission).toHaveBeenCalledWith(claim, {
      kind: "blocked",
      code: "PROVIDER_NAME_COLLISION",
    });
  });

  it("logs and propagates uncertain POST failures; marks intent UNKNOWN before retry", async () => {
    const f = fixture();
    const error = new MetaManagementError(
      "META_TRANSPORT_UNKNOWN",
      "uncertain",
    );
    f.provider.create.mockRejectedValueOnce(error);
    await expect(f.service.submitPreparedRegistration("reg-1")).rejects.toBe(
      error,
    );
    expect(f.repository.finishSubmission).toHaveBeenCalledWith(claim, {
      kind: "unknown",
      code: "META_TRANSPORT_UNKNOWN",
    });
    expect(f.reporting.error).toHaveBeenCalledWith(
      "meta.template.create.error",
      expect.objectContaining({
        registrationId: "reg-1",
        code: "META_TRANSPORT_UNKNOWN",
      }),
    );
  });

  it("never repeats unknown creates; uses provider GET to reconcile instead", async () => {
    const f = fixture();
    f.repository.load.mockResolvedValueOnce({
      ...record,
      submissionState: "SUBMISSION_UNKNOWN",
    } as never);
    f.repository.load.mockResolvedValueOnce({
      ...record,
      submissionState: "SUBMISSION_UNKNOWN",
    } as never);
    f.repository.load.mockResolvedValueOnce({
      ...record,
      submissionState: "SUBMITTED",
      providerTemplateId: "meta-1",
    } as never);
    f.provider.find.mockResolvedValueOnce({
      kind: "found",
      template: {
        ...claim,
        id: "meta-1",
        status: "APPROVED",
        category: "MARKETING",
        components: compiled,
      },
    } as never);
    await expect(
      f.service.submitPreparedRegistration("reg-1"),
    ).resolves.toEqual({ kind: "already-submitted", providerId: "meta-1" });
    expect(f.provider.create).not.toHaveBeenCalled();
    expect(f.repository.recordReconciliation).toHaveBeenCalledTimes(1);
  });

  it("logs compensation failures and preserves both exceptions and original cause", async () => {
    const f = fixture();
    const original = new Error("test provider fault");
    const persistence = new Error("test database fault");
    f.provider.create.mockRejectedValueOnce(original);
    f.repository.finishSubmission.mockRejectedValueOnce(persistence);
    const failure = await f.service
      .submitPreparedRegistration("reg-1")
      .catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).cause).toBe(original);
    expect((failure as AggregateError).errors).toEqual([original, persistence]);
    expect(f.reporting.error).toHaveBeenCalledWith(
      "meta.template.create.compensation_failed",
      expect.anything(),
    );
  });

  it("surfaces lost compensation CAS instead of silently acknowledging an unknown submission", async () => {
    const f = fixture();
    const original = new Error("provider outcome unknown");
    f.provider.create.mockRejectedValueOnce(original);
    f.repository.finishSubmission.mockResolvedValueOnce(false);
    const result = await f.service
      .submitPreparedRegistration("reg-1")
      .catch((error: unknown) => error);
    expect(result).toBeInstanceOf(AggregateError);
    expect((result as AggregateError).cause).toBe(original);
    expect((result as AggregateError).errors).toEqual([
      original,
      expect.objectContaining({ code: "CREATE_FAILURE_CAS_LOST" }),
    ]);
    expect(f.reporting.error).toHaveBeenCalledWith(
      "meta.template.create.compensation_failed",
      expect.anything(),
    );
  });

  it("persists blocked image-header submission without calling Meta", async () => {
    const f = fixture();
    f.repository.load.mockResolvedValueOnce({
      ...record,
      componentsSnapshot: [
        {
          type: "HEADER",
          format: "IMAGE",
          example: { header_handle: ["https://merchant.example/original.png"] },
        },
      ],
    } as never);
    await expect(
      f.service.submitPreparedRegistration("reg-1"),
    ).resolves.toEqual({
      kind: "blocked",
      code: "UNTRUSTED_IMAGE_SAMPLE_HANDLE",
    });
    expect(f.repository.blockReadyRegistration).toHaveBeenCalledWith(
      "reg-1",
      "UNTRUSTED_IMAGE_SAMPLE_HANDLE",
    );
    expect(f.provider.create).not.toHaveBeenCalled();
  });

  it("allows frozen IMAGE without a handle but rejects untrusted handles; final provider validation requires a handle", () => {
    expect(() =>
      validatedComponents([
        {
          type: "HEADER",
          format: "IMAGE",
          example: {
            header_handle: ["https://merchant.example/image.png"],
          },
        },
      ]),
    ).toThrowError("UNTRUSTED_IMAGE_SAMPLE_HANDLE");
    expect(
      validatedComponents([{ type: "HEADER", format: "IMAGE" }]),
    ).toHaveLength(1);
    expect(() =>
      validatedComponents([
        {
          type: "HEADER",
          format: "IMAGE",
          example: {
            header_handle: ["arbitrary-handle"],
          },
        },
      ]),
    ).toThrowError("UNTRUSTED_IMAGE_SAMPLE_HANDLE");
    expect(() =>
      validatedComponents([
        {
          type: "HEADER",
          format: "IMAGE",
          example: {
            header_handle: ["data:image/png;base64,abc"],
          },
        },
      ]),
    ).toThrowError("UNTRUSTED_IMAGE_SAMPLE_HANDLE");
    expect(() =>
      validatedComponents([
        {
          type: "HEADER",
          format: "IMAGE",
          example: { header_handle: ["4::opaque-sample-handle"] },
        },
      ]),
    ).toThrowError("UNTRUSTED_IMAGE_SAMPLE_HANDLE");
    expect(
      validatedProviderComponents([
        {
          type: "HEADER",
          format: "IMAGE",
          example: { header_handle: ["4::opaque-sample-handle"] },
        },
      ]),
    ).toHaveLength(1);
    expect(
      validatedComponents([
        { type: "BODY", text: "See https://merchant.example/logo" },
      ]),
    ).toHaveLength(1);
  });

  it("handles duplicate and unmatched authenticated observations without adopting templates", async () => {
    const f = fixture();
    const event = {
      eventIdentity: "event-1",
      wabaId: "123456",
      providerTemplateName: "moda_recovery_a1",
      providerLanguageCode: "en",
      providerStatus: "APPROVED",
      occurredAt: now.toISOString(),
    };
    f.repository.recordObservation.mockResolvedValueOnce({
      duplicate: true,
      registrationId: null,
    } as never);
    await expect(
      f.service.processTemplateStatusObservation(event),
    ).resolves.toBe("duplicate");
    f.repository.recordObservation.mockResolvedValueOnce({
      duplicate: false,
      registrationId: null,
    } as never);
    await expect(
      f.service.processTemplateStatusObservation({
        ...event,
        eventIdentity: "event-2",
      }),
    ).resolves.toBe("unmatched");
    expect(f.provider.find).not.toHaveBeenCalled();
  });

  it.each(["pt-BR", "pt_BR", "en", "en-US", "zh-Hant-TW"])(
    "accepts webhook language %s and records the canonical provider code",
    async (language) => {
      const f = fixture();
      const event = {
        eventIdentity: "sample-1",
        wabaId: "123456",
        providerTemplateId: "12345678",
        providerTemplateName: "my_message_template",
        providerLanguageCode: language,
        providerStatus: "APPROVED",
        occurredAt: now.toISOString(),
      };
      f.repository.recordObservation.mockResolvedValueOnce({
        duplicate: false,
        registrationId: null,
      } as never);
      await expect(
        f.service.processTemplateStatusObservation(event),
      ).resolves.toBe("unmatched");
      expect(f.repository.recordObservation).toHaveBeenCalledWith({
        ...event,
        providerLanguageCode: language.replaceAll("-", "_"),
      });
      expect(event.providerLanguageCode).toBe(language);
      expect(f.provider.find).not.toHaveBeenCalled();
      expect(f.provider.create).not.toHaveBeenCalled();
    },
  );

  it("reconciles a pt-BR observation against the existing pt_BR registration using authoritative GET", async () => {
    const f = fixture();
    const event = {
      eventIdentity: "sample-linked",
      wabaId: "123456",
      providerTemplateName: record.providerTemplateName,
      providerLanguageCode: "pt-BR",
      providerStatus: "APPROVED",
      occurredAt: now.toISOString(),
    };
    f.repository.recordObservation.mockImplementationOnce(
      async (...args: unknown[]) =>
        ({
          duplicate: false,
          registrationId:
            (args[0] as { providerLanguageCode: string })
              .providerLanguageCode === "pt_BR"
              ? "reg-1"
              : null,
        }) as never,
    );
    f.repository.load.mockResolvedValueOnce({
      ...record,
      providerLanguageCode: "pt_BR",
      submissionState: "SUBMITTED",
      providerTemplateId: "meta-1",
    } as never);
    f.provider.find.mockResolvedValueOnce({
      kind: "found",
      template: {
        ...claim,
        language: "pt_BR",
        id: "meta-1",
        status: "PAUSED",
        category: "MARKETING",
        components: compiled,
      },
    } as never);
    await expect(
      f.service.processTemplateStatusObservation(event),
    ).resolves.toBe("current");
    expect(f.provider.find).toHaveBeenCalledTimes(1);
    expect(f.repository.recordReconciliation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ status: "PAUSED" }),
    );
  });

  it.each([
    "",
    "p",
    "pt--BR",
    "-pt-BR",
    "pt-BR-",
    "pt BR",
    "pt/BR",
    "pt_BR\n",
    "pt-123",
    "a".repeat(17),
  ])(
    "rejects malformed language %j before persistence or provider access",
    async (language) => {
      const f = fixture();
      await expect(
        f.service.processTemplateStatusObservation({
          eventIdentity: "invalid-language",
          wabaId: "123456",
          providerTemplateName: "my_message_template",
          providerLanguageCode: language,
          providerStatus: "APPROVED",
          occurredAt: now.toISOString(),
        }),
      ).rejects.toThrow("INVALID_AUTHENTICATED_OBSERVATION");
      expect(f.repository.recordObservation).not.toHaveBeenCalled();
      expect(f.provider.find).not.toHaveBeenCalled();
    },
  );

  it("a repeated linked event retries GET after failure between receipt and reconciliation", async () => {
    const f = fixture();
    f.repository.recordObservation.mockResolvedValueOnce({
      duplicate: true,
      registrationId: "reg-1",
    });
    f.repository.load.mockResolvedValueOnce({
      ...record,
      submissionState: "SUBMITTED",
      providerTemplateId: "meta-1",
    } as never);
    f.provider.find.mockResolvedValueOnce({
      kind: "found",
      template: {
        ...claim,
        id: "meta-1",
        status: "PAUSED",
        category: "MARKETING",
        components: compiled,
      },
    } as never);
    await expect(
      f.service.processTemplateStatusObservation({
        eventIdentity: "event-duplicate",
        wabaId: "123456",
        providerTemplateName: "moda_recovery_a1",
        providerLanguageCode: "en",
        providerStatus: "APPROVED",
        occurredAt: now.toISOString(),
      }),
    ).resolves.toBe("current");
    expect(f.provider.find).toHaveBeenCalledTimes(1);
  });

  it("reordered webhook APPROVED uses fresh Meta GET, not the stale webhook label", async () => {
    const f = fixture();
    f.repository.load.mockResolvedValueOnce({
      ...record,
      submissionState: "SUBMITTED",
      providerTemplateId: "meta-1",
    } as never);
    f.provider.find.mockResolvedValueOnce({
      kind: "found",
      template: {
        ...claim,
        id: "meta-1",
        status: "PAUSED",
        category: "MARKETING",
        components: compiled,
      },
    } as never);
    const result = await f.service.processTemplateStatusObservation({
      eventIdentity: "event-3",
      wabaId: "123456",
      providerTemplateName: "moda_recovery_a1",
      providerLanguageCode: "en",
      providerStatus: "APPROVED",
      occurredAt: now.toISOString(),
    });
    expect(result).toBe("current");
    expect(f.repository.recordReconciliation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        status: "PAUSED",
        drift: false,
      }),
    );
  });

  it.each(["exact", "category", "provider-id"] as const)(
    "records proven NBSP representative only with exact identity/category: %s",
    async (change) => {
      const f = fixture(),
        components = [
          { type: "HEADER", format: "IMAGE" },
          {
            type: "BODY",
            text: "Boutique\u00a0: Exemple\nPanier\u00a0: {{1}}",
          },
        ];
      const row = {
          ...record,
          componentsSnapshot: components,
          submissionState: "SUBMITTED",
          providerTemplateId: "meta-1",
        },
        before = structuredClone(row);
      f.repository.load.mockResolvedValueOnce(row as never);
      const observed = [
        { type: "HEADER", format: "IMAGE" },
        { type: "BODY", text: "Boutique : Exemple\nPanier : {{1}}" },
      ];
      f.provider.find.mockResolvedValueOnce({
        kind: "found",
        template: {
          ...claim,
          id: change === "provider-id" ? "other-id" : "meta-1",
          status: "APPROVED",
          category: change === "category" ? "UTILITY" : "MARKETING",
          components: observed,
        },
      } as never);
      expect(await f.service.reconcileRegistration("reg-1")).toMatchObject({
        kind: change === "exact" ? "current" : "drift",
      });
      const outcome = (
        f.repository.recordReconciliation.mock.calls[0] as unknown as [
          unknown,
          { observedHash: string; equivalenceEvidence?: unknown },
        ]
      )[1];
      expect(outcome.observedHash).toBe(
        observedContentHash(change === "exact" ? components : observed),
      );
      if (change === "exact")
        expect(outcome.equivalenceEvidence).toEqual({
          normalizationKind: "U+00A0_TO_U+0020_TEXT_ONLY",
          rawObservedContentHash: observedContentHash(observed),
          expectedContentHash: observedContentHash(components),
        });
      else expect(outcome.equivalenceEvidence).toBeUndefined();
      expect(row).toEqual(before);
      expect(f.provider.create).not.toHaveBeenCalled();
    },
  );

  it("detects category/content drift and never activates any shop", async () => {
    const f = fixture();
    f.repository.load.mockResolvedValueOnce({
      ...record,
      submissionState: "SUBMITTED",
      providerTemplateId: "meta-1",
    } as never);
    f.provider.find.mockResolvedValueOnce({
      kind: "found",
      template: {
        ...claim,
        id: "meta-1",
        status: "APPROVED",
        category: "UTILITY",
        components: [{ type: "BODY", text: "Provider modified this" }],
      },
    } as never);
    expect(await f.service.reconcileRegistration("reg-1")).toEqual({
      kind: "drift",
      status: "APPROVED",
    });
    expect(f.repository.recordReconciliation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ drift: true }),
    );
  });
});

describe("BG003 server-side Meta Graph API adapter", () => {
  it("POSTs only to the WABA create endpoint, preserves compiled components and uses a private token", async () => {
    const request = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: "meta-1" }), { status: 200 }),
    );
    const client = new MetaGraphTemplateAdapter(request as typeof fetch);
    await expect(client.create(claim)).resolves.toEqual({ id: "meta-1" });
    expect(request).toHaveBeenCalledTimes(1);
    const [url, init] = request.mock.calls[0] as unknown as [URL, RequestInit];
    expect(url.pathname).toMatch(/\/123456\/message_templates$/);
    expect(init.method).toBe("POST");
    expect(init.headers).toEqual(
      expect.objectContaining({ Authorization: "Bearer test-only-token" }),
    );
    expect(JSON.parse(init.body as string)).toEqual({
      name: claim.name,
      language: claim.language,
      category: claim.category,
      components: compiled,
    });
    expect(JSON.stringify(init.body)).not.toContain("template-id");
  });

  it("never calls the network for a different WABA", async () => {
    const request = vi.fn(
      async () => new Response(JSON.stringify({ id: "meta-1" })),
    );
    const client = new MetaGraphTemplateAdapter(request as typeof fetch);
    await expect(
      client.create({ ...claim, wabaId: "987654" }),
    ).rejects.toMatchObject({ code: "WABA_MISMATCH" });
    expect(request).not.toHaveBeenCalled();
  });

  it("requires the configured Meta App ID and authenticates the trusted uploader with the current WABA token", async () => {
    const originalAppId = process.env.META_APP_ID;
    delete process.env.META_APP_ID;
    try {
      const request = vi.fn();
      const client = new MetaGraphTemplateAdapter(request as typeof fetch);
      await expect(
        client.uploadImageHeaderSample("123456"),
      ).rejects.toMatchObject({ code: "META_APP_ID_MISSING_OR_INVALID" });
      await expect(
        client.uploadImageHeaderSample("987654"),
      ).rejects.toMatchObject({ code: "WABA_MISMATCH" });
      expect(request).not.toHaveBeenCalled();
      process.env.META_APP_ID = "777888999";
      const { readPackagedMetaTemplateSample } =
        await import("../../../../src/services/meta-template-management/sample-asset.js");
      const bytes = await readPackagedMetaTemplateSample();
      const uploaderRequest = vi
        .fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ id: "upload:abcdefgh" })),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ h: "4::Meta-issued-handle" })),
        );
      const { MetaImageHeaderSampleUploader } =
        await import("../../../../src/services/meta-template-management/image-header-sample.js");
      const uploadClient = new MetaGraphTemplateAdapter(
        request as typeof fetch,
        new MetaImageHeaderSampleUploader(uploaderRequest as typeof fetch, {
          read: vi.fn(async () => ({
            bytes,
            declaredContentType: "image/jpeg",
          })),
        }),
        {
          run: async (_scope, work) =>
            work(AbortSignal.timeout(90000), async () => undefined),
        },
      );
      const handle = await uploadClient.uploadImageHeaderSample("123456");
      expect(uploaderRequest.mock.calls[0]?.[0]).toMatchObject({
        pathname: "/v25.0/777888999/uploads",
      });
      expect(
        (uploaderRequest.mock.calls[0]?.[1] as RequestInit).headers,
      ).toEqual({ Authorization: "OAuth test-only-token" });
      const image = {
        type: "HEADER",
        format: "IMAGE",
        example: { header_handle: [handle.value] },
      };
      const createRequest = vi.fn(
        async () => new Response(JSON.stringify({ id: "meta-image" })),
      );
      const createClient = new MetaGraphTemplateAdapter(
        createRequest as typeof fetch,
      );
      await expect(
        createClient.create({ ...claim, components: [image] }, handle),
      ).resolves.toEqual({ id: "meta-image" });
      const echoedHandleRequest = vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              error: {
                message: `Meta rejected sample ${handle.value}`,
                error_data: {
                  details: `Rejected IMAGE header handle ${handle.value}`,
                },
                code: 10,
              },
            }),
            { status: 400 },
          ),
      );
      const failedCreateClient = new MetaGraphTemplateAdapter(
        echoedHandleRequest as typeof fetch,
      );
      const failure = await failedCreateClient
        .create({ ...claim, components: [image] }, handle)
        .catch((error: unknown) => error);
      const logFields = safeMetaError(failure) as Record<string, unknown>;
      expect(logFields.providerErrorMessage).toBe(
        "Meta rejected sample [REDACTED_SAMPLE_HANDLE]",
      );
      expect(logFields.providerErrorDetails).toContain(
        "[REDACTED_SAMPLE_HANDLE]",
      );
      expect(logFields.redactionApplied).toBe(true);
      expect(JSON.stringify(logFields)).not.toContain(handle.value);
      expect(JSON.stringify(failure)).not.toContain(handle.value);
      await expect(
        createClient.create({ ...claim, components: [image] }, {
          value: "4::forged",
        } as never),
      ).rejects.toMatchObject({ code: "IMAGE_SAMPLE_HANDLE_REQUIRED" });
      expect(createRequest).toHaveBeenCalledTimes(1);
    } finally {
      if (originalAppId === undefined) delete process.env.META_APP_ID;
      else process.env.META_APP_ID = originalAppId;
    }
  });

  it("does not trust a truncated Meta template-list response", async () => {
    const request = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ data: [], paging: { next: "other-page" } }),
        ),
    );
    const client = new MetaGraphTemplateAdapter(request as typeof fetch);
    await expect(client.find(claim)).rejects.toMatchObject({
      code: "META_LIST_INCOMPLETE",
    });
  });

  it("classifies rate-limit/timeout responses without logging provider bodies or secrets", async () => {
    const client = new MetaGraphTemplateAdapter(
      vi.fn(
        async () => new Response("secret", { status: 429 }),
      ) as typeof fetch,
    );
    await expect(client.create(claim)).rejects.toMatchObject({
      code: "META_RATE_LIMIT",
      disposition: "uncertain",
    });
  });

  it("classifies Meta HTTP 503 as an uncertain create, without exposing provider response bodies", async () => {
    const request = vi.fn(
      async () => new Response("private-provider-503-detail", { status: 503 }),
    );
    const client = new MetaGraphTemplateAdapter(request as typeof fetch);
    const failure = await client.create(claim).catch((error: unknown) => error);
    expect(failure).toMatchObject({
      code: "META_HTTP_503",
      disposition: "uncertain",
    });
    expect(safeMetaError(failure)).toMatchObject({ httpStatus: 503 });
    expect(JSON.stringify(safeMetaError(failure))).not.toContain(
      "private-provider-503-detail",
    );
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]).toBeDefined();
  });

  it("classifies Meta HTTP 400 validation rejection as definitive, not uncertain", async () => {
    const request = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            error: {
              message:
                "App 12345 is not authorized; token test-only-token must be renewed",
              code: 10,
              error_subcode: 2018001,
              error_data: { detail: "Authorization: Bearer test-only-token" },
            },
          }),
          { status: 400, headers: { "x-fb-request-id": "meta-request-123" } },
        ),
    );
    const client = new MetaGraphTemplateAdapter(request as typeof fetch);
    const failure = await client.create(claim).catch((error: unknown) => error);
    expect(failure).toMatchObject({
      code: "META_HTTP_400",
      disposition: "definitive",
      diagnostics: expect.objectContaining({
        origin: "provider_response",
        operation: "template_create",
        httpStatus: 400,
        providerErrorCode: 10,
        providerErrorSubcode: 2018001,
        providerErrorMessage:
          "App 12345 is not authorized; token [REDACTED] must be renewed",
        providerRequestId: "meta-request-123",
        redactionApplied: true,
      }),
    });
    expect(JSON.stringify(failure)).not.toContain("test-only-token");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("reads paginated Meta template listings without external paging requests", async () => {
    const request = vi.fn(async (url: URL) => {
      if (!url.searchParams.get("after")) {
        const next = new URL(url.toString());
        next.searchParams.set("after", "opaque-cursor-2");
        return new Response(
          JSON.stringify({ data: [], paging: { next: next.toString() } }),
        );
      }
      return new Response(
        JSON.stringify({
          data: [
            {
              id: "987654321",
              name: claim.name,
              language: claim.language,
              status: "APPROVED",
              category: "MARKETING",
              components: compiled,
            },
          ],
        }),
      );
    });
    const client = new MetaGraphTemplateAdapter(
      request as unknown as typeof fetch,
    );
    await expect(client.find(claim)).resolves.toMatchObject({
      kind: "found",
      template: { id: "987654321" },
    });
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1]![0].origin).toBe(
      request.mock.calls[0]![0].origin,
    );
  });

  it("rejects cross-origin provider pagination rather than following arbitrary URLs", async () => {
    const request = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            data: [],
            paging: { next: "https://untrusted.example/steal?after=token" },
          }),
        ),
    );
    const client = new MetaGraphTemplateAdapter(request as typeof fetch);
    await expect(client.find(claim)).rejects.toMatchObject({
      code: "META_LIST_INCOMPLETE",
    });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("does not treat a full unpaginated result page as proof of provider absence", async () => {
    const request = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            data: Array.from({ length: 100 }, (_, index) => ({
              name: `other_${index}`,
            })),
          }),
        ),
    );
    const client = new MetaGraphTemplateAdapter(request as typeof fetch);
    await expect(client.find(claim)).rejects.toMatchObject({
      code: "META_LIST_INCOMPLETE",
    });
  });
});
