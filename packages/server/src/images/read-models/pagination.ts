import type { DatabaseReader } from "../../core/database/pools.ts";
import {
  defaultAdminImageSort,
  type AdminImageSort,
  type PublicImageView
} from "@imageshow/shared/browser";
import {
  encodeImageCursor,
  type ImageBrowseContext,
  type ImageBrowsePosition
} from "../cursor.ts";
import type { ImageFilterPlan } from "../filter-plan.ts";
import { buildImageFilterSql } from "./image-filter-sql.ts";
import {
  adminImageListPresentationColumns,
  adminImageListPresentationColumnsWithTags,
  imageTagsPresentationColumn,
  type ImageRecordWithTags,
  type PublicImageCardRecord,
  type PublicShowImageRecord
} from "../presenter.ts";
import type { PageWindow } from "../page-window.ts";

export async function fetchAdminImageOffsetRows(
  where: string[],
  params: unknown[],
  window: PageWindow,
  reader: DatabaseReader,
  sort: Readonly<AdminImageSort> = defaultAdminImageSort
) {
  const direction = sort.order === "oldest" ? "ASC" : "DESC";
  // The image ID carries the image time, so it alone orders by image time.
  const ordering = sort.sort_by === "created_at"
    ? `created_at ${direction}, id ${direction}`
    : `id ${direction}`;
  const result = await reader.query(
    `SELECT ${adminImageListPresentationColumnsWithTags}
       FROM (
         SELECT ${adminImageListPresentationColumns}
           FROM metadata
          WHERE ${where.join(" AND ")}
          ORDER BY ${ordering}
          LIMIT $${params.length + 1} OFFSET $${params.length + 2}
       ) metadata
      ORDER BY ${ordering}`,
    [...params, window.limit, window.start]
  );
  return result.rows as ImageRecordWithTags[];
}

export type PublicImagePageRows = {
  nextCursor: string | null;
} & (
  | { view: "show"; rows: PublicShowImageRecord[] }
  | { view: "gallery"; rows: Array<PublicImageCardRecord & { tags: string[] }> }
);

/** Selection and tag hydration share one PostgreSQL statement snapshot. */
export async function fetchPublicImageCardPage(
  plan: ImageFilterPlan,
  limit: number,
  context: ImageBrowseContext,
  view: PublicImageView,
  position: ImageBrowsePosition | undefined,
  reader: DatabaseReader
): Promise<PublicImagePageRows> {
  const ordered = context.order !== "random";
  const { params, where } = buildImageFilterSql(
    { status: "ready", plan },
    {
      idBound: ordered && position
        ? { comparison: context.order === "oldest" ? ">" : "<", id: position.id }
        : undefined
    }
  );
  const parameter = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };
  const count = parameter(limit + 1);
  const columns = [
    "id",
    "title",
    "s_width AS width",
    "s_height AS height",
    "storage_slug",
    ...(view === "gallery" ? ["theme"] : [])
  ].join(", ");
  let selection: string;
  let ordering: string;
  if (!ordered) {
    const start = parameter(context.start.toString(16).padStart(12, "0"));
    const boundary = position
      ? `(right(id::text, 12), id) > (${parameter(position.id.slice(-12))}, ${parameter(position.id)}::uuid)`
      : null;
    const phases = position?.phase === 1 ? [1] : [0, 1];
    selection = phases
      .map((phase) => {
        const clauses = [
          ...where,
          `right(id::text, 12) ${phase === 0 ? ">=" : "<"} ${start}`,
          ...(boundary && phase === position?.phase ? [boundary] : [])
        ];
        return `(SELECT ${columns}, right(id::text, 12) AS suffix, ${phase} AS phase
                 FROM metadata
                WHERE ${clauses.join(" AND ")}
                ORDER BY right(id::text, 12), id
                LIMIT ${count})`;
      })
      .join(" UNION ALL ");
    ordering = "phase, suffix, id";
  } else {
    const direction = context.order === "oldest" ? "ASC" : "DESC";
    selection = `SELECT ${columns}
                   FROM metadata WHERE ${where.join(" AND ")}
                  ORDER BY id ${direction} LIMIT ${count}`;
    ordering = `id ${direction}`;
  }
  const sql = `SELECT metadata.*${view === "gallery" ? `, ${imageTagsPresentationColumn}` : ""}
                 FROM (${selection}) metadata
                ORDER BY ${ordering} LIMIT ${count}`;
  type PositionRow = { id: string };
  const result = await reader.query(sql, params);
  const rows = result.rows.slice(0, limit);
  const last = rows.at(-1) as PositionRow | undefined;
  const nextCursor = result.rows.length > limit && last
    ? encodeImageCursor(last, context)
    : null;
  return view === "show"
    ? { view, nextCursor, rows: rows as PublicShowImageRecord[] }
    : { view, nextCursor, rows: rows as Array<PublicImageCardRecord & { tags: string[] }> };
}
