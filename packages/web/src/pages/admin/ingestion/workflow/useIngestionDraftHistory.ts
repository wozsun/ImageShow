import { useCallback, useRef, useState } from "react";
import {
  imageDraftChange,
  ingestionBatchHardLimit,
  reverseImageDraftChange,
  type ImageDraftDto,
  type IngestionQueueActionResultDto,
  type IngestionSessionPairDto
} from "@imageshow/shared/browser";
import {
  moveDraftStep,
  recordDraftStep,
  type DraftEdit,
  type DraftHistory,
  type HistoryDirection
} from "../../../../lib/image-draft-history.js";
import type { ClearableImageAttribute, ImageAttributeClearPlan } from "../../../../lib/image-draft.js";
import type { IngestionDraftTarget, IngestionQueueController } from "../queue/useIngestionQueue.js";
import type { FrozenIngestionQueueAction } from "../queue/useIngestionQueueActions.js";
import { canClearIngestionAttribute, classificationOverrideFor } from "../queue/model/ingestion-attribute-policy.js";
import { serverIngestionPairKey, ingestionJobHasServerAuthority } from "../queue/model/server-ingestion-job.js";
import type { IngestionAttributeDefaults, IngestionJob } from "../queue/model/ingestion-job.js";

type LocalClock = { canceled?: { version: number; generation: number } };
type FieldEdit = DraftEdit<IngestionDraftTarget> & LocalClock;
type RestoreItem = IngestionSessionPairDto & Pick<FieldEdit, "change">;
type RestoreBatch = ({ historyId: string } | { items: RestoreItem[] }) & {
  unconfirmed?: FrozenIngestionQueueAction;
};
type Edit = FieldEdit | RestoreBatch;
type RemoteEdit = DraftEdit<IngestionSessionPairDto> & LocalClock;

export type DraftRecorder = {
  captureLocal: () => () => void;
  batch: (result: IngestionQueueActionResultDto) => void;
  onUnconfirmed?: (request: FrozenIngestionQueueAction) => void;
};

export type QueueDraftActions = {
  onPatchJob: (job: IngestionJob, patch: Partial<ImageDraftDto>) => void;
  onApplyDefaults: (record: DraftRecorder, resume?: FrozenIngestionQueueAction) => void | Promise<void>;
  onPrepareAttributeClear: (
    field: ClearableImageAttribute, record: DraftRecorder
  ) => ImageAttributeClearPlan | null;
};

function collectChanges(queue: IngestionQueueController, edits: Edit[]): DraftRecorder {
  return {
    captureLocal() {
      const byId = new Map(queue.jobsRef.current.map((job) => [job.id, job]));
      return () => {
        for (const job of queue.jobsRef.current) {
          const old = byId.get(job.id);
          if (!old || old.attemptKey !== job.attemptKey || old.draft === job.draft) continue;
          const change = imageDraftChange(old.draft, job.draft);
          if (change) edits.push({ target: queue.draftTarget(job), change });
        }
      };
    },
    batch(result) {
      if (result.history_id) edits.push({ historyId: result.history_id });
      for (const { session_id, image_id, change, status } of result.items) {
        if (change && status === "changed") edits.push({ target: { pair: { session_id, image_id } }, change });
      }
    }
  };
}

// An acceptance can cross an apply click. The local edit and the server receipt
// then cover one identity. Keep the earliest old value and latest new value.
function mergeHandoffs(edits: Edit[]) {
  const byPair = new Map<string, RemoteEdit>();
  const local: FieldEdit[] = [];
  const batches: RestoreBatch[] = [];
  for (const edit of edits) {
    if (!("target" in edit)) {
      batches.push(edit);
      continue;
    }
    const pair = edit.target.pair;
    if (!pair) {
      local.push(edit);
      continue;
    }
    const key = serverIngestionPairKey(pair);
    const prior = byPair.get(key)?.change;
    byPair.set(key, {
      target: pair,
      canceled: edit.canceled,
      change: prior ? {
        before: { ...edit.change.before, ...prior.before },
        after: { ...prior.after, ...edit.change.after }
      } : edit.change
    });
  }
  return { local, batches, remote: [...byPair.values()] };
}

function restoreLocal(queue: IngestionQueueController, edits: FieldEdit[]) {
  const jobs = new Map(queue.jobsRef.current.map((job) => [job.id, job]));
  const patches = new Map<string, Partial<IngestionJob>>();
  const applied: Edit[] = [];
  for (const { target, change } of edits) {
    const job = target.id && jobs.get(target.id);
    if (!job || job.attemptKey !== target.attemptKey ||
      ingestionJobHasServerAuthority(job) || !canClearIngestionAttribute(job)) continue;
    const draft = reverseImageDraftChange(job.draft, change);
    const reversed = imageDraftChange(job.draft, draft);
    if (!reversed) continue;
    patches.set(job.id, {
      draft,
      classificationOverride: classificationOverrideFor(draft, job.detectedClassification),
      serverDraftPending: true
    });
    applied.push({ target, change: reversed });
  }
  queue.updateJobs(patches);
  return applied;
}

async function reverseStep(queue: IngestionQueueController, edits: Edit[]) {
  const { local, remote, batches } = mergeHandoffs(edits);
  const applied = restoreLocal(queue, local);
  const retry: Edit[] = [];
  let skipped = local.length - applied.length;
  let expired = false;
  const record = collectChanges(queue, applied);
  let revision = 0;
  let generation: number | undefined;
  const pending: RestoreItem[] = [];
  for (const edit of remote) {
    const localResult = queue.reverseUnsentDraft(edit.target, edit.change, edit.canceled);
    if (localResult) applied.push({ target: { pair: edit.target }, ...localResult });
    else pending.push({ ...edit.target, change: edit.change });
  }

  const exact: RestoreBatch[] = [];
  for (let offset = 0; offset < pending.length; offset += ingestionBatchHardLimit) {
    exact.push({ items: pending.slice(offset, offset + ingestionBatchHardLimit) });
  }
  // Undo in reverse publication order. Newly collected receipts then carry
  // the inverse order for redo, including exact handoffs at a page boundary.
  batches.reverse();
  const firstRemote = edits.find((edit) => !("target" in edit) || edit.target.pair);
  if (firstRemote && !("target" in firstRemote)) batches.push(...exact);
  else batches.unshift(...exact);
  for (const [index, batch] of batches.entries()) {
    const { unconfirmed: previous, ...target } = batch;
    const frozen = previous && previous.actionScope === queue.server.actionScope &&
      previous.connectionGeneration === queue.server.connectionGeneration
      ? previous
      : queue.actions.freeze("restore_metadata");
    let unconfirmed: FrozenIngestionQueueAction | undefined;
    const result = frozen && await queue.actions.run(
      { ...frozen, ...target },
      queue.flushPendingUpdates,
      { onUnconfirmed: (request) => { unconfirmed = request; } }
    );
    if (!result) {
      // Replay an unknown result verbatim. An explicit refusal needs a new
      // watermark, even when authentication recovered on the same connection.
      retry.push(unconfirmed ? { ...target, unconfirmed } : target);
      retry.push(...batches.slice(index + 1));
      if (!frozen) queue.server.refresh();
      break;
    }
    record.batch(result);
    if (generation !== frozen.connectionGeneration) {
      generation = frozen.connectionGeneration;
      revision = 0;
    }
    revision = Math.max(revision, result.queue_revision ?? 0);
    if ("historyId" in batch) {
      expired ||= !!result.history_expired;
      skipped += result.skipped ?? 0;
      if (result.retry_history_id) retry.push({ historyId: result.retry_history_id });
      else for (const item of result.items) {
        if (item.status === "failed" && item.change) {
          retry.push({ target: { pair: { session_id: item.session_id, image_id: item.image_id } }, change: item.change });
        }
      }
      continue;
    }
    for (const item of result.items) revision = Math.max(revision, item.queue_revision ?? 0);
    const results = new Map(result.items.map((item) => [serverIngestionPairKey(item), item]));
    const failed: RestoreItem[] = [];
    for (const edit of batch.items) {
      const item = results.get(serverIngestionPairKey(edit));
      if (!item || item.status === "failed") failed.push(edit);
      else if (!item.change || Object.keys(item.change.before).length < Object.keys(edit.change.before).length) {
        skipped += 1;
      }
    }
    if (failed.length) retry.push({ items: failed });
  }
  if (revision) queue.server.ensureRevision(revision, generation);
  return { applied, retry: retry.reverse(), skipped, expired };
}

export function useIngestionDraftHistory(
  queue: IngestionQueueController,
  busy: boolean,
  actions: QueueDraftActions & { defaults: IngestionAttributeDefaults }
) {
  const [history, setHistory] = useState<DraftHistory<Edit>>({ undo: [], redo: [] });
  const sequence = useRef(0);
  const pendingApply = useRef<{
    request: FrozenIngestionQueueAction;
    defaults: IngestionAttributeDefaults;
    step: number;
  } | null>(null);
  const [recording, setRecording] = useState(0);
  const [moving, setMoving] = useState(false);
  const [notice, setNotice] = useState("");
  const [editing, setEditing] = useState(false);

  const record = useCallback((edits: Edit[], step: number) => {
    if (edits.length) setHistory((current) => recordDraftStep(current, { sequence: step, edits }));
  }, []);

  const runBatch = async (edits: Edit[], action: () => Promise<void> | void, step: number) => {
    setRecording((count) => count + 1);
    setNotice("");
    try {
      await action();
    } finally {
      // Keep successes from completed pages even if a later continuation failed.
      record(edits.splice(0), step);
      setRecording((count) => count - 1);
    }
  };

  const apply = () => {
    const edits: Edit[] = [];
    const pending = pendingApply.current;
    pendingApply.current = null;
    const retry = pending && pending.step === sequence.current &&
      pending.defaults === actions.defaults &&
      queue.actions.canResume(pending.request) ? pending : null;
    const step = retry?.step ?? ++sequence.current;
    const recorder = collectChanges(queue, edits);
    recorder.onUnconfirmed = (request) => {
      if (step === sequence.current) {
        pendingApply.current = { request, defaults: actions.defaults, step };
        setNotice("应用结果尚未确认，可再次点击应用到全部重试");
      }
    };
    void runBatch(edits, () => actions.onApplyDefaults(recorder, retry?.request), step);
  };

  const prepareClear = (field: ClearableImageAttribute) => {
    const edits: Edit[] = [];
    const plan = actions.onPrepareAttributeClear(field, collectChanges(queue, edits));
    let step: number | undefined;
    return plan && {
      ...plan,
      apply: () => runBatch(edits, plan.apply, step ??= ++sequence.current)
    };
  };

  const { jobsRef, draftTarget } = queue;
  const { onPatchJob } = actions;
  const patch = useCallback<QueueDraftActions["onPatchJob"]>((job, patch) => {
    const before = jobsRef.current.find((current) => current.id === job.id);
    if (!before || before.attemptKey !== job.attemptKey) return;
    onPatchJob(job, patch);
    const after = jobsRef.current.find((current) => current.id === job.id);
    if (!after || after.attemptKey !== before.attemptKey) return;
    const change = imageDraftChange(before.draft, after.draft);
    if (!change) return;
    setNotice("");
    record([{ target: draftTarget(after), change }], ++sequence.current);
  }, [jobsRef, draftTarget, onPatchJob, record]);

  const available = !busy && !moving && !recording && queue.uncommittedCount > 0;
  const move = async (direction: HistoryDirection) => {
    const step = history[direction].at(-1);
    if (!available || !step) return;
    pendingApply.current = null;
    setMoving(true);
    setNotice("");
    try {
      const { applied, retry, skipped, expired } = await reverseStep(queue, step.edits);
      setHistory((current) => moveDraftStep(current, direction, applied, retry));
      if (retry.length) setNotice("部分任务尚未确认，请重试本次操作");
      else if (expired) setNotice("部分批量操作记录已过期，相关任务保留当前属性");
      else if (skipped) setNotice(`${skipped} 个任务已变化或不可编辑，已保留其当前属性`);
    } finally {
      setMoving(false);
    }
  };
  return {
    controls: {
      canUndo: available && (editing || history.undo.length > 0),
      canRedo: available && history.redo.length > 0,
      move
    },
    patch,
    apply,
    prepareClear,
    setEditing,
    moving,
    recording: recording > 0,
    notice
  };
}
