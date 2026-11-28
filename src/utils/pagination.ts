/**
 * Размер страницы по умолчанию.
 *
 * Было 50: один вызов `list_controllers` отдавал 12 997 символов (≈3.8k
 * токенов) и оставался в истории. 25 даёт тот же обзор за половину цены, а
 * курсор `next_cursor` позволяет добрать остальное осознанно.
 */
export const DEFAULT_PAGE_LIMIT = 25;

export interface PageOptions {
  cursor?: string;
  limit?: number;
}

export function paginate<T>(items: T[], options: PageOptions = {}) {
  const limit = Math.min(Math.max(options.limit ?? 25, 1), 200);
  const offset = decodeCursor(options.cursor);
  const page = items.slice(offset, offset + limit);
  const nextOffset = offset + page.length;
  return {
    items: page,
    page: {
      limit,
      returned: page.length,
      total: items.length,
      next_cursor: nextOffset < items.length ? encodeCursor(nextOffset) : null,
    },
  };
}

function encodeCursor(offset: number): string {
  return Buffer.from(String(offset), 'utf8').toString('base64url');
}

function decodeCursor(cursor?: string): number {
  if (!cursor) return 0;
  const value = Number(Buffer.from(cursor, 'base64url').toString('utf8'));
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}
