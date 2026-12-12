import type { KeyboardEvent } from "react";
import type { DraftHistoryControls } from "../../lib/image-draft-history.js";
import { AdminIcon } from "../icon/AdminIcon.js";

export function handleDraftHistoryKey(event: KeyboardEvent, history: DraftHistoryControls) {
  if (
    event.defaultPrevented || event.nativeEvent.isComposing || event.altKey ||
    !(event.ctrlKey || event.metaKey) || !(event.target instanceof HTMLElement) ||
    !event.currentTarget.contains(event.target) ||
    event.target.closest("input, textarea, [contenteditable]")
  ) return;
  const key = event.key.toLowerCase();
  if (key !== "z" && key !== "y") return;
  const redo = key === "y" || event.shiftKey;
  if (redo ? !history.canRedo : !history.canUndo) return;
  event.preventDefault();
  history.move(redo ? "redo" : "undo");
}

export function DraftHistoryButtons({ history }: { history: DraftHistoryControls }) {
  return (
    <div
      className="draft-history"
      role="group"
      aria-label="属性编辑历史"
      onPointerDown={(event) => {
        // Some browsers don't focus a clicked button. Finish a deferred field
        // before the click reads the history produced by its blur handler.
        if (event.button === 0 && event.target instanceof Element) {
          event.target.closest("button")?.focus({ preventScroll: true });
        }
      }}
    >
      <button
        className="icon pressable"
        type="button"
        aria-label="撤销"
        title="撤销上一步 (Ctrl/⌘ + Z)"
        aria-keyshortcuts="Control+z Meta+z"
        disabled={!history.canUndo}
        onClick={() => history.move("undo")}
      >
        <AdminIcon name="arrow-go-back-line" />
      </button>
      <button
        className="icon pressable draft-history-redo"
        type="button"
        aria-label="重做"
        title="重做 (Ctrl/⌘ + Shift + Z)"
        aria-keyshortcuts="Control+Shift+z Meta+Shift+z Control+y"
        disabled={!history.canRedo}
        onClick={() => history.move("redo")}
      >
        <AdminIcon name="arrow-go-back-line" />
      </button>
    </div>
  );
}
