import { randomBytes } from "node:crypto";
import type {
  ImageDraftChangeDto,
  IngestionQueueActionInputDto,
  IngestionQueueActionResultDto,
  IngestionSessionPairDto
} from "@imageshow/shared/browser";
import { logger } from "../../../core/logger.ts";
import type { IngestionSessionRepository } from "../repository.ts";
import { ingestionDraftHistoryKey } from "../sessions/keys.ts";
import { ingestionSessionPairKey } from "../sessions/model.ts";

type Entry = IngestionSessionPairDto & { change: ImageDraftChangeDto };
type Result = IngestionQueueActionResultDto;

export async function withDraftHistory(
  repository: IngestionSessionRepository,
  session: Readonly<{ id: string; username: string }>,
  request: IngestionQueueActionInputDto,
  execute: (resolved: IngestionQueueActionInputDto) => Promise<Result>
): Promise<Result> {
  if (!request.record_history && !request.history_id) return execute(request);

  const key = ingestionDraftHistoryKey(session.username, session.id, request.queue);
  const previous: Entry[] = [];
  if (request.history_id) {
    // The action replay layer owns duplicate requests. A different request
    // cannot concurrently apply the same receipt, even from a second tab.
    const body = await repository.takeDraftHistory(key, request.history_id);
    if (!body) return { processed: 0, changed: 0, failed: 0, items: [], history_expired: true };
    previous.push(...JSON.parse(body));
  }
  let result: Result;
  try {
    result = await execute(request.history_id ? { ...request, items: previous } : request);
  } catch (error) {
    if (request.history_id) {
      await repository.saveDraftHistory(key, request.history_id, JSON.stringify(previous));
    }
    throw error;
  }

  const original = new Map(previous.map((entry) => [ingestionSessionPairKey(entry), entry]));
  const applied: Entry[] = [];
  const retry: Entry[] = [];
  const failures: Result["items"] = [];
  let skipped = 0;
  let revision = 0;
  for (const item of result.items) {
    const prior = original.get(ingestionSessionPairKey(item));
    if (item.status === "failed") {
      failures.push(item);
      if (prior) retry.push(prior);
    } else if (item.change) {
      const { session_id, image_id, change } = item;
      applied.push({ session_id, image_id, change });
      if (prior && Object.keys(change.before).length < Object.keys(prior.change.before).length) skipped++;
    } else if (prior || item.status === "skipped") {
      skipped++;
    }
    revision = Math.max(revision, item.queue_revision ?? 0);
  }

  // Only the successful fields can be redone. If history storage is full,
  // return their exact changes to the browser instead of losing the undo.
  const save = async (entries: Entry[]) => {
    if (!entries.length) return undefined;
    const id = randomBytes(24).toString("base64url");
    try {
      if (await repository.saveDraftHistory(key, id, JSON.stringify(entries))) return id;
    } catch {
      logger.warn("ingestion_draft_history_unavailable", { count: entries.length });
    }
    return undefined;
  };
  const historyId = await save(applied);
  const retryId = await save(retry);
  if (retry.length && !retryId) {
    for (const failure of failures) failure.change = original.get(ingestionSessionPairKey(failure))?.change;
  }
  return {
    ...result,
    items: applied.length && !historyId
      ? result.items.filter((item) => item.status === "failed" || item.change)
      : failures,
    ...(historyId ? { history_id: historyId } : {}),
    ...(retryId ? { retry_history_id: retryId } : {}),
    ...(revision ? { queue_revision: revision } : {}),
    ...(skipped ? { skipped } : {})
  };
}
