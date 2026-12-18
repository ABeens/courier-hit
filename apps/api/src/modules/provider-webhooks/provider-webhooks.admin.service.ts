/**
 * Bitacora de avisos de Helga para el portal (solo lectura, solo admin).
 * Serializa las filas al contrato de `@courier/shared`: instantes en ISO UTC.
 */
import { WEBHOOK_EXPORT_MAX_ROWS, WebhookKind, WebhookStatus, paged } from '@courier/shared';
import type {
  ListWebhookEventsQuery,
  State,
  WebhookEventsFilter,
  Page,
  WebhookEventDetailDto,
  WebhookEventDto,
  WebhookEventsSummary,
} from '@courier/shared';
import { helgaAccounts } from '../../core/config';
import { AppError } from '../../core/errors';
import { providerWebhooksAdminRepo } from './provider-webhooks.admin.repo';
import type { AccountSummaryRow, DaySummaryRow, DetailRow, SummaryCounts } from './provider-webhooks.xlsx';

type Row = Awaited<ReturnType<typeof providerWebhooksAdminRepo.list>>['rows'][number];

/** Nombre de cada cuenta Miami por su codigo en mayusculas. */
type AccountNames = ReadonlyMap<string, string>;

/**
 * Nombres de las cuentas Miami: la principal (y las demas de la configuracion,
 * `HELGA_ACCOUNTS`) y las exclusivas de `provider_accounts`. Si un codigo esta
 * en las dos, manda el de la tabla, que es el que se edita desde el portal.
 */
async function accountNames(): Promise<AccountNames> {
  const names = new Map<string, string>();
  for (const a of helgaAccounts) names.set(a.code.toUpperCase(), a.name);
  for (const a of await providerWebhooksAdminRepo.exclusiveAccountNames()) names.set(a.code.toUpperCase(), a.name);
  return names;
}

function nameOf(names: AccountNames, account: string): string | null {
  return names.get(account.toUpperCase()) ?? null;
}

function toDto(row: Row, names: AccountNames): WebhookEventDto {
  return {
    id: row.id,
    kind: row.kind as WebhookKind,
    status: row.status as WebhookStatus,
    receivedAt: row.receivedAt.toISOString(),
    processedAt: row.processedAt ? row.processedAt.toISOString() : null,
    account: row.account,
    accountName: nameOf(names, row.account),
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

function emptyCounts(): SummaryCounts {
  return {
    total: 0,
    lastReceivedAt: '',
    byKind: Object.fromEntries(Object.values(WebhookKind).map((k) => [k, 0])) as Record<WebhookKind, number>,
    byStatus: Object.fromEntries(Object.values(WebhookStatus).map((s) => [s, 0])) as Record<WebhookStatus, number>,
  };
}

function addTo(counts: SummaryCounts, kind: string, status: string, n: number, last: string): void {
  counts.total += n;
  // ISO UTC con el mismo formato: la comparacion de texto ordena en el tiempo.
  if (!counts.lastReceivedAt || last > counts.lastReceivedAt) counts.lastReceivedAt = last;
  if (kind in counts.byKind) counts.byKind[kind as WebhookKind] += n;
  if (status in counts.byStatus) counts.byStatus[status as WebhookStatus] += n;
}

export const providerWebhooksAdminService = {
  async list(query: ListWebhookEventsQuery): Promise<Page<WebhookEventDto> & { summary: WebhookEventsSummary }> {
    const [{ rows, total }, statusRows, accountRows, names] = await Promise.all([
      providerWebhooksAdminRepo.list(query),
      providerWebhooksAdminRepo.countByStatus(query),
      providerWebhooksAdminRepo.accounts(),
      accountNames(),
    ]);

    const byStatus = Object.fromEntries(Object.values(WebhookStatus).map((s) => [s, 0])) as Record<
      WebhookStatus,
      number
    >;
    for (const r of statusRows) {
      if (r.status in byStatus) byStatus[r.status as WebhookStatus] = r.n;
    }

    return {
      ...paged(rows.map((r) => toDto(r, names)), total, query),
      summary: {
        byStatus,
        accounts: accountRows.map((a) => ({
          account: a.account,
          accountName: nameOf(names, a.account),
          total: Number(a.total),
          failed: Number(a.failed),
          pending: Number(a.pending),
          lastReceivedAt: iso(a.lastReceivedAt),
        })),
      },
    };
  },

  /**
   * Resumen del filtro para el Excel, con la misma forma que la tabla "Por
   * cuenta" de la pantalla: el total por cuenta del rango, y cada dia con sus
   * cuentas debajo.
   */
  async exportSummary(
    filter: WebhookEventsFilter,
  ): Promise<{ accounts: AccountSummaryRow[]; days: DaySummaryRow[] }> {
    const [rows, names] = await Promise.all([providerWebhooksAdminRepo.dailyCounts(filter), accountNames()]);
    const accountName = nameOf.bind(null, names);
    const accounts = new Map<string, AccountSummaryRow>();
    const days = new Map<string, DaySummaryRow & { byAccount: Map<string, AccountSummaryRow> }>();
    // Las filas llegan ordenadas por dia y cuenta: los Map conservan ese orden.
    for (const r of rows) {
      const n = Number(r.n);
      const last = iso(r.lastReceivedAt);

      let total = accounts.get(r.account);
      if (!total) accounts.set(r.account, (total = { account: r.account, accountName: accountName(r.account), ...emptyCounts() }));
      addTo(total, r.kind, r.status, n, last);

      let day = days.get(r.day);
      if (!day) days.set(r.day, (day = { day: r.day, accounts: [], byAccount: new Map(), ...emptyCounts() }));
      addTo(day, r.kind, r.status, n, last);

      let acc = day.byAccount.get(r.account);
      if (!acc) {
        day.byAccount.set(r.account, (acc = { account: r.account, accountName: accountName(r.account), ...emptyCounts() }));
        day.accounts.push(acc);
      }
      addTo(acc, r.kind, r.status, n, last);
    }
    return {
      accounts: [...accounts.values()].sort((x, y) => x.account.localeCompare(y.account)),
      days: [...days.values()].map(({ byAccount: _, ...day }) => day),
    };
  },

  /**
   * Avisos del filtro, uno por renglon, para el Excel de detalle. Si pasan del
   * tope se pide acotar el filtro: recortar en silencio daria un Excel que
   * parece completo y no lo es.
   */
  async exportDetail(filter: WebhookEventsFilter): Promise<DetailRow[]> {
    const [rows, names] = await Promise.all([
      providerWebhooksAdminRepo.exportRows(filter, WEBHOOK_EXPORT_MAX_ROWS + 1),
      accountNames(),
    ]);
    if (rows.length > WEBHOOK_EXPORT_MAX_ROWS) {
      throw new AppError(
        'WEBHOOK_EXPORT_TOO_LARGE',
        `Hay más de ${WEBHOOK_EXPORT_MAX_ROWS.toLocaleString('es-CR')} avisos con ese filtro. Acota el rango de fechas.`,
        422,
      );
    }
    return rows.map((r) => ({
      day: r.day,
      receivedAt: r.receivedAt.toISOString(),
      processedAt: r.processedAt ? r.processedAt.toISOString() : null,
      account: r.account,
      accountName: nameOf(names, r.account),
      keyAccount: r.keyAccount,
      kind: r.kind as WebhookKind,
      hawb: r.hawb,
      externalId: r.externalId,
      providerState: r.providerState,
      status: r.status as WebhookStatus,
      result: r.result,
      attempts: r.attempts,
      shipmentCode: r.shipmentCode,
      shipmentState: (r.shipmentState as State | null) ?? null,
      clientCode: r.clientCode,
    }));
  },

  async get(id: string): Promise<WebhookEventDetailDto> {
    const [row, names] = await Promise.all([providerWebhooksAdminRepo.find(id), accountNames()]);
    if (!row) throw new AppError('WEBHOOK_EVENT_NOT_FOUND', 'No existe ese aviso.', 404);
    return { ...toDto(row, names), payload: row.payload };
  },
};
