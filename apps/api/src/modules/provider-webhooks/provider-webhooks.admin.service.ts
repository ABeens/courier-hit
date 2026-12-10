/**
 * Bitacora de avisos de Helga para el portal (solo lectura, solo admin).
 * Serializa las filas al contrato de `@courier/shared`: instantes en ISO UTC.
 */
import { WebhookStatus, paged } from '@courier/shared';
import type {
  ListWebhookEventsQuery,
  Page,
  WebhookEventDetailDto,
  WebhookEventDto,
  WebhookEventsSummary,
  WebhookKind,
} from '@courier/shared';
import { AppError } from '../../core/errors';
import { providerWebhooksAdminRepo } from './provider-webhooks.admin.repo';

type Row = Awaited<ReturnType<typeof providerWebhooksAdminRepo.list>>['rows'][number];

function toDto(row: Row): WebhookEventDto {
  return {
    id: row.id,
    kind: row.kind as WebhookKind,
    status: row.status as WebhookStatus,
    receivedAt: row.receivedAt.toISOString(),
    processedAt: row.processedAt ? row.processedAt.toISOString() : null,
    account: row.account,
    keyAccount: row.keyAccount,
    hawb: row.hawb,
    externalId: row.externalId,
    providerState: row.providerState,
    result: row.result,
    attempts: row.attempts,
    shipmentId: row.shipmentId,
    shipmentCode: row.shipmentCode,
    clientCode: row.clientCode,
  };
}

/** `max(received_at)` llega como texto o Date segun el driver; se normaliza a ISO. */
function iso(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

export const providerWebhooksAdminService = {
  async list(query: ListWebhookEventsQuery): Promise<Page<WebhookEventDto> & { summary: WebhookEventsSummary }> {
    const [{ rows, total }, statusRows, accountRows] = await Promise.all([
      providerWebhooksAdminRepo.list(query),
      providerWebhooksAdminRepo.countByStatus(query),
      providerWebhooksAdminRepo.accounts(),
    ]);

    const byStatus = Object.fromEntries(Object.values(WebhookStatus).map((s) => [s, 0])) as Record<
      WebhookStatus,
      number
    >;
    for (const r of statusRows) {
      if (r.status in byStatus) byStatus[r.status as WebhookStatus] = r.n;
    }

    return {
      ...paged(rows.map(toDto), total, query),
      summary: {
        byStatus,
        accounts: accountRows.map((a) => ({
          account: a.account,
          total: Number(a.total),
          failed: Number(a.failed),
          pending: Number(a.pending),
          lastReceivedAt: iso(a.lastReceivedAt),
        })),
      },
    };
  },

  async get(id: string): Promise<WebhookEventDetailDto> {
    const row = await providerWebhooksAdminRepo.find(id);
    if (!row) throw new AppError('WEBHOOK_EVENT_NOT_FOUND', 'No existe ese aviso.', 404);
    return { ...toDto(row), payload: row.payload };
  },
};
