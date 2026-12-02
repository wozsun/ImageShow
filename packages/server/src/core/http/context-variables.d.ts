import type { AdminSession } from "./admin-session-context.ts";
import type { RandomDefaultMethod } from "@imageshow/shared/browser";

declare module "hono" {
  interface ContextVariableMap {
    session: AdminSession | undefined;
    logRequestId: string | undefined;
    requestBodyBytes: number | undefined;
    embedDocumentResponse: boolean | undefined;
    adminReadRequest: boolean | undefined;
    randomImageCount: number | undefined;
    randomDefaultMethod: RandomDefaultMethod;
  }
}
