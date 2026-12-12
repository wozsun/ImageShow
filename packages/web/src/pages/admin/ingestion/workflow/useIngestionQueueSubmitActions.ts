import { useCallback } from "react";
import { ingestionBatchHardLimit, type IngestionSessionPairDto } from "@imageshow/shared/browser";
import type { DraftRecorder } from "./useIngestionDraftHistory.js";
import {
  imageAttributeClearPatch,
  type PrepareImageAttributeClear
} from "../../../../lib/image-draft.js";
import type { FrozenIngestionQueueAction } from "../queue/useIngestionQueueActions.js";
import type { IngestionJob, IngestionAttributeDefaults } from "../queue/model/ingestion-job.js";

import { ingestionAttributeDefaultsActionMetadata } from "../queue/model/ingestion-attribute-policy.js";
import { ingestionJobCanStartCommit } from "../queue/model/ingestion-queue-state.js";
import type { IngestionQueueController } from "../queue/useIngestionQueue.js";
import type { CapturedServerAction } from "./ingestion-workflow-action-model.js";

export function useIngestionQueueSubmitActions({
  queue,
  defaults,
  commitJobs,
  onDone,
  captureServerAction
}: {
  queue: IngestionQueueController;
  defaults: IngestionAttributeDefaults;
  commitJobs: (jobs: IngestionJob[]) => Promise<boolean>;
  onDone: () => void;
  captureServerAction: (
    action: Parameters<IngestionQueueController["actions"]["freeze"]>[0],
    required: boolean,
    metadata?: Parameters<IngestionQueueController["actions"]["freeze"]>[1]
  ) => CapturedServerAction;
}) {
  const applyDefaultsToQueue = useCallback(async (record?: DraftRecorder, resume?: FrozenIngestionQueueAction) => {
    const options = { blockUi: false, onBatchResult: record?.batch, onUnconfirmed: record?.onUnconfirmed };
    if (resume) {
      // Replay the same page without reapplying local edits or expanding the scope.
      await queue.actions.run(resume, queue.flushPendingUpdates, options);
      return;
    }
    const summary = queue.server.summary;
    const serverAction = captureServerAction(
      "apply_metadata",
      queue.server.status !== "ready" ||
        !summary ||
        summary.unfinished - summary.committing - summary.resolving > 0,
      ingestionAttributeDefaultsActionMetadata(defaults)
    );
    if (serverAction.required && !serverAction.frozen) {
      queue.server.refresh();
      return;
    }
    const localJobs = queue.captureBrowserActionJobs(() => true);
    const recordLocal = record?.captureLocal();
    queue.applyDefaultsToLocalJobs(defaults, localJobs);
    recordLocal?.();
    if (serverAction.frozen) {
      await queue.actions.run(
        serverAction.frozen,
        queue.flushPendingUpdates,
        options
      );
    } else {
      await queue.flushPendingUpdates().catch(() => undefined);
    }
  }, [
    captureServerAction,
    defaults,
    queue.actions,
    queue.applyDefaultsToLocalJobs,
    queue.captureBrowserActionJobs,
    queue.flushPendingUpdates,
    queue.server.refresh,
    queue.server.status,
    queue.server.summary
  ]);

  const commitReadyJobs = useCallback(async () => {
    const capturedServerAction = captureServerAction(
      "commit_ready",
      queue.server.status !== "ready"
        || !queue.server.summary
        || queue.server.summary.ready > 0
    );
    if (capturedServerAction.required && !capturedServerAction.frozen) {
      queue.server.refresh();
      return;
    }
    const serverAction = capturedServerAction.frozen;
    // Saving a pending draft advances it past the click watermark. Submit
    // those exact ready cards with their new versions, alongside handoffs.
    const localJobs = queue.captureBrowserActionJobs(
      (job) => ingestionJobCanStartCommit(job, job.commitIntent ? "resume" : "new"),
      true
    );
    if (!serverAction) {
      if (localJobs.length && await commitJobs(localJobs)) onDone();
      return;
    }
    let localCommitted = false;
    const prepareCommit = async () => {
      localCommitted = await commitJobs(localJobs);
      if (!localCommitted && queue.hasPendingDraftUpdates()) {
        throw new Error("草稿尚未同步，请重试提交");
      }
    };
    const result = await queue.actions.run(
      serverAction,
      localJobs.length ? prepareCommit : queue.flushPendingUpdates,
      {
        onSettled: async () => {
          // HTTP acknowledgement can precede the SSE summary. Keep the action
          // locked until the existing read owner adopts a post-action snapshot.
          await queue.server.recoverAfterSuccessfulAction().catch(() => undefined);
          return true;
        }
      }
    );
    if (localCommitted || (result?.changed ?? 0) > 0) onDone();
  }, [
    onDone,
    captureServerAction,
    commitJobs,
    queue.actions,
    queue.captureBrowserActionJobs,
    queue.flushPendingUpdates,
    queue.hasPendingDraftUpdates,
    queue.server.refresh,
    queue.server.recoverAfterSuccessfulAction,
    queue.server.summary?.ready,
    queue.server.status
  ]);

  const prepareAttributeClear = (
    field: Parameters<PrepareImageAttributeClear>[0],
    record?: DraftRecorder
  ) => {
    const summary = queue.server.summary;
    const metadata = imageAttributeClearPatch(field);
    const frozen = queue.actions.freeze("apply_metadata", metadata);
    if (!frozen || !summary) {
      queue.server.refresh();
      return null;
    }
    const local = queue.captureLocalAttributeClear(field, queue.server.lastAcceptedOrder ?? 0);
    const pending: Array<{
      frozen: FrozenIngestionQueueAction;
      retryItems?: IngestionSessionPairDto[];
    }> = summary.unfinished - summary.committing - summary.resolving > 0
      ? [{ frozen }]
      : [];
    let prepared = false;
    let disposed = false;
    return {
      count: queue.uncommittedCount,
      maximumCount: true,
      dispose: () => {
        disposed = true;
        local.dispose();
      },
      apply: async () => {
        if (disposed) throw new Error("当前清空范围已失效，请重新选择");
        if (!prepared) {
          const recordLocal = record?.captureLocal();
          const pairs = local.apply();
          recordLocal?.();
          const exactBatches: typeof pending = [];
          for (let offset = 0; offset < pairs.length; offset += ingestionBatchHardLimit) {
            const exact = queue.actions.freeze("apply_metadata", metadata);
            if (
              !exact ||
              exact.actionScope !== frozen.actionScope ||
              exact.connectionGeneration !== frozen.connectionGeneration
            ) {
              throw new Error("队列连接已变化，请重新选择清空范围");
            }
            exactBatches.push({
              frozen: { ...exact, items: pairs.slice(offset, offset + ingestionBatchHardLimit) }
            });
          }
          pending.push(...exactBatches);
          prepared = true;
          local.dispose();
        }
        if (!pending.length) await queue.flushPendingUpdates();
        while (pending.length) {
          const current = pending[0]!;
          if (current.retryItems) {
            const retry = queue.actions.freeze("apply_metadata", metadata);
            if (
              !retry ||
              retry.actionScope !== frozen.actionScope ||
              retry.connectionGeneration !== frozen.connectionGeneration
            ) {
              throw new Error("队列连接已变化，请重新选择清空范围");
            }
            current.frozen = { ...retry, items: current.retryItems };
            current.retryItems = undefined;
          }
          const result = await queue.actions.run(current.frozen, queue.flushPendingUpdates, {
            onBatchResult: record?.batch
          });
          if (!result) throw new Error("队列操作结果尚未确认，请重试；已完成的修改会保留");
          const failures = result.items.filter((item) => item.status === "failed");
          if (failures.length) {
            // Retry only failed identities. Successful members and tasks added
            // after confirmation are never recaptured by a retry.
            const retryBatches = [];
            for (let offset = 0; offset < failures.length; offset += ingestionBatchHardLimit) {
              retryBatches.push({
                frozen: current.frozen,
                retryItems: failures
                  .slice(offset, offset + ingestionBatchHardLimit)
                  .map((item) => ({
                    session_id: item.session_id,
                    image_id: item.image_id
                  }))
              });
            }
            pending.splice(0, 1, ...retryBatches);
            throw new Error(
              `${failures.length} 个任务清空失败：${failures[0]?.message ?? "请重试"}`
            );
          }
          pending.shift();
        }
      }
    };
  };

  return { applyDefaultsToQueue, prepareAttributeClear, commitReadyJobs };
}
