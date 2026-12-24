import { ApiError } from "@/lib/api-errors";

/** The request's JSON body, or a 400 (rather than errorResponse's generic 500) if it isn't JSON. */
export async function readJson(request: Request): Promise<unknown> {
  try {
    return await request.json();
  } catch {
    throw new ApiError(400, "Invalid request");
  }
}
