import { BadRequestException } from "@nestjs/common";
import { Type } from "class-transformer";
import { IsInt, IsOptional, IsString, Max, Min } from "class-validator";

export const MAX_PAGE_LIMIT = 100;
export const DEFAULT_PAGE_LIMIT = 20;

/**
 * Normalizes a requested `limit`: missing/non-finite values fall back to
 * `fallback`, and the result is clamped to `[1, MAX_PAGE_LIMIT]`.
 */
export function normalizeLimit(limit: unknown, fallback: number = DEFAULT_PAGE_LIMIT): number {
  const base = Number.isFinite(fallback) && (fallback as number) > 0 ? Math.floor(fallback as number) : DEFAULT_PAGE_LIMIT;
  const parsed = typeof limit === "number" ? limit : Number(limit);
  if (limit === undefined || limit === null || !Number.isFinite(parsed)) {
    return Math.min(Math.max(base, 1), MAX_PAGE_LIMIT);
  }
  return Math.min(Math.max(Math.floor(parsed), 1), MAX_PAGE_LIMIT);
}

/**
 * Normalizes a requested 1-based `page`: missing/non-finite values and any
 * value below 1 are coerced to 1.
 */
export function normalizePage(page: unknown): number {
  const parsed = typeof page === "number" ? page : Number(page);
  if (page === undefined || page === null || !Number.isFinite(parsed)) return 1;
  return Math.max(1, Math.floor(parsed));
}

/**
 * Converts a 1-based `page` and `limit` into a safe, non-negative offset.
 * Both inputs are normalized first, and the result is capped so it can
 * never overflow for very large page numbers.
 */
export function pageToOffset(page: unknown, limit: unknown, fallbackLimit: number = DEFAULT_PAGE_LIMIT): number {
  const safePage = normalizePage(page);
  const safeLimit = normalizeLimit(limit, fallbackLimit);
  const offset = (safePage - 1) * safeLimit;
  if (!Number.isFinite(offset) || offset > Number.MAX_SAFE_INTEGER) {
    return Number.MAX_SAFE_INTEGER;
  }
  return Math.max(0, offset);
}

/**
 * 1-based page number for a given offset/limit. No endpoint is offset-paged
 * today (list endpoints use `paginateDesc`'s keyset cursor instead), but
 * this is kept available so any future offset-based listing or page-number
 * display starts from a correct, tested conversion rather than a bare
 * `Math.floor(offset / limit)`, which yields page 0 for offset 0.
 */
export function offsetToPageNumber(offset: number, limit: number): number {
  const safeLimit = normalizeLimit(limit);
  const safeOffset = Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0;
  return Math.floor(safeOffset / safeLimit) + 1;
}

/** `?limit=&cursor=` accepted by every paginated list endpoint. */
export class PageQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(MAX_PAGE_LIMIT)
  limit?: number;

  @IsOptional()
  @IsString()
  cursor?: string;
}

/**
 * Keyset position of a row: its sort timestamp (ms) plus a unique id as
 * the tie-breaker. Mirrors the `(created_at, id)` / `(processed_at, id)`
 * keysets the Postgres repositories will page on.
 */
export interface PageKey {
  at: number;
  id: string;
}

export interface Page<T> {
  items: T[];
  /** Opaque cursor for the next page, or null on the last page. */
  nextCursor: string | null;
}

export function encodeCursor(key: PageKey): string {
  return Buffer.from(JSON.stringify([key.at, key.id])).toString("base64url");
}

export function decodeCursor(cursor: string): PageKey {
  try {
    const decoded: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (
      Array.isArray(decoded) &&
      decoded.length === 2 &&
      Number.isFinite(decoded[0]) &&
      typeof decoded[1] === "string"
    ) {
      return { at: decoded[0], id: decoded[1] };
    }
  } catch {
    // fall through to the 400 below
  }
  throw new BadRequestException({ error: "Invalid pagination cursor" });
}

/** Newest first; equal timestamps order by id descending. */
function compareDesc(a: PageKey, b: PageKey): number {
  if (a.at !== b.at) return b.at - a.at;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

/**
 * 1-based page number for a raw row `offset`. Uses `Math.floor` so a
 * non-multiple offset (e.g. 15 with limit 10) still maps to the page that
 * contains it (page 2) instead of truncating to the wrong page.
 */
export function pageFromOffset(offset: number, limit: number): number {
  if (!Number.isFinite(offset) || !Number.isFinite(limit) || limit <= 0) {
    throw new BadRequestException({ error: "Invalid pagination offset/limit" });
  }
  const safeLimit = normalizeLimit(limit);
  const safeOffset = Math.max(0, Math.floor(offset));
  return Math.floor(safeOffset / safeLimit) + 1;
}

/**
 * Offset-paginates `rows`: derives the page with `Math.floor(offset / limit)`
 * while slicing from the raw offset, so partial offsets are honoured.
 */
export function paginateOffset<T>(
  rows: readonly T[],
  offset: number,
  limit: number
): { items: T[]; page: number; offset: number; limit: number; total: number } {
  const safeLimit = normalizeLimit(limit);
  const page = pageFromOffset(offset, safeLimit);
  const rawStart = Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0;
  const start = Math.min(rawStart, Number.MAX_SAFE_INTEGER);
  return {
    items: rows.slice(start, start + safeLimit),
    page,
    offset: start,
    limit: safeLimit,
    total: rows.length,
  };
}

/**
 * Keyset-paginates `rows` newest first. A page after `cursor` holds only
 * rows strictly older than the cursor's key, so rows inserted between
 * requests (always newer) can't shift later pages into duplicates or
 * gaps — unlike offset pagination.
 */
export function paginateDesc<T>(
  rows: readonly T[],
  keyOf: (row: T) => PageKey,
  query: PageQueryDto,
  defaultLimit: number
): Page<T> {
  const limit = normalizeLimit(query.limit, defaultLimit);
  const after = query.cursor !== undefined ? decodeCursor(query.cursor) : undefined;

  const sorted = [...rows].sort((a, b) => compareDesc(keyOf(a), keyOf(b)));
  const remaining = after ? sorted.filter((row) => compareDesc(after, keyOf(row)) < 0) : sorted;
  const items = remaining.slice(0, limit);
  const hasMore = remaining.length > limit;

  return {
    items,
    nextCursor: hasMore ? encodeCursor(keyOf(items[items.length - 1])) : null,
  };
}
