import {
  canonicalJson,
  CommerceToolOutputs,
  type CommerceTurnIdentity,
} from "@modainteract/moda-interact-shared/commerce";
import {
  ConversationProductPairSchema,
  resolveRecoveryReplyBasketPhoto,
  type ConversationVerifiedProducts,
} from "@modainteract/moda-interact-shared/commerce/presentation";
import { validateRelease, manifestMatchesGrant, readGrant } from "./grants.js";
import { CommerceMcpClient, mcpConfiguration } from "./mcp-client.js";

export async function readFallbackBasketProduct(
  turn: CommerceTurnIdentity,
  lines: unknown,
  platform: ConversationVerifiedProducts["platform"],
  signal: AbortSignal,
  shopDomain: string,
): Promise<ConversationVerifiedProducts | undefined> {
  if (!Array.isArray(lines)) return;
  const pairs = lines.flatMap((item: unknown) => {
    if (!item || typeof item !== "object") return [];
    const line = item as Record<string, unknown>;
    const pair = ConversationProductPairSchema.safeParse({
      productId: line.productId,
      variantId: line.variantId ?? null,
    });
    return pair.success ? [pair.data] : [];
  });
  if (!pairs.length) return;
  const grant = await readGrant(turn);
  if (!grant) return;
  const client = new CommerceMcpClient(mcpConfiguration(), turn, signal, grant);
  try {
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
    if (!grant.grantedTools.some((tool) =>
      "capabilityKeys" in tool &&
      tool.capabilityKeys.includes(capability.key) &&
      tool.toolId === descriptor.toolId &&
      tool.toolRevisionId === descriptor.toolRevisionId &&
      tool.definitionVersion === descriptor.definitionVersion,
    )) return;
    const listed = (await client.tools(signal)).filter(
      ({ name }) => name === capability.key,
    );
    if (listed.length !== 1 ||
        canonicalJson(listed[0]!.inputSchema) !== canonicalJson(descriptor.inputSchema))
      return;

    const found = await resolveRecoveryReplyBasketPhoto({
      basket: pairs,
      hasPresentedProducts: false,
      shopId: turn.shopId,
      shopDomain,
      platform,
      readProduct: async (pair) => {
        if (signal.aborted) return undefined;
        const result = await client.call(capability.key, pair, signal);
        const parsed = CommerceToolOutputs.commerce_get_product.safeParse(
          result.status === "OK" ? result.data : null,
        );
        return parsed.success ? parsed.data.product : null;
      },
    });
    return found?.verifiedProducts;
  } finally {
    await client.close();
  }
}
