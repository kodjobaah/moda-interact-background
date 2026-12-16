import { describe, expect, it } from "vitest";
import { containsInternalReplyContent } from "../../../src/commerce/reply-content.js";

describe("customer-facing recovery replies", () => {
  it.each([
    "Let me check what the customer's latest message is. The trusted context shows a checkout recovery conversation.",
    "The checkout status is MESSAGE_SENT.",
    "Hi Gill!\n<think>Read the delivery data.</think>",
    "[analysis] Check tool availability.",
    "I see from the delivery confirmed metadata that an automated template was sent.",
    "I need to determine which tool to call.",
  ])("rejects internal content in %s", (text) => {
    expect(containsInternalReplyContent(text)).toBe(true);
  });

  it.each([
    "Let me check if we have that size.",
    "At checkout, select Add a note to your order and start with GIFT NOTE:. Keep it to 80 characters or fewer.",
    "I couldn't verify that the delivery was confirmed.",
  ])("allows customer-facing language in %s", (text) => {
    expect(containsInternalReplyContent(text)).toBe(false);
  });
});
