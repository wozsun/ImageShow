import { appendImageTags, imageDevice, imageDraftChange, reverseImageDraftChange } from "@imageshow/shared/browser";
import type {
  ImageDraftDto,
  IngestionCancelItemResultDto,
  IngestionCommitItemInputDto,
  IngestionQueueActionInputDto,
  IngestionQueueActionResultDto,
  IngestionQueueActionTypeDto,
  IngestionSessionPairDto
} from "@imageshow/shared/browser";
import { ApiError } from "../../../core/api-error.ts";
import { mapWithWorkerPool } from "../../../core/concurrency.ts";
import {
  committedIngestionResultForOwner,
  readCommittedIngestionResultsByImageIds
} from "../../read-models/ingestion-results.ts";
import { cancelIngestionSessions } from "../cancel/coordinator.ts";
import { normalizedImageTagSlugsSchema } from "../../metadata-tags.ts";
import { acceptIngestionCommitIntents } from "../commit/intent.ts";
import type { IngestionIrreversibleCoordinator } from "../execution/irreversible-coordinator.ts";
import {
  ingestionSessionPairKey as pairKey,
  type CompletedIngestionReceipt,
  type IngestionSessionPair,
  type IngestionSessionSnapshot,
  type StoredIngestionSession
} from "../sessions/model.ts";
import {
  ingestionSessionIncarnationMismatch,
  type IngestionSessionRepository
} from "../repository.ts";
import { isIngestionVersionConflict } from "../sessions/replies.ts";
import { semanticIngestionSession } from "../sessions/transitions.ts";
import { updateIngestionSessions } from "./session-update.ts";

type ActionItem = IngestionQueueActionResultDto["items"][number];

function pair(session: StoredIngestionSession): IngestionSessionPairDto {
  return {
    session_id: session.session_id,
    image_id: session.image_id
  };
}

function changed(
  session: StoredIngestionSession,
  completedItem?: ActionItem["completed_item"],
  queueRevision?: number
): ActionItem {
  return {
    ...pair(session),
    status: "changed",
    ...(queueRevision !== undefined ? { queue_revision: queueRevision } : {}),
    ...(completedItem ? { completed_item: completedItem } : {})
  };
}

function unchanged(
  session: StoredIngestionSession,
  completedItem?: ActionItem["completed_item"]
): ActionItem {
  return {
    ...pair(session),
    status: "unchanged",
    ...(completedItem ? { completed_item: completedItem } : {})
  };
}

function skipped(
  session: StoredIngestionSession,
  code: string,
  message: string
): ActionItem {
  return { ...pair(session), status: "skipped", code, message };
}

function failedResult(
  session: StoredIngestionSession,
  result: { code?: string; message?: string }
): ActionItem {
  return {
    ...pair(session),
    status: "failed",
    code: result.code,
    message: result.message
  };
}

function failed(session: StoredIngestionSession, error: unknown): ActionItem {
  return failedResult(session, {
    code: error instanceof ApiError ? error.code : "ingestion_action_failed",
    message: error instanceof Error ? error.message : "内容接入队列操作失败"
  });
}

const queueActionMutationAttempts = 8;

function resolveAutomaticClassification(
  session: IngestionSessionSnapshot,
  patch: Partial<ImageDraftDto>
) {
  const prepared = session.prepared;
  if (!prepared) return patch;
  return {
    ...patch,
    ...(patch.device === "auto"
      ? { device: imageDevice(prepared.variants.large.width, prepared.variants.large.height) }
      : {}),
    ...(patch.brightness === "auto" ? { brightness: prepared.detected_brightness } : {})
  };
}

function metadataForAction(
  session: IngestionSessionSnapshot,
  patch: Readonly<Partial<ImageDraftDto>>
) {
  const metadata = { ...session.metadata, ...resolveAutomaticClassification(session, patch) };
  if (patch.tags?.length) {
    const tags = appendImageTags(session.metadata.tags, patch.tags);
    // Each input can be valid separately while its union cannot be submitted
    // or used in a subsequent history action. Leave that card untouched.
    if (!tags || !normalizedImageTagSlugsSchema.safeParse(tags).success) {
      throw new ApiError(400, "invalid_image_tags", "合并后的标签超出单张图片允许的范围");
    }
    metadata.tags = tags;
  }
  return metadata;
}

function restoreMetadata(session: IngestionSessionSnapshot, change: NonNullable<ActionItem["change"]>) {
  // Cards display detected values for auto. Only compare that projection on
  // touched fields and preserve the stored spelling of all untouched fields.
  const current = session.metadata;
  const detected = resolveAutomaticClassification(session, current);
  const expected = resolveAutomaticClassification(session, change.after);
  const after = { ...change.after };
  if (expected.device === detected.device) after.device = current.device;
  if (expected.brightness === detected.brightness) after.brightness = current.brightness;
  return reverseImageDraftChange(current, { before: change.before, after });
}

async function applyMetadataAction(
  input: Readonly<{
    repository: IngestionSessionRepository;
    sessions: readonly StoredIngestionSession[];
    request: IngestionQueueActionInputDto;
    assertScope: () => unknown;
  }>
) {
  const changes = input.request.action === "restore_metadata"
    ? new Map(input.request.items?.map((item) => [pairKey(item), item.change]))
    : null;
  const flush = new Set<() => void>();
  return mapWithWorkerPool(input.sessions, 10, async (initialSession): Promise<ActionItem> => {
    try {
      let session = initialSession;
      for (let attempt = 0; attempt < queueActionMutationAttempts; attempt += 1) {
        input.assertScope();
        if (session.status === "completed" || session.status === "discarded") {
          return skipped(
            session,
            "ingestion_action_predicate_changed",
            "当前任务已不再保存可修改草稿"
          );
        }
        if (session.commit) {
          return skipped(
            session,
            "ingestion_action_predicate_changed",
            "当前任务的提交意图已经冻结"
          );
        }
        const change = changes?.get(pairKey(session));
        if (changes && !change) return skipped(session, "missing_change", "缺少当前任务的属性变化");
        const metadata = change
          ? restoreMetadata(session, change)
          : metadataForAction(session, input.request.metadata ?? {});
        const applied = imageDraftChange(session.metadata, metadata);
        if (change && !applied) {
          return skipped(session, "draft_changed", "草稿已变化，已保留当前值");
        }
        const next = semanticIngestionSession(session, { metadata });
        try {
          const result = await input.repository.mutateSemantic(
            session,
            session.version,
            next,
            Date.now(),
            applied && (input.request.record_history || input.request.history_id)
              ? { metadataBatch: { patch: applied.after, flush } }
              : {}
          );
          if (!result.changed) return unchanged(result.session);
          return {
            ...changed(result.session, undefined, change ? result.session.last_semantic_revision : undefined),
            ...(applied ? { change: applied } : {})
          };
        } catch (error) {
          if (!isIngestionVersionConflict(error)
            || attempt === queueActionMutationAttempts - 1) {
            throw error;
          }
        }

        input.assertScope();
        const current = await input.repository.readSession(
          session.owner,
          session.session_id
        );
        if (!current
          || current.image_id.toLowerCase() !== session.image_id.toLowerCase()) {
          return skipped(
            initialSession,
            "ingestion_action_predicate_changed",
            "当前任务身份已经变化或不再存在"
          );
        }
        session = current;
      }
      throw new Error("Ingestion metadata action exhausted its mutation attempts");
    } catch (error) {
      return failed(initialSession, error);
    }
  }).finally(() => {
    for (const send of flush) send();
  });
}

function commitInput(
  session: IngestionSessionSnapshot,
  actionRequestId: string
): IngestionCommitItemInputDto {
  if (!session.prepared) {
    throw new ApiError(409, "invalid_ingestion_state", "图片尚未准备完成");
  }
  if (session.commit?.commit_request_id === actionRequestId) {
    return {
      ...pair(session),
      expected_version: session.version,
      expected_md5: session.commit.expected_md5,
      commit_request_id: actionRequestId,
      duplicate_decision: session.commit.duplicate_decision,
      metadata: session.commit.metadata
    };
  }
  return {
    ...pair(session),
    expected_version: session.version,
    expected_md5: session.prepared.variants.large.md5,
    commit_request_id: actionRequestId,
    duplicate_decision: session.duplicate_decision ?? "upload",
    metadata: session.metadata
  };
}

async function commitReadyAction(
  input: Readonly<{
    repository: IngestionSessionRepository;
    owner: string;
    sessions: readonly StoredIngestionSession[];
    actionRequestId: string;
    capturedRevision: number;
    assertScope: () => unknown;
  }>
) {
  const results = new Map<string, ActionItem>();
  const selected: Array<{
    session: IngestionSessionSnapshot;
    request: IngestionCommitItemInputDto;
    retry: boolean;
  }> = [];
  const completedRetries = input.sessions.filter(
    (session) =>
      session.status === "completed"
      && session.commit_request_id === input.actionRequestId
  ) as CompletedIngestionReceipt[];
  if (completedRetries.length) {
    input.assertScope();
    const committed = await readCommittedIngestionResultsByImageIds(
      completedRetries.map((session) => session.image_id)
    );
    for (const session of completedRetries) {
      const committedResult = committedIngestionResultForOwner(
        committed,
        session.image_id,
        input.owner
      );
      if (committedResult) {
        results.set(
          pairKey(session),
          unchanged(session, committedResult.item)
        );
      } else {
        try {
          await input.repository.deleteSession(session, session.version);
          results.set(pairKey(session), changed(session));
        } catch (error) {
          results.set(pairKey(session), failed(session, error));
        }
      }
    }
  }

  for (const session of input.sessions) {
    if (results.has(pairKey(session))) continue;
    if (session.status === "completed" || session.status === "discarded") {
      results.set(
        pairKey(session),
        skipped(
          session,
          "ingestion_action_predicate_changed",
          "当前任务已不再处于可提交状态"
        )
      );
      continue;
    }
    const retry = session.commit?.commit_request_id === input.actionRequestId;
    if (!retry && session.last_semantic_revision > input.capturedRevision) {
      results.set(
        pairKey(session),
        skipped(
          session,
          "ingestion_action_state_changed",
          "任务在操作确认后已发生变化"
        )
      );
      continue;
    }
    const ready =
      session.status === "ready" &&
      Boolean(session.prepared) &&
      (!session.prepared?.duplicate_count
        || Boolean(session.duplicate_decision));
    if (!retry && !ready) {
      results.set(
        pairKey(session),
        skipped(
          session,
          "ingestion_action_predicate_changed",
          "当前任务已不再处于可提交状态"
        )
      );
      continue;
    }
    try {
      selected.push({
        session,
        request: commitInput(session, input.actionRequestId),
        retry
      });
    } catch (error) {
      results.set(pairKey(session), failed(session, error));
    }
  }

  if (selected.length) {
    input.assertScope();
    const accepted = await acceptIngestionCommitIntents(
      input.repository,
      input.owner,
      selected.map((item) => item.request)
    );
    accepted.forEach((result, index) => {
      const selectedItem = selected[index]!;
      if (result.status === "failed") {
        results.set(pairKey(selectedItem.session), failedResult(selectedItem.session, result));
        return;
      }
      if (result.status === "completed") {
        results.set(
          pairKey(selectedItem.session),
          selectedItem.retry
            ? unchanged(selectedItem.session, result.completed_item)
            : changed(selectedItem.session, result.completed_item)
        );
        return;
      }
      results.set(
        pairKey(selectedItem.session),
        selectedItem.retry
          ? unchanged(selectedItem.session)
          : changed(selectedItem.session)
      );
    });
  }
  return input.sessions.map((session) => results.get(pairKey(session))!);
}

async function retryFailedAction(
  input: Readonly<{
    repository: IngestionSessionRepository;
    owner: string;
    sessions: readonly StoredIngestionSession[];
    capturedRevision: number;
    assertScope: () => unknown;
  }>
) {
  // The watermark freezes both membership and state. Do not recapture a task
  // that another window retried, edited or completed while this action ran.
  return mapWithWorkerPool(input.sessions, 10, async (session): Promise<ActionItem> => {
    if (session.last_semantic_revision > input.capturedRevision || session.status !== "failed") {
      return skipped(session, "ingestion_action_state_changed", "任务已变化，不属于本轮失败重试");
    }
    try {
      input.assertScope();
      if (session.commit) {
        const [result] = await acceptIngestionCommitIntents(input.repository, input.owner, [
          commitInput(session, session.commit.commit_request_id)
        ]);
        if (result.status === "failed") return failedResult(session, result);
        return changed(session, result.status === "completed" ? result.completed_item : undefined);
      }
      const [result] = await updateIngestionSessions(input.repository, input.owner, [
        {
          ...pair(session),
          expected_version: session.version,
          retry_prepare: true
        }
      ]);
      if (result.status === "failed") return failedResult(session, result);
      return changed(session, undefined, result.last_semantic_revision);
    } catch (error) {
      return failed(session, error);
    }
  });
}

function cancelPredicate(
  action: IngestionQueueActionTypeDto,
  session: StoredIngestionSession
) {
  if (action === "clear_queue") return session.status !== "discarded";
  if (action === "clear_completed") return session.status === "completed";
  if (session.status === "completed" || session.status === "discarded") {
    return false;
  }
  if (action === "clear_duplicate_pending") {
    return (
      session.status === "ready" &&
      Boolean(session.prepared?.duplicate_count) &&
      !session.duplicate_decision
    );
  }
  if (action === "clear_uncommitted") {
    return session.status !== "committing" && session.status !== "resolving";
  }
  return false;
}

function cancelActionSkip(
  action: IngestionQueueActionTypeDto,
  capturedRevision: number,
  session: StoredIngestionSession
) {
  if (action !== "clear_queue"
    && session.last_semantic_revision > capturedRevision) {
    return skipped(
      session,
      "ingestion_action_state_changed",
      "任务在操作确认后已发生变化"
    );
  }
  if (!cancelPredicate(action, session)) {
    return skipped(
      session,
      "ingestion_action_predicate_changed",
      "任务不再符合当前清理条件"
    );
  }
  return null;
}

async function clearQueueAction(
  input: Readonly<{
    repository: IngestionSessionRepository;
    coordinator: IngestionIrreversibleCoordinator;
    owner: string;
    sessions: readonly StoredIngestionSession[];
    action: IngestionQueueActionTypeDto;
    capturedRevision: number;
    abortActive: (pair: IngestionSessionPair) => void | Promise<unknown>;
    assertScope: () => unknown;
  }>
) {
  const results = new Map<string, ActionItem>();
  const selected: StoredIngestionSession[] = [];
  for (const session of input.sessions) {
    const skip = cancelActionSkip(
      input.action,
      input.capturedRevision,
      session
    );
    if (skip) {
      results.set(pairKey(session), skip);
      continue;
    }
    selected.push(session);
  }

  const deleteCompleted = async (completed: readonly CompletedIngestionReceipt[]) => {
    if (!completed.length) return;
    input.assertScope();
    const committed = await readCommittedIngestionResultsByImageIds(
      completed.map((session) => session.image_id)
    );
    await mapWithWorkerPool(completed, 10, async (session) => {
      try {
        input.assertScope();
        await input.repository.deleteSession(session, session.version);
        const committedResult = committedIngestionResultForOwner(
          committed,
          session.image_id,
          input.owner
        );
        results.set(
          pairKey(session),
          changed(session, committedResult?.item)
        );
      } catch (error) {
        results.set(pairKey(session), failed(session, error));
      }
    });
  };

  await deleteCompleted(
    selected.filter((session) => session.status === "completed") as CompletedIngestionReceipt[]
  );

  const active = selected.filter(
    (session): session is IngestionSessionSnapshot =>
      session.status !== "completed" && session.status !== "discarded"
  );
  if (active.length) {
    const recordCancelResult = async (
      session: IngestionSessionSnapshot,
      result: IngestionCancelItemResultDto
    ) => {
      if (result.status === "discarded") {
        results.set(
          pairKey(session),
          changed(session, undefined, result.queue_revision)
        );
        return;
      }
      if (result.status === "resolving") {
        results.set(
          pairKey(session),
          skipped(
            session,
            "ingestion_action_resolving",
            "数据库事务已经开始，任务将保留到结果明确"
          )
        );
        return;
      }
      if (result.status === "failed") {
        results.set(pairKey(session), failedResult(session, result));
        return;
      }
      try {
        input.assertScope();
        const current = await input.repository.readSession(
          input.owner,
          session.session_id
        );
        if (
          current?.status === "completed" &&
          current.image_id.toLowerCase() === session.image_id.toLowerCase()
        ) {
          await input.repository.deleteSession(current, current.version);
          results.set(
            pairKey(session),
            changed(session, result.completed_item)
          );
        } else {
          results.set(
            pairKey(session),
            unchanged(session, result.completed_item)
          );
        }
      } catch (error) {
        results.set(pairKey(session), failed(session, error));
      }
    };

    let pending = active.map((session) => ({ initial: session, session }));
    for (let attempt = 0; pending.length && attempt < queueActionMutationAttempts; attempt += 1) {
      input.assertScope();
      const cancelled = await cancelIngestionSessions(
        input.repository,
        input.coordinator,
        input.owner,
        pending.map(({ session }) => ({
          ...pair(session),
          expected_version: session.version
        })),
        input.abortActive
      );
      const versionConflicts: typeof pending = [];
      for (const [index, result] of cancelled.entries()) {
        const target = pending[index]!;
        if (
          result.status === "failed" &&
          result.code === "ingestion_version_conflict" &&
          attempt < queueActionMutationAttempts - 1
        ) {
          versionConflicts.push(target);
        } else {
          await recordCancelResult(target.initial, result);
        }
      }
      if (!versionConflicts.length) break;

      input.assertScope();
      const refreshed = await input.repository.readSessions(
        input.owner,
        versionConflicts.map(({ initial }) => pair(initial))
      );
      const nextPending: typeof pending = [];
      const newlyCompleted: CompletedIngestionReceipt[] = [];
      for (const [index, target] of versionConflicts.entries()) {
        const current = refreshed[index];
        if (
          !current ||
          current === ingestionSessionIncarnationMismatch ||
          current.image_id.toLowerCase() !== target.initial.image_id.toLowerCase()
        ) {
          results.set(
            pairKey(target.initial),
            skipped(
              target.initial,
              "ingestion_action_predicate_changed",
              "当前任务身份已经变化或不再存在"
            )
          );
          continue;
        }
        const skip = cancelActionSkip(
          input.action,
          input.capturedRevision,
          current
        );
        if (skip) {
          results.set(pairKey(target.initial), skip);
        } else if (current.status === "completed") {
          newlyCompleted.push(current);
        } else if (current.status !== "discarded") {
          nextPending.push({ initial: target.initial, session: current });
        }
      }
      await deleteCompleted(newlyCompleted);
      pending = nextPending;
    }
  }
  return input.sessions.map((session) => results.get(pairKey(session))!);
}

export function executeIngestionQueueActionBatch(
  input: Readonly<{
    repository: IngestionSessionRepository;
    coordinator: IngestionIrreversibleCoordinator;
    owner: string;
    request: IngestionQueueActionInputDto;
    sessions: readonly StoredIngestionSession[];
    capturedRevision: number;
    abortActive: (pair: IngestionSessionPair) => void | Promise<unknown>;
    assertScope: () => unknown;
  }>
) {
  if (input.request.action === "apply_metadata" || input.request.action === "restore_metadata") {
    return applyMetadataAction({
      repository: input.repository,
      sessions: input.sessions,
      request: input.request,
      assertScope: input.assertScope
    });
  }
  if (input.request.action === "commit_ready") {
    return commitReadyAction({
      repository: input.repository,
      owner: input.owner,
      sessions: input.sessions,
      actionRequestId: input.request.action_request_id,
      capturedRevision: input.capturedRevision,
      assertScope: input.assertScope
    });
  }
  if (input.request.action === "retry_failed") {
    return retryFailedAction({
      repository: input.repository,
      owner: input.owner,
      sessions: input.sessions,
      capturedRevision: input.capturedRevision,
      assertScope: input.assertScope
    });
  }
  return clearQueueAction({
    repository: input.repository,
    coordinator: input.coordinator,
    owner: input.owner,
    sessions: input.sessions,
    action: input.request.action,
    capturedRevision: Math.min(
      input.capturedRevision,
      input.request.max_semantic_revision ?? input.capturedRevision
    ),
    abortActive: input.abortActive,
    assertScope: input.assertScope
  });
}
