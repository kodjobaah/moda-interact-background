import type { ResolvedLiveBudget } from "../commerce/live-budget.js";
import type { ConversationTurnLease } from "../services/conversation-turn-lease.js";
import {
  createLogger,
  type StructuredLogger,
} from "@modainteract/moda-interact-shared/logging";
import type { CommerceModelInvoker } from "@modainteract/moda-interact-shared/commerce/runner";
import { observeAgentInvocation } from "@modainteract/moda-interact-shared/observability/genai";
import prisma from "../lib/db.js";
import { executeCommerceHost } from "../commerce/host.js";
import { readCanonicalCredentialKeyring as readCommerceCredentialKeyring } from "../commerce/credential-keyring.js";
import { resolveCommerceEnvironment } from "../commerce/model-environment.js";
import {
  createOpenRouterCredentialResolver,
  type OpenRouterCredentialResolver,
} from "../commerce/openrouter-credential.js";
import { createProductionCommerceModelInvoker } from "../commerce/production-model.js";
import type { RecoveryAgentContext } from "./types.js";
export type CommerceAgentDependencies = {
  model?: CommerceModelInvoker;
  signal?: AbortSignal;
  turnLease?: ConversationTurnLease;
  resolvedBudget?: ResolvedLiveBudget;
  logger?: StructuredLogger;
  db?: typeof prisma;
  credentialResolver?: OpenRouterCredentialResolver;
};
export async function runCommerceAgent(
  context: RecoveryAgentContext,
  dependencies: CommerceAgentDependencies = {},
) {
  return observeAgentInvocation(
    { agentName: "commerce-agent" },
    async () => {
      const environment = resolveCommerceEnvironment();
      const db = dependencies.db ?? prisma;
      const logger =
        dependencies.logger ??
        createLogger({
          serviceName: "moda-messaging-worker",
          environment,
        });
      let model = dependencies.model;
      let modelSelection;
      if (!model) {
        const credentialResolver =
          dependencies.credentialResolver ??
          createOpenRouterCredentialResolver({
            db,
            keyring: await readCommerceCredentialKeyring(),
          });
        const productionModel = await createProductionCommerceModelInvoker({
          db,
          environment,
          shopId: context.shopId,
          credentialResolver,
          logger,
          conversationId: context.conversation.conversationId,
          inboundVersion: context.conversation.version,
        });
        model = productionModel;
        modelSelection = productionModel.selection;
      }
      return executeCommerceHost(context, {
        model,
        logger,
        ...(modelSelection ? { modelSelection } : {}),
        ...(dependencies.resolvedBudget
          ? { resolvedBudget: dependencies.resolvedBudget }
          : {}),
        ...(dependencies.signal ? { signal: dependencies.signal } : {}),
        ...(dependencies.turnLease
          ? { turnLease: dependencies.turnLease }
          : {}),
      });
    },
    {
      mapException: () => ({
        name: "CommerceAgentError",
        message: "Commerce agent invocation failed",
      }),
    },
  );
}
