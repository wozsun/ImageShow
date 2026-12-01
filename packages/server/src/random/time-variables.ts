import { analyticsTimeZone } from "../analytics/time-zone.ts";
import { apiErrorResponse } from "../core/http/responses.ts";

/** All tag and seed values in a request use the same site-local ISO calendar date. */
export function expandRandomTimeVariables(query: URLSearchParams): URLSearchParams | Response {
  let expanded: URLSearchParams | undefined;
  let today: Temporal.PlainDate | undefined;
  for (const field of ["seed", "tag"] as const) {
    const values = query.getAll(field);
    if (!values.some((value) => value.includes("{{"))) continue;

    today ??= Temporal.Now.plainDateISO(analyticsTimeZone());
    const date = today;
    expanded ??= new URLSearchParams(query);
    expanded.delete(field);
    for (const value of values) {
      const result = value.replace(/\{\{(?:(year|week|date)\}\})?/gu, (opening, name) => {
        if (name === "year") return String(date.year);
        if (name === "week") return `${date.yearOfWeek}-W${String(date.weekOfYear).padStart(2, "0")}`;
        if (name === "date") return date.toString();
        return opening;
      });
      if (result.includes("{{")) {
        return apiErrorResponse(
          { status: 400, message: "Bad Request: Invalid time variable" },
          { field, hint: "Use {{year}}, {{week}} or {{date}}" }
        );
      }
      expanded.append(field, result);
    }
  }
  return expanded ?? query;
}
