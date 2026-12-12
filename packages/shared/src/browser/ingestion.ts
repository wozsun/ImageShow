import type { ImageVariant, ImageVariantsDto } from "./image-variants.ts";
import { normalizeHttpsUrlInput } from "./url-input.ts";
import { type Brightness, type Device } from "./image-classification.ts";
import type {
  AdminImageListItemDto,
  ImageCardBaseDto,
  FacetOptionDto,
  ImageDraftDto,
  ImageDraftChangeDto
} from "./images.ts";

export const ingestionStatusBatchMaxItems = 100;
export type IngestionDraftUrlField = "original" | "source";

function isIpHostname(hostname: string) {
  const bareHostname = hostname.replace(/^\[|\]$/g, "");
  if (bareHostname.includes(":")) return true;
  const parts = bareHostname.split(".");
  return parts.length === 4 && parts.every((part) => (
    /^\d+$/u.test(part) && Number(part) <= 255
  ));
}

/**
 * Normalize only the lightweight syntax accepted when an Ingestion card draft
 * loses focus. This helper deliberately performs no network or image I/O.
 */
export function normalizeIngestionDraftUrl(
  field: IngestionDraftUrlField,
  value: string
): string | null {
  const normalized = normalizeHttpsUrlInput(value);
  if (!normalized) return normalized;
  if (field === "original" && isIpHostname(new URL(normalized).hostname)) return null;
  return normalized;
}

export const ingestionDuplicateDecisions = ["upload", "confirmed"] as const;
type IngestionDuplicateDecision = (typeof ingestionDuplicateDecisions)[number];

export type ImportManifestItemDto = {
  line: number;
  batch_position: number;
  original: string;
  source?: string;
  image_time?: string;
  author?: string | null;
  tags?: string[];
  title?: string;
  description?: string;
  theme?: string | null;
  device?: Device | "auto";
  brightness?: Brightness | "auto";
  storage_slug?: string;
};

export type ImportManifestParseErrorDto = {
  line: number;
  raw: string;
  error: string;
};

export type ImportManifestResultDto = {
  items: ImportManifestItemDto[];
  errors: ImportManifestParseErrorDto[];
};

export type WeiboImportParseErrorDto = {
  line: number;
  url: string;
  error: string;
};

export type WeiboImportResultDto = {
  post_count: number;
  errors: WeiboImportParseErrorDto[];
  manifest: ImportManifestResultDto;
};

/**
 * Progress of one Weibo parse request. Its response is an SSE stream of
 * `progress` events ending with one `result` (WeiboImportResultDto) or one
 * `error` (ApiErrorResponseDto) event.
 */
export type WeiboImportProgressDto = {
  /**
   * queued: another parse holds the serial request turn; waiting: the request
   * interval before the next post; fetching: reading the next post;
   * finishing: resolving authors and building the import list.
   */
  stage: "queued" | "waiting" | "fetching" | "finishing";
  /** Unique valid post links to fetch. */
  total: number;
  /** Posts fetched so far, failures included. */
  processed: number;
  failed: number;
  /** Images found in the posts fetched so far. */
  images: number;
};

export type IngestionVocabularyDto = {
  themes: FacetOptionDto[];
  tags: FacetOptionDto[];
  authors: FacetOptionDto[];
};

export const ingestionVocabularyPath = "/api/admin/ingestion/vocabulary";
export const uploadIntentPath = "/api/admin/ingestion/upload/intents";
export const uploadRawPath = "/api/admin/ingestion/upload/raw";
export const importAcceptPath = "/api/admin/ingestion/import/accept";
export const importJsonlParsePath = "/api/admin/ingestion/import/jsonl/parse";
export const importWeiboParsePath = "/api/admin/ingestion/import/weibo/parse";
export const ingestionStatusPath = "/api/admin/ingestion/status";
export const ingestionCommitPath = "/api/admin/ingestion/commit";
export const ingestionCancelPath = "/api/admin/ingestion/cancel";
export const ingestionUpdatePath = "/api/admin/ingestion/update";
export const ingestionActionPath = "/api/admin/ingestion/action";
export const ingestionDuplicatesPath = "/api/admin/ingestion/duplicates";
export const ingestionSnapshotPath = "/api/admin/ingestion/snapshot";
export const ingestionEventsPath = "/api/admin/ingestion/events";
export const ingestionPreviewPath = "/api/admin/ingestion/preview";
export const ingestionActionScopeHeader = "x-imageshow-ingestion-action-scope";
export const uploadCredentialHeader = "x-imageshow-upload-credential";

/** Preview of a prepared ingestion image; `full` selects the full-size view. */
export function ingestionPreviewUrl(pair: IngestionSessionPairDto, full = false) {
  return `${ingestionPreviewPath}/${encodeURIComponent(
    pair.session_id
  )}/${encodeURIComponent(pair.image_id)}${full ? "/full" : ""}`;
}

export const ingestionQueueTypes = ["upload", "import"] as const;
export type IngestionQueueTypeDto = (typeof ingestionQueueTypes)[number];

export const importSourceTypes = ["url", "jsonl", "weibo"] as const;
export type ImportSourceTypeDto = (typeof importSourceTypes)[number];

export const ingestionSourceTypes = ["upload", ...importSourceTypes] as const;
type IngestionSourceTypeDto = (typeof ingestionSourceTypes)[number];

const serverIngestionStatuses = [
  "queued",
  "downloading",
  "received",
  "preparing",
  "ready",
  "committing",
  "resolving",
  "completed",
  "failed"
] as const;
export type ServerIngestionStatusDto = (typeof serverIngestionStatuses)[number];

export type IngestionSessionPairDto = {
  session_id: string;
  image_id: string;
};

export type UploadIntentItemInputDto = ImageDraftDto & {
  idempotency_key: string;
  batch_key: string;
  image_time?: string;
  batch_time?: string;
  batch_position: number;
  storage_slug?: string;
  expected_size: number;
  max_long_edge: number;
};

export type UploadIntentInputDto = {
  items: UploadIntentItemInputDto[];
};

type AcceptedIngestionItemDto = IngestionSessionPairDto & {
  accepted_order: number;
} & (
    | {
        status: "accepted";
        version: number;
        last_semantic_revision: number;
      }
    | {
        status: "completed";
        version?: number;
        last_semantic_revision?: number;
      }
    | {
        status: "discarded";
      }
  );

type IngestionItemFailureDto = {
  idempotency_key: string;
  status: "failed";
  code: string;
  message: string;
};

export type UploadIntentItemDto =
  | {
      session_id: string;
      candidate_image_id: string;
      credential: string;
      status: "intent";
    }
  | AcceptedIngestionItemDto
  | IngestionItemFailureDto;

export type UploadIntentResultDto = {
  items: UploadIntentItemDto[];
};

export type UploadRawResultDto = IngestionSessionPairDto & {
  status: "accepted";
  accepted_order: number;
  version: number;
  last_semantic_revision: number;
};

export type ImportItemInputDto = ImageDraftDto & {
  idempotency_key: string;
  batch_key: string;
  source_type: ImportSourceTypeDto;
  download_url: string;
  image_time?: string;
  batch_time?: string;
  batch_position: number;
  manifest_line?: number;
  storage_slug?: string;
};

export type ImportAcceptInputDto = {
  items: ImportItemInputDto[];
  // Resolve the original attempt for cancellation; a missing attempt becomes
  // a discarded receipt atomically and never enters the download queue.
  cancel_if_missing?: boolean;
};

export type ImportAcceptItemDto = AcceptedIngestionItemDto | IngestionItemFailureDto;

export type ImportAcceptResultDto = {
  items: ImportAcceptItemDto[];
};

/** Final encoder quality; null means the source WebP was preserved. */
export type IngestionVariantQualityDto = Record<ImageVariant, number | null>;

type ServerIngestionPreparedDto = {
  original_width: number;
  original_height: number;
  md5: string;
  original_size: number;
  variants: ImageVariantsDto;
  variant_quality: IngestionVariantQualityDto;
  detected_brightness: Brightness;
  duplicate_count: number;
};

export type ActiveServerIngestionItemDto = IngestionSessionPairDto & {
  queue: IngestionQueueTypeDto;
  source_type: IngestionSourceTypeDto;
  download_url?: string;
  batch_position?: number;
  manifest_line?: number;
  status: Exclude<ServerIngestionStatusDto, "completed">;
  phase: string;
  message: string;
  progress?: number;
  version: number;
  progress_seq: number;
  last_semantic_revision: number;
  accepted_order: number;
  metadata: ImageDraftDto;
  storage_slug: string;
  prepared?: ServerIngestionPreparedDto;
  duplicate_decision?: IngestionDuplicateDecision;
  commit?: {
    commit_request_id: string;
    expected_md5: string;
    metadata: ImageDraftDto;
  };
  error?: { message: string };
};

export type CompletedIngestionDisplayDto = {
  source_type: IngestionSourceTypeDto;
  batch_position?: number;
  manifest_line?: number;
  original_width: number;
  original_height: number;
  original_size: number;
  variant_quality: IngestionVariantQualityDto;
};

/** Formal image fields consumed by Ingestion cards and completion invalidation. */
export type CompletedIngestionImageDto = ImageCardBaseDto & {
  description: string;
  source: string | null;
  original: string;
  variants: ImageVariantsDto;
  storage_slug: string;
  large_md5: string;
};

export type CompletedServerIngestionItemDto = IngestionSessionPairDto & {
  queue: IngestionQueueTypeDto;
  status: "completed";
  version: number;
  progress_seq: 0;
  last_semantic_revision: number;
  accepted_order: number;
  completed_at: number;
  display?: CompletedIngestionDisplayDto;
  completed_item: CompletedIngestionImageDto;
};

export type ServerIngestionItemDto = ActiveServerIngestionItemDto | CompletedServerIngestionItemDto;

export type IngestionQueueSummaryDto = {
  total: number;
  unfinished: number;
  waiting: number;
  running: number;
  ready: number;
  duplicate_pending: number;
  committing: number;
  resolving: number;
  completed: number;
  failed: number;
};

export type IngestionQueueSnapshotDto = IngestionQueueSummaryDto & {
  queue: IngestionQueueTypeDto;
  revision: number;
  last_accepted_order: number;
  offset: number;
  limit: number;
  items: ServerIngestionItemDto[];
  stale_items: IngestionSessionPairDto[];
  action_watermark: string;
};

export type IngestionQueueSnapshotInputDto = {
  queue: IngestionQueueTypeDto;
  offset: number;
  limit: number;
  exclude_items: IngestionSessionPairDto[];
  include_items: IngestionSessionPairDto[];
};

export type IngestionQueueTerminalEventItemDto = IngestionSessionPairDto & {
  status: "completed" | "discarded";
  version: number;
  progress_seq: 0;
  last_semantic_revision: number;
  accepted_order: number;
};

export type IngestionQueueMetadataEventDto = {
  type: "metadata";
  queue: IngestionQueueTypeDto;
  revision: number;
  last_accepted_order: number;
  summary: IngestionQueueSummaryDto;
  action_watermark: string;
  patches: Partial<ImageDraftDto>[];
  // Contiguous semantic revisions ending at revision, in publication order.
  items: [sessionId: string, imageId: string, version: number, patchIndex: number][];
};

export type IngestionQueueEventDto =
  | IngestionQueueMetadataEventDto
  | {
      type: "ready";
      queue: IngestionQueueTypeDto;
      revision: number;
      action_scope: string;
    }
  | {
      type: "mutation";
      queue: IngestionQueueTypeDto;
      kind: "semantic" | "progress" | "removed";
      revision: number;
      last_accepted_order: number;
      summary: IngestionQueueSummaryDto;
      session: ServerIngestionItemDto | IngestionQueueTerminalEventItemDto;
      action_watermark?: string;
    }
  | {
      type: "ping";
      queue: IngestionQueueTypeDto;
    };

export type IngestionStatusItemDto = IngestionSessionPairDto &
  (
    | { status: "present"; item: ActiveServerIngestionItemDto }
    | {
        status: "completed";
        completed_item: CompletedIngestionImageDto;
        display?: CompletedIngestionDisplayDto;
        redis_status: "active" | "completed" | "missing";
        redis_version?: number;
        redis_last_semantic_revision?: number;
      }
    | { status: "missing" }
  );

export type IngestionStatusResultDto = {
  items: IngestionStatusItemDto[];
};

export type IngestionSessionUpdateItemDto = IngestionSessionPairDto & {
  expected_version: number;
  metadata?: Partial<ImageDraftDto>;
  duplicate_decision?: IngestionDuplicateDecision;
  retry_prepare?: true;
};

export type IngestionSessionUpdateInputDto = {
  items: IngestionSessionUpdateItemDto[];
};

export type IngestionSessionUpdateItemResultDto = IngestionSessionPairDto &
  (
    | {
        status: "changed" | "unchanged";
        version: number;
        last_semantic_revision: number;
        duplicate_count: number;
        duplicate_decision: IngestionDuplicateDecision;
      }
    | { status: "failed"; code: string; message: string }
  );

export type IngestionSessionUpdateResultDto = {
  items: IngestionSessionUpdateItemResultDto[];
};

export type IngestionDuplicateDetailsInputDto = {
  md5s: string[];
};

export type IngestionDuplicateDetailsResultDto = {
  items: Array<{
    md5: string;
    match_count: number;
    duplicates: AdminImageListItemDto[];
  }>;
};

export type IngestionCommitItemInputDto = IngestionSessionPairDto & {
  expected_version: number;
  expected_md5: string;
  commit_request_id: string;
  duplicate_decision: IngestionDuplicateDecision;
  metadata: ImageDraftDto;
};

export type IngestionCommitItemResultDto = IngestionSessionPairDto &
  (
    | { status: "accepted"; version: number }
    | {
        status: "completed";
        version: number;
        completed_item: CompletedIngestionImageDto;
      }
    | {
        status: "failed";
        code: string;
        message: string;
        version?: number;
        duplicate_count?: number;
        duplicates?: AdminImageListItemDto[];
      }
  );

export type IngestionCommitInputDto = {
  items: IngestionCommitItemInputDto[];
};

export type IngestionCommitResultDto = {
  items: IngestionCommitItemResultDto[];
};

export type IngestionCancelItemInputDto = IngestionSessionPairDto & {
  expected_version: number;
};

export type IngestionCancelInputDto = {
  items: IngestionCancelItemInputDto[];
};

export type IngestionCancelItemResultDto = IngestionSessionPairDto &
  (
    | { status: "discarded"; queue_revision: number }
    | { status: "resolving" }
    | { status: "completed"; completed_item: CompletedIngestionImageDto }
    | { status: "failed"; code?: string; message?: string }
  );

export type IngestionCancelResultDto = {
  items: IngestionCancelItemResultDto[];
};

export const ingestionQueueActionTypes = [
  "apply_metadata",
  "restore_metadata",
  "commit_ready",
  "retry_failed",
  "clear_duplicate_pending",
  "clear_uncommitted",
  "clear_completed",
  "clear_queue"
] as const;
export type IngestionQueueActionTypeDto = (typeof ingestionQueueActionTypes)[number];

export type IngestionQueueActionInputDto = {
  queue: IngestionQueueTypeDto;
  action_request_id: string;
  action: IngestionQueueActionTypeDto;
  action_watermark: string;
  continuation?: string;
  metadata?: Partial<ImageDraftDto>;
  record_history?: true;
  history_id?: string;
  // Handoffs and browser-owned edits target exact pairs.
  items?: Array<IngestionSessionPairDto & { change?: ImageDraftChangeDto }>;
  max_semantic_revision?: number;
};

export type IngestionQueueActionResultDto = {
  history_id?: string;
  retry_history_id?: string;
  history_expired?: boolean;
  skipped?: number;
  queue_revision?: number;
  processed: number;
  changed: number;
  failed: number;
  continuation?: string;
  items: Array<
    IngestionSessionPairDto & {
      status: "changed" | "unchanged" | "skipped" | "failed";
      change?: ImageDraftChangeDto;
      queue_revision?: number;
      code?: string;
      message?: string;
      completed_item?: CompletedIngestionImageDto;
    }
  >;
};

export const ingestionBatchHardLimit = 3_600;

export const ingestionQueueSnapshotMaxItems = 100;
