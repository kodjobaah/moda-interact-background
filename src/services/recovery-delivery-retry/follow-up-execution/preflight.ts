import type { Ports } from "./ports.js";
import type { Recovery } from "./queries.js";

export async function readFollowUpRetryPreflight(
  ports: Ports,
  clock: () => Date,
  recovery: Recovery,
  recipient: string,
) {
  if (
    !recovery.conversation ||
    !recovery.customerId ||
    recovery.status !== "MESSAGE_SENT" ||
    recovery.completedAt ||
    recovery.expiredAt ||
    !/^[1-9][0-9]{6,14}$/.test(recipient)
  )
    return { kind: "held", reason: "recovery-ineligible" } as const;
  if (recovery.shop.platform === "WOOCOMMERCE") {
    if (
      (
        await ports.wooOrders.read({
          shopId: recovery.shopId,
          checkoutToken: recovery.checkoutToken,
        })
      ).kind !== "none-observed"
    )
      return { kind: "held", reason: "woo-observed-order-terminal" } as const;
  } else if (recovery.shop.platform === "SHOPIFY") {
    if (
      await ports.shopifyOrders.hasOrderProcessed(
        recovery.shopId,
        recovery.checkoutToken,
      )
    )
      return {
        kind: "held",
        reason: "shopify-observed-order-terminal",
      } as const;
  } else return { kind: "held", reason: "platform-unsupported" } as const;
  const execution = await ports.execution.evaluate(
    recovery.shopId,
    recovery.shop.status,
    "recovery",
  );
  if (!execution.allowed)
    return { kind: "held", reason: execution.reason } as const;
  if (
    (await ports.suppression.evaluate(recovery.shopId, recipient, clock()))
      .kind !== "allowed"
  )
    return { kind: "held", reason: "recipient-suppressed" } as const;
  const owner = await ports.ownership.readTurnOwnership(
    recovery.conversation.id,
  );
  if (
    !owner ||
    owner.shopId !== recovery.shopId ||
    owner.recoveryId !== recovery.id ||
    owner.mode !== "AI"
  )
    return { kind: "held", reason: "owner-ineligible" } as const;
  const consent = await ports.consent.preflight({
    shopId: recovery.shopId,
    recoveryId: recovery.id,
    recipient,
  });
  if (consent.kind !== "allowed" || !consent.snapshot)
    return {
      kind: "held",
      reason:
        consent.kind === "denied" ? consent.reason : "consent-unavailable",
    } as const;
  return {
    kind: "ready",
    revision: owner.revision,
    consent: consent.snapshot,
  } as const;
}
