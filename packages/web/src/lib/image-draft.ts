import { appendImageTags, type Brightness, type Device, type ImageDraftDto } from "@imageshow/shared/browser";

export type ClearableImageAttribute = "tags" | "author" | "theme" | "all";

export type ImageAttributeClearPlan = Readonly<{
  count: number;
  maximumCount?: boolean;
  apply: () => Promise<void>;
  dispose?: () => void;
}>;

export type PrepareImageAttributeClear = (
  field: ClearableImageAttribute
) => ImageAttributeClearPlan | null;

export function imageAttributeClearPatch(field: ClearableImageAttribute): Partial<ImageDraftDto> {
  if (field === "all") return { tags: [], author: null, theme: null };
  if (field === "tags") return { tags: [] };
  if (field === "author") return { author: null };
  return { theme: null };
}

export type CommonImageAttributes = {
  device: "" | Device | "auto";
  brightness: "" | Brightness | "auto";
  theme: string;
  author: string;
  tags: string[];
};

export function mergeCommonImageAttributes(
  draft: ImageDraftDto,
  common: CommonImageAttributes
): ImageDraftDto {
  const tags = common.tags.length ? appendImageTags(draft.tags, common.tags) : draft.tags;
  if (!tags) return draft;
  return {
    ...draft,
    ...(common.device ? { device: common.device as ImageDraftDto["device"] } : {}),
    ...(common.brightness ? { brightness: common.brightness as ImageDraftDto["brightness"] } : {}),
    ...(common.theme.trim() ? { theme: common.theme } : {}),
    ...(common.author.trim() ? { author: common.author } : {}),
    tags
  };
}

/** Theme or author draft value as saved: a lowercase slug, or null when empty. */
export function normalizeNamedSlug(value: string | null) {
  return value?.trim().toLowerCase() || null;
}
