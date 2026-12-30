import {
  canonicalJson,
  CommerceToolOutputs,
  type CommerceTurnIdentity,
} from "@modainteract/moda-interact-shared/commerce";
import {
  findRecoveryReplyBasketPhoto,
  type FindRecoveryReplyBasketPhoto,
  type ReadRecoveryBasketProduct,
  type RecoveryReplyBasketPhotoInput,
} from "@modainteract/moda-interact-shared/commerce/presentation";
import { validateRelease, manifestMatchesGrant, readGrant } from "./grants.js";
import { CommerceMcpClient, mcpConfiguration } from "./mcp-client.js";
import { RecoveryOutreachMcpSelectorService } from "../services/recovery-offers/recovery-outreach-mcp-selector.service.js";

/** Use the published recovery media read used by follow-ups for older baskets
 * whose snapshots contain product IDs but no image URLs. */
export function createMerchantBasketPhotoFinder(
  basket: RecoveryReplyBasketPhotoInput,
): FindRecoveryReplyBasketPhoto {
  return async (attempt, options) => {
    let selector: RecoveryOutreachMcpSelectorService | undefined;
    let ready: Promise<void> | undefined;
    const readProduct: ReadRecoveryBasketProduct = async (pair, signal) => {
      if (signal.aborted) return;
      selector ??= new RecoveryOutreachMcpSelectorService({
        shopId: basket.shopId,
        signal: options.signal ?? signal,
        maxCalls: 3,
        maxProductDetailReads: 3,
      });
      await (ready ??= (async (client) => {
        await client.connect();
        await client.tools();
      })(selector));
      if (signal.aborted) return;
      const result = await selector.call("commerce_get_product", pair, signal);
      const parsed = CommerceToolOutputs.commerce_get_product.safeParse(
        result.status === "OK" ? result.data : null,
      );
      return parsed.success ? parsed.data.product : null;
    };
    try {
      return await findRecoveryReplyBasketPhoto({ ...basket, readProduct }, attempt, options);
    } finally {
      await selector?.close().catch(() => undefined);
    }
  };
}

/** Keep the optional catalogue connection inside the media search that needs it. */
export function createBackgroundBasketPhotoFinder(
  basket: RecoveryReplyBasketPhotoInput,
  lookup?: {
    turn: CommerceTurnIdentity;
    maxCalls: number;
    assertCurrent?: () => Promise<unknown>;
    deadlineAt?: number;
  },
): FindRecoveryReplyBasketPhoto {
  return async (attempt, options) => {
    const controller = new AbortController();
    const signal = options.signal
      ? AbortSignal.any([options.signal, controller.signal])
      : controller.signal;
    let client: CommerceMcpClient | undefined;
    let reader: Promise<ReadRecoveryBasketProduct | undefined> | undefined;
    let remaining = lookup?.maxCalls ?? 0;
    const readProduct: ReadRecoveryBasketProduct = async (
      pair,
      candidateSignal,
    ) => {
      if (!lookup || remaining <= 0 || candidateSignal.aborted) return;
      const budget =
        lookup.deadlineAt === undefined
          ? undefined
          : lookup.deadlineAt - Date.now();
      if (budget !== undefined && budget <= 0) return;
      const readSignal =
        budget === undefined
          ? candidateSignal
          : AbortSignal.any([candidateSignal, AbortSignal.timeout(budget)]);
      const read = await (reader ??= (async () => {
        await lookup.assertCurrent?.();
        const grant = await readGrant(lookup.turn);
        if (!grant || signal.aborted) return;
        client = new CommerceMcpClient(
          mcpConfiguration(),
          lookup.turn,
          signal,
          grant,
        );
        return authorizeProductRead(client, grant, signal);
      })().catch(() => undefined));
      if (!read) return;
      if (readSignal.aborted) return null;
      await lookup.assertCurrent?.();
      if (readSignal.aborted) return null;
      remaining -= 1;
      return read(pair, readSignal);
    };
    try {
      return await findRecoveryReplyBasketPhoto(
        { ...basket, readProduct },
        attempt,
        {
          ...options,
          signal,
        },
      );
    } finally {
      controller.abort();
      await client?.close().catch(() => undefined);
    }
  };
}

async function authorizeProductRead(
  client: CommerceMcpClient,
  grant: NonNullable<Awaited<ReturnType<typeof readGrant>>>,
  signal: AbortSignal,
): Promise<ReadRecoveryBasketProduct | undefined> {
  await client.connect();
  const manifest = await client.manifest();
  if (!manifestMatchesGrant(manifest, grant)) return;
  await validateRelease(manifest);
  const capability = manifest.capabilities.find(
    ({ toolDescriptor }) => toolDescriptor.name === "commerce_get_product",
  );
  if (!capability || !grant.selectedCapabilityKeys.includes(capability.key))
    return;
  const descriptor = capability.toolDescriptor;
  if (
    !grant.grantedTools.some(
      (tool) =>
        "capabilityKeys" in tool &&
        tool.capabilityKeys.includes(capability.key) &&
        tool.toolId === descriptor.toolId &&
        tool.toolRevisionId === descriptor.toolRevisionId &&
        tool.definitionVersion === descriptor.definitionVersion,
    )
  )
    return;
  const listed = (await client.tools(signal)).filter(
    ({ name }) => name === capability.key,
  );
  if (
    listed.length !== 1 ||
    canonicalJson(listed[0]!.inputSchema) !==
      canonicalJson(descriptor.inputSchema)
  )
    return;

  return async (pair, candidateSignal) => {
    const result = await client.call(capability.key, pair, candidateSignal);
    const parsed = CommerceToolOutputs.commerce_get_product.safeParse(
      result.status === "OK" ? result.data : null,
    );
    return parsed.success ? parsed.data.product : null;
  };
}
