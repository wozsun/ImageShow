import {
  ingestionBatchHardLimit,
  type IngestionQueueActionInputDto,
  type IngestionQueueActionResultDto
} from "@imageshow/shared/browser";
import type { AdminSession } from "../../../core/http/admin-session-context.ts";
import {
  replayIngestionQueueActionBatch,
  requireIngestionActionScope
} from "./action-scope.ts";
import type { IngestionIrreversibleCoordinator } from "../execution/irreversible-coordinator.ts";
import { withDraftHistory } from "./draft-history.ts";
import { executeIngestionQueueActionBatch } from "./action-handlers.ts";
import {
  resolveIngestionQueueActionCursor,
  signIngestionQueueActionContinuation
} from "./action-protocol.ts";
import type { IngestionSessionPair } from "../sessions/model.ts";
import {
  ingestionSessionIncarnationMismatch,
  type IngestionSessionRepository
} from "../repository.ts";
import type { IngestionTokenService } from "../sessions/token-service.ts";

function actionScopeChecker(
  input: Readonly<{
    actionScope: string;
    session: Pick<AdminSession, "id" | "username">;
    queue: "upload" | "import";
  }>
) {
  return () =>
    requireIngestionActionScope({
      id: input.actionScope,
      sessionId: input.session.id,
      owner: input.session.username,
      queue: input.queue
    });
}

export async function runIngestionQueueAction(
  input: Readonly<{
    repository: IngestionSessionRepository;
    coordinator: IngestionIrreversibleCoordinator;
    tokens: IngestionTokenService;
    session: Pick<AdminSession, "id" | "username">;
    actionScope: string;
    request: IngestionQueueActionInputDto;
    abortActive: (pair: IngestionSessionPair) => void | Promise<unknown>;
  }>
): Promise<IngestionQueueActionResultDto> {
  const resolved = resolveIngestionQueueActionCursor(input);
  const assertScope = actionScopeChecker({
    actionScope: input.actionScope,
    session: input.session,
    queue: input.request.queue
  });
  return replayIngestionQueueActionBatch({
    id: input.actionScope,
    sessionId: input.session.id,
    owner: input.session.username,
    queue: input.request.queue,
    actionRequestId: input.request.action_request_id,
    requestFingerprint: [
      input.request.action,
      resolved.payloadHash,
      resolved.watermarkHash
    ].join(
      "\0"
    ),
    cursor: resolved.cursor,
    ...(input.request.continuation
      ? { continuation: input.request.continuation }
      : {}),
    execute: () => withDraftHistory(input.repository, input.session, input.request, async (request) => {
      assertScope();
      const exactSessions = request.items
        ? await input.repository.readSessions(input.session.username, request.items)
        : null;
      if (request.action === "restore_metadata" && !exactSessions) {
        throw new Error("Draft history requires an exact task list");
      }
      const skipped: IngestionQueueActionResultDto["items"] = [];
      const scanned =
        exactSessions && request.items
          ? {
              items: exactSessions.flatMap((session, index) => {
                if (
                  !session ||
                  session === ingestionSessionIncarnationMismatch ||
                  session.queue !== request.queue
                ) {
                  skipped.push({
                    session_id: request.items![index]!.session_id,
                    image_id: request.items![index]!.image_id,
                    status: "skipped",
                    code: "ingestion_action_predicate_changed",
                    message: "任务身份已变化或不属于当前队列"
                  });
                  return [];
                }
                return [session];
              }),
              nextCursor: null
            }
          : await input.repository.scanAction(
              input.session.username,
              request.queue,
              resolved.watermark.max_accepted_order,
              resolved.cursor,
              request.action === "apply_metadata" ? ingestionBatchHardLimit : undefined
            );
      assertScope();
      const items = await executeIngestionQueueActionBatch({
        repository: input.repository,
        coordinator: input.coordinator,
        owner: input.session.username,
        request,
        sessions: scanned.items,
        capturedRevision: resolved.watermark.captured_queue_revision,
        abortActive: input.abortActive,
        assertScope
      });
      items.push(...skipped);
      assertScope();
      const continuation = signIngestionQueueActionContinuation({
        tokens: input.tokens,
        nextCursor: scanned.nextCursor,
        request,
        resolved
      });
      return {
        processed: items.length,
        changed: items.filter((item) => item.status === "changed").length,
        failed: items.filter((item) => item.status === "failed").length,
        ...(continuation ? { continuation } : {}),
        items
      };
    })
  });
}
