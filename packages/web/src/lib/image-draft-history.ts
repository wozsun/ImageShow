import type { ImageDraftChangeDto } from "@imageshow/shared/browser";

export type DraftEdit<T> = {
  target: T;
  change: ImageDraftChangeDto;
};

export type DraftStep<T> = {
  sequence: number;
  edits: T[];
};

export type DraftHistory<T> = {
  undo: DraftStep<T>[];
  redo: DraftStep<T>[];
};

export type HistoryDirection = keyof DraftHistory<unknown>;

const historyLimit = 50;

function appendStep<T>(steps: DraftStep<T>[], step: DraftStep<T>) {
  // A retry completes the same operation for its remaining targets.
  const previous = steps.at(-1);
  if (previous?.sequence === step.sequence) {
    return [...steps.slice(0, -1), { ...step, edits: [...previous.edits, ...step.edits] }];
  }
  return [...steps, step].slice(-historyLimit);
}

export function recordDraftStep<T>(history: DraftHistory<T>, step: DraftStep<T>): DraftHistory<T> {
  if (!step.edits.length) return history;
  // A queue response can arrive after a later click. Steps keep click order.
  const undo = (history.undo.at(-1)?.sequence ?? 0) > step.sequence
    ? [...history.undo, step].sort((a, b) => a.sequence - b.sequence).slice(-historyLimit)
    : appendStep(history.undo, step);
  return { undo, redo: [] };
}

/** Both directions reverse the changes actually made by the previous operation. */
export function moveDraftStep<T>(
  history: DraftHistory<T>,
  direction: HistoryDirection,
  applied: T[],
  retry: T[] = []
): DraftHistory<T> {
  const opposite = direction === "undo" ? "redo" : "undo";
  const step = history[direction].at(-1)!;
  const rest = history[direction].slice(0, -1);
  if (retry.length) rest.push({ ...step, edits: retry });
  return {
    ...history,
    [direction]: rest,
    [opposite]: applied.length
      ? appendStep(history[opposite], { ...step, edits: applied })
      : history[opposite]
  };
}

export type DraftHistoryControls = {
  canUndo: boolean;
  canRedo: boolean;
  move: (direction: HistoryDirection) => void;
};
