import type { FindRecoveryReplyBasketPhoto } from "@modainteract/moda-interact-shared/commerce/presentation";
import { prepareConversationDelivery } from "../conversation-product-media.js";
import { readRecoveryImageTimeoutMs } from "../platform-configuration/delivery-timeouts.js";

type MediaInput = Parameters<typeof prepareConversationDelivery>[0];
type ReadMedia = (
  input: MediaInput,
) => ReturnType<typeof prepareConversationDelivery>;

export async function prepareReplyProductMedia(
  input: MediaInput,
  prepareMedia: ReadMedia,
  findBasketPhoto?: FindRecoveryReplyBasketPhoto,
) {
  const preferred = input.displayedPairs.length
    ? await prepareMedia(input).catch(() => undefined)
    : undefined;
  if (
    preferred?.plan.kind === "IMAGE" ||
    !findBasketPhoto ||
    !input.binding ||
    Array.from(input.body).length > 1024 ||
    input.signal?.aborted
  )
    return { row: preferred };

  const mediaTimeout = await readRecoveryImageTimeoutMs();
  const basket = await findBasketPhoto(
    async (photo, signal) => {
      if (photo.verifiedProducts.shopId !== input.shopId) return;
      const candidate = await prepareMedia({ ...input, ...photo, signal });
      return candidate.plan.kind === "IMAGE" ? candidate : undefined;
    },
    {
      signal: input.signal,
      deadlineAt: Math.min(input.deadlineAt - 1000, Date.now() + mediaTimeout),
    },
  ).catch(() => undefined);
  return {
    row: basket?.result ?? preferred,
    basketPhoto: basket?.photo.verifiedProducts,
  };
}
