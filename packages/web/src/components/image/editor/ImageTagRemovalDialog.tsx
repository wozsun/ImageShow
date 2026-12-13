import { useMemo, useRef, useState, type RefObject } from "react";
import type { FacetOptionDto } from "@imageshow/shared/browser";
import { useImeSearchInput } from "../../../hooks/useImeSearchInput.js";
import {
  facetSuggestions,
  matchFacetText,
  normalizeFacetSearchQuery
} from "../../../lib/ui/facet-input.js";
import { displayNameOrSlug } from "../../../lib/ui/formatters.js";
import { DialogFrame } from "../../dialog/DialogFrame.js";
import { AdminIcon } from "../../icon/AdminIcon.js";
import { OverlayScrollbar } from "../../layout/OverlayScrollbar.js";
import type { ImageMetadataSessionState } from "./image-metadata-session.js";

function collectTagCoverage(session: ImageMetadataSessionState, allTags: FacetOptionDto[]) {
  const imagesByTag = new Map<string, Set<string>>();
  let totalAssociations = 0;
  for (const id of session.activeIds) {
    totalAssociations += session.drafts[id].tags.length;
    for (const slug of session.drafts[id].tags) {
      const images = imagesByTag.get(slug);
      if (images) images.add(id);
      else imagesByTag.set(slug, new Set([id]));
    }
  }

  // 新追加到草稿的标签可能还没有词条，仍可按 slug 移除。
  const vocabulary = new Map(allTags.map((tag) => [tag.slug, tag]));
  const options = [...imagesByTag]
    .sort(([, left], [, right]) => right.size - left.size)
    .map(([slug]) => vocabulary.get(slug) ?? { slug, display_name: "" });
  return { imagesByTag, options, totalAssociations };
}

function removalSummary(tags: number, images: number, associations: number) {
  return `已选 ${tags} 个标签，将从 ${images} 张图片移除 ${associations} 处关联。`;
}

export function ImageTagRemovalDialog({
  session,
  allTags,
  returnFocusRef,
  onClose,
  onRemove
}: {
  session: ImageMetadataSessionState;
  allTags: FacetOptionDto[];
  returnFocusRef: RefObject<HTMLButtonElement | null>;
  onClose: () => void;
  onRemove: (slugs: ReadonlySet<string>, ids: ReadonlySet<string>) => void;
}) {
  const closeButtonRef = useRef<HTMLButtonElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const listContentRef = useRef<HTMLDivElement | null>(null);
  const [query, setQuery] = useState("");
  const search = useImeSearchInput(query, setQuery);
  const [selected, setSelected] = useState(() => new Set<string>());
  const { imagesByTag, options, totalAssociations } = useMemo(
    () => collectTagCoverage(session, allTags),
    [session, allTags]
  );
  const visible = useMemo(() => {
    if (!normalizeFacetSearchQuery(query)) return options;
    return facetSuggestions(options, query, undefined, matchFacetText, Infinity);
  }, [options, query]);
  const hiddenCount = visible === options
    ? 0
    : selected.size - visible.filter(({ slug }) => selected.has(slug)).length;
  const hiddenNotice = hiddenCount ? `其中 ${hiddenCount} 个已选标签不在当前搜索结果中。` : "";
  const affectedIds = new Set<string>();
  let associationCount = 0;
  for (const slug of selected) {
    const images = imagesByTag.get(slug);
    if (!images) continue;
    associationCount += images.size;
    for (const id of images) affectedIds.add(id);
  }

  // 退场动画会让点击穿透到父级保存按钮，关闭与草稿更新必须在本次操作内完成。
  return (
    <DialogFrame
      className="modal edit-modal confirm-dialog"
      ariaLabel="移除指定标签"
      animateClose={false}
      initialFocusRef={closeButtonRef}
      returnFocusRef={returnFocusRef}
      onClose={onClose}
    >
      {({ requestClose }) => (
        <form
          className="image-tag-removal"
          onSubmit={(event) => {
            // 搜索框回车不能提交外层图片编辑器。
            event.preventDefault();
            event.stopPropagation();
          }}
        >
          <header>
            <div>
              <h2>移除指定标签</h2>
              <p>共 {session.activeIds.length} 张图片</p>
            </div>
            <button
              ref={closeButtonRef}
              className="icon close pressable"
              type="button"
              title="关闭"
              onClick={() => requestClose()}
            >
              <AdminIcon name="close-line" />
            </button>
          </header>
          <div ref={bodyRef} className="operation-body">
            {options.length > 0 ? (
              <>
                <input
                  type="search"
                  placeholder="搜索标签名称或 slug"
                  aria-label="搜索标签"
                  {...search.inputProps}
                />
                <div
                  ref={listRef}
                  className="image-tag-removal-options"
                  role="group"
                  aria-label="可移除的标签"
                >
                  <div ref={listContentRef}>
                    {visible.map((option) => {
                      const { slug } = option;
                      const name = displayNameOrSlug(option);
                      return (
                        <label key={slug}>
                          <input
                            type="checkbox"
                            checked={selected.has(slug)}
                            onChange={(event) => {
                              const next = new Set(selected);
                              if (event.currentTarget.checked) next.add(slug);
                              else next.delete(slug);
                              setSelected(next);
                            }}
                          />
                          <span>
                            {name}
                            {name !== slug && <small>{slug}</small>}
                          </span>
                          <small>{imagesByTag.get(slug)!.size} / {session.activeIds.length} 张</small>
                        </label>
                      );
                    })}
                    {!visible.length && <p role="status">没有匹配的标签</p>}
                  </div>
                </div>
                <OverlayScrollbar
                  targetRef={listRef}
                  contentRef={listContentRef}
                  containerRef={bodyRef}
                />
                <p className="image-tag-removal-summary" role="status">
                  <span>{removalSummary(selected.size, affectedIds.size, associationCount)}{hiddenNotice}</span>
                  <span aria-hidden="true">
                    {removalSummary(options.length, session.activeIds.length, totalAssociations)}{hiddenNotice}
                  </span>
                </p>
              </>
            ) : (
              <p>这批图片没有可移除的标签。</p>
            )}
          </div>
          <footer>
            <button type="button" onClick={() => requestClose()}>取消</button>
            <button
              className="danger-button"
              type="button"
              disabled={!affectedIds.size}
              onClick={() => requestClose(() => onRemove(selected, affectedIds))}
            >
              移除所选标签
            </button>
          </footer>
        </form>
      )}
    </DialogFrame>
  );
}
