import { CODES, statusOf } from '../kernel/errors.cjs';

export function createHistoryRoutes({ kernel, normalizeMessage }) {
  return new Map([['GET /api/history', async ({ url, send }) => {
    if (typeof kernel.historyPage !== 'function') return send(501, { code: CODES.UNSUPPORTED, error: '原生历史接口不可用' });
    try {
      const page = await kernel.historyPage({
        cursor: url.searchParams.get('cursor') || '', direction: url.searchParams.get('direction') || undefined,
        scene: url.searchParams.get('scene'), peerId: url.searchParams.get('peer_id'),
        anchor: url.searchParams.get('anchor') || '', anchorSeq: url.searchParams.get('anchor_seq') || '',
        limit: Number(url.searchParams.get('limit') || 20), includeAnchor: url.searchParams.get('include_anchor') === '1',
      });
      return send(200, { messages: page.messages.map(normalizeMessage), anchor: page.anchor, has_more: page.hasMore, next_cursor: page.nextCursor });
    } catch (error) { return send(statusOf(error), { code: error.code || CODES.INTERNAL, error: error.message }); }
  }]]);
}
