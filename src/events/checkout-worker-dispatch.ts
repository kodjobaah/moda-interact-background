import { missingShopifyLookupFields } from "../domain/shopify-checkout-lookup-context.js";
import { SHOPIFY_WEBHOOK_QUEUE_CONTRACTS } from "@modainteract/moda-interact-shared/shopify";
import {
  mapCartActivityContractInput,
  mapCheckoutCreatedContractInput,
  mapCheckoutUpdatedContractInput,
  parseRuntimeShopifyEvent,
} from "./shopify-contract-adapter.js";

/** Keep the consent signal outside checkout-v2/v3 parsing and recovery logic. */
export interface CheckoutQueueHandlers {
  checkoutCreated(
    input: ReturnType<typeof mapCheckoutCreatedContractInput>,
  ): Promise<unknown>;
  checkoutUpdated(
    input: ReturnType<typeof mapCheckoutUpdatedContractInput>,
  ): Promise<unknown>;
  cartActivity(
    input: ReturnType<typeof mapCartActivityContractInput>,
  ): Promise<unknown>;
  consentSync(data: unknown): Promise<unknown>;
}

export type CheckoutDispatchResult = {
  eventType: "checkout-created" | "checkout-updated" | "cart-activity";
  shopId: string;
  checkoutToken?: string;
  missingLookupFields?: ReturnType<typeof missingShopifyLookupFields>;
  result: unknown;
};

export async function dispatchCheckoutQueueJob(
  job: { name: string; data: unknown },
  handlers: CheckoutQueueHandlers,
  onOutcome?: (outcome: CheckoutDispatchResult) => void,
): Promise<void> {
  switch (job.name) {
    case SHOPIFY_WEBHOOK_QUEUE_CONTRACTS.WHATSAPP_CONSENT_SYNC.jobName:
      // Its own Shared schema and current-state synchroniser own validation.
      // Never parse as a checkout event or enqueue a candidate/recovery.
      await handlers.consentSync(job.data);
      return;

    case SHOPIFY_WEBHOOK_QUEUE_CONTRACTS.CHECKOUT_EVENTS.jobName: {
      const event = parseRuntimeShopifyEvent(job.data);
      const input = mapCheckoutCreatedContractInput(event);
      const result = await handlers.checkoutCreated(input);
      onOutcome?.({
        eventType: "checkout-created",
        shopId: event.tenant.shopId,
        missingLookupFields: missingShopifyLookupFields(input),
        ...("checkoutToken" in event.payload &&
        typeof event.payload.checkoutToken === "string"
          ? { checkoutToken: event.payload.checkoutToken }
          : {}),
        result,
      });
      return;
    }

    case SHOPIFY_WEBHOOK_QUEUE_CONTRACTS.CHECKOUT_UPDATED_EVENTS.jobName: {
      const event = parseRuntimeShopifyEvent(job.data);
      const input = mapCheckoutUpdatedContractInput(event);
      const result = await handlers.checkoutUpdated(input);
      onOutcome?.({
        eventType: "checkout-updated",
        shopId: event.tenant.shopId,
        missingLookupFields: missingShopifyLookupFields(input),
        ...("checkoutToken" in event.payload &&
        typeof event.payload.checkoutToken === "string"
          ? { checkoutToken: event.payload.checkoutToken }
          : {}),
        result,
      });
      return;
    }

    case SHOPIFY_WEBHOOK_QUEUE_CONTRACTS.CART_ACTIVITY_EVENTS.jobName: {
      const event = parseRuntimeShopifyEvent(job.data);
      const result = await handlers.cartActivity(
        mapCartActivityContractInput(event),
      );
      onOutcome?.({
        eventType: "cart-activity",
        shopId: event.tenant.shopId,
        ...("checkoutToken" in event.payload &&
        typeof event.payload.checkoutToken === "string"
          ? { checkoutToken: event.payload.checkoutToken }
          : {}),
        result,
      });
      return;
    }

    default:
      // Never include unknown job names or data in error/log output.
      throw new Error("Unknown checkout-events queue job name");
  }
}
