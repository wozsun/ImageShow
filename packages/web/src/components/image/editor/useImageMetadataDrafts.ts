import { useRef, useState } from "react";
import { pruneImageMetadataSessionAfterTrash } from "./image-editor-trash.js";
import {
  imageDraftChange,
  imageDraftFields,
  reverseImageDraftChange,
  type EditableImageSnapshotDto,
  type ImageDraftDto
} from "@imageshow/shared/browser";
import {
  moveDraftStep,
  recordDraftStep,
  type DraftEdit,
  type DraftHistory,
  type DraftStep,
  type HistoryDirection
} from "../../../lib/image-draft-history.js";
import {
  createImageMetadataSession,
  fieldsChangedFor,
  reconcileImageMetadataSession,
  restoreImageMetadataDrafts,
  type ImageMetadataSessionState,
  type ImageMetadataSaveOutcome
} from "./image-metadata-session.js";

type State = {
  session: ImageMetadataSessionState;
  history: DraftHistory<DraftEdit<string>>;
};

function keepEdits(
  history: DraftHistory<DraftEdit<string>>,
  filter: (edit: DraftEdit<string>, sequence: number) => DraftEdit<string> | null
) {
  const prune = (steps: DraftStep<DraftEdit<string>>[]) => steps.flatMap((step) => {
    const edits = step.edits.flatMap((edit) => filter(edit, step.sequence) ?? []);
    return edits.length ? [{ ...step, edits }] : [];
  });
  return { undo: prune(history.undo), redo: prune(history.redo) };
}

function record(
  state: State,
  session: ImageMetadataSessionState,
  ids: readonly string[],
  sequence: number
): State {
  const edits: DraftEdit<string>[] = [];
  for (const id of ids) {
    const change = imageDraftChange(state.session.drafts[id], session.drafts[id]);
    if (change) edits.push({ target: id, change });
  }
  if (!edits.length) return state;
  let history = state.history;
  const previous = history.undo.at(-1);
  // Consecutive text changes in a single focus session form one edit.
  if (previous?.sequence === sequence) {
    const edit = edits[0]!;
    const draft = session.drafts[edit.target];
    const initial = { ...draft, ...previous.edits[0]!.change.before };
    const change = imageDraftChange(initial, draft);
    history = { ...history, undo: history.undo.slice(0, -1) };
    if (!change) return { session, history };
    edit.change = change;
  }
  return { session, history: recordDraftStep(history, { sequence, edits }) };
}

function reconcile(state: State, outcome: ImageMetadataSaveOutcome, submittedThrough: number) {
  if (!outcome.authoritativeItems) return state;
  const session = reconcileImageMetadataSession(
    state.session, outcome.attempt, outcome.authoritativeItems
  );
  const active = new Set(session.activeIds);
  const saved = new Set(
    outcome.report.results.filter((result) => result.status === "updated").map((result) => result.id)
  );
  const remaining = new Map(
    session.baselineItems.map((item) => [item.id, fieldsChangedFor(item, session.drafts[item.id])])
  );
  // Clip only confirmed fields. A failed card in a batch and edits made while
  // waiting for a missing snapshot retain their own history.
  const history = keepEdits(state.history, (edit, sequence) => {
    const id = edit.target;
    if (!active.has(id)) return null;
    if (sequence > submittedThrough) return edit;
    if (saved.has(id)) return null;
    const before = { ...edit.change.before };
    const after = { ...edit.change.after };
    for (const field of imageDraftFields) {
      if (remaining.get(id)?.[field]) continue;
      delete before[field];
      delete after[field];
    }
    return Object.keys(before).length ? { target: id, change: { before, after } } : null;
  });
  return { session, history };
}

export function useImageMetadataDrafts(items: EditableImageSnapshotDto[]) {
  const [state, setState] = useState<State>(() => ({
    session: createImageMetadataSession(items),
    history: { undo: [], redo: [] }
  }));
  const sequence = useRef(0);
  const typing = useRef<{ id: string; field: string } | null>(null);
  const submittedThrough = useRef(0);
  const endTyping = () => { typing.current = null; };
  const nextStep = () => {
    endTyping();
    return ++sequence.current;
  };

  const patchDraft = (id: string, patch: Partial<ImageDraftDto>) => {
    const field = Object.keys(patch)[0]!;
    const text = !["tags", "device", "brightness"].includes(field);
    const step = text && typing.current?.id === id && typing.current.field === field
      ? sequence.current
      : nextStep();
    if (text) typing.current = { id, field };
    setState((current) => {
      const { session } = current;
      if (!session.activeIds.includes(id)) return current;
      const drafts = { ...session.drafts, [id]: { ...session.drafts[id], ...patch } };
      return record(current, { ...session, drafts }, [id], step);
    });
  };

  const applyToAll = (
    update: (draft: ImageDraftDto) => ImageDraftDto,
    targets?: ReadonlySet<string>
  ) => {
    const step = nextStep();
    setState((current) => {
      const { session } = current;
      const drafts = { ...session.drafts };
      for (const id of session.activeIds) {
        if (!targets || targets.has(id)) drafts[id] = update(drafts[id]);
      }
      return record(current, { ...session, drafts }, session.activeIds, step);
    });
  };

  const move = (direction: HistoryDirection) => {
    endTyping();
    setState((current) => {
      const step = current.history[direction].at(-1);
      if (!step) return current;
      const drafts = { ...current.session.drafts };
      const applied: DraftEdit<string>[] = [];
      for (const { target, change } of step.edits) {
        const draft = drafts[target];
        const next = reverseImageDraftChange(draft, change);
        const reversed = imageDraftChange(draft, next);
        if (!reversed) continue;
        drafts[target] = next;
        applied.push({ target, change: reversed });
      }
      return {
        session: { ...current.session, drafts },
        history: moveDraftStep(current.history, direction, applied)
      };
    });
  };

  return {
    session: state.session,
    history: {
      canUndo: state.history.undo.length > 0,
      canRedo: state.history.redo.length > 0,
      move
    },
    endTyping,
    patchDraft,
    applyToAll,
    prune: (ids: string[]) => {
      endTyping();
      setState(({ session, history }) => {
        const next = pruneImageMetadataSessionAfterTrash(session, ids);
        return {
          session: next,
          history: keepEdits(history, (edit) => next.drafts[edit.target] ? edit : null)
        };
      });
    },
    remove: (id: string) => {
      endTyping();
      setState(({ session, history }) => ({
        session: { ...session, activeIds: session.activeIds.filter((active) => active !== id) },
        history: keepEdits(history, (edit) => edit.target === id ? null : edit)
      }));
    },
    markSubmitted: () => {
      endTyping();
      submittedThrough.current = sequence.current;
    },
    confirm: (outcome: ImageMetadataSaveOutcome) => {
      const checkpoint = submittedThrough.current;
      setState((current) => reconcile(current, outcome, checkpoint));
    },
    restore: (outcome?: ImageMetadataSaveOutcome) => {
      const step = nextStep();
      const checkpoint = submittedThrough.current;
      setState((current) => {
        const base = outcome ? reconcile(current, outcome, checkpoint) : current;
        return record(base, restoreImageMetadataDrafts(base.session), base.session.activeIds, step);
      });
    }
  };
}
