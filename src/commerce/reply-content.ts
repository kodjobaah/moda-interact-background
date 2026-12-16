const internalReasoningMarkup =
  /<\/?(?:think|thinking|analysis|reasoning)(?:\s[^>]*|\s*)>|(?:^|\n)[ \t]*(?:\[(?:analysis|reasoning)\]|(?:internal |model )?(?:analysis|reasoning|scratchpad):)/iu;

const internalRecoveryContext =
  /\b(?:trusted (?:recovery )?context|delivery[ -]confirmed metadata|tool (?:call|result) JSON|runner protocol feedback|system (?:prompt|instructions))\b/iu;

const internalRecoveryCodes =
  /\b(?:MESSAGE_SENT|INITIAL_RECOVERY_OUTREACH|HOST_[A-Z_]{3,}|MCP_[A-Z_]{3,})\b/u;

const internalNarration =
  /\b(?:let me|i need to|i should)\s+(?:check|determine|verify|identify)\b[^\n.!?]{0,90}\b(?:the customer(?:'s|’s) (?:latest|last) message|what the customer(?:'s|’s) latest message is|which (?:tool|function) to call)\b/iu;

export function containsInternalReplyContent(text: string): boolean {
  return (
    internalReasoningMarkup.test(text) ||
    internalRecoveryContext.test(text) ||
    internalRecoveryCodes.test(text) ||
    internalNarration.test(text)
  );
}
