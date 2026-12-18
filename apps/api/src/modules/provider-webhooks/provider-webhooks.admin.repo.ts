/**
 * Lectura de la bitacora de avisos de Helga para el portal (pantalla "Avisos de
 * Helga", solo admin). No escribe nada: la escritura es del receptor y del
 * procesador (`provider-webhooks.repo.ts`).
 */
import { and, asc, count, desc, eq, gte, ilike, lt, or, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { BUSINESS_TIME_ZONE, toSlice } from '@courier/shared';
import type { ListWebhookEventsQuery, WebhookEventsFilter } from '@courier/shared';
import { db } from '../../core/db';
import { clients } from '../auth/auth.schema';
import { providerAccounts } from '../provider-accounts/provider-accounts.schema';
import { shipments } from '../shipments/shipments.schema';
import { providerWebhookEvents as e } from './provider-webhooks.schema';

/**
 * Cuenta Miami del aviso. La creacion la trae en `shipper.code`; el tracking no,
 * asi que se toma la de la creacion del mismo HAWB. Si tampoco hay, la de la
 * llave. Subconsulta correlacionada: se evalua solo para las filas que se piden
 * (usa `provider_webhook_events_hawb_idx`).
 */
const accountExpr = sql<string>`coalesce(
  ${e.payload}->'shipper'->>'code',
  (select p.payload->'shipper'->>'code' from provider_webhook_events p
    where p.kind = 'package' and upper(p.hawb) = upper(${e.hawb})
    order by p.received_at limit 1),
  ${e.accountCode}
)`;

const providerStateExpr = sql<string | null>`${e.payload}->'estado_de_guia'->>'descripcion'`;

/**
 * Dia de llegada en la hora del negocio (Costa Rica), como `YYYY-MM-DD`. Solo
 * para agrupar la exportacion: el dato guardado sigue en UTC. La zona va como
 * literal (es una constante nuestra) para que la expresion sea identica donde
 * se repite.
 */
const localDayExpr = sql<string>`to_char(${e.receivedAt} at time zone ${sql.raw(`'${BUSINESS_TIME_ZONE}'`)}, 'YYYY-MM-DD')`;

const columns = {
  id: e.id,
  kind: e.kind,
  status: e.status,
  receivedAt: e.receivedAt,
  processedAt: e.processedAt,
  account: accountExpr,
  keyAccount: e.accountCode,
  hawb: e.hawb,
  externalId: e.externalId,
  providerState: providerStateExpr,
  result: e.result,
  attempts: e.attempts,
  shipmentId: e.shipmentId,
  shipmentCode: shipments.code,
  clientCode: clients.code,
};

/** Condiciones de los filtros. `withStatus = false` para los contadores por resultado. */
function buildConditions(query: WebhookEventsFilter, withStatus: boolean): SQL[] {
  const conds: SQL[] = [];
  if (query.kind) conds.push(eq(e.kind, query.kind));
  if (withStatus && query.status) conds.push(eq(e.status, query.status));
  if (query.account) conds.push(sql`upper(${accountExpr}) = upper(${query.account})`);
  // Inicio inclusive, fin exclusivo (la web manda el arranque del dia siguiente).
  if (query.from) conds.push(gte(e.receivedAt, new Date(query.from)));
  if (query.to) conds.push(lt(e.receivedAt, new Date(query.to)));
  if (query.q) {
    const term = `%${query.q}%`;
    const match = or(
      ilike(e.hawb, term),
      ilike(e.externalId, term),
      ilike(e.result, term),
      ilike(shipments.code, term),
    );
    if (match) conds.push(match);
  }
  return conds;
}

export const providerWebhooksAdminRepo = {
  /** Una pagina de avisos, del mas reciente al mas viejo, y el total filtrado. */
  async list(query: ListWebhookEventsQuery) {
    const where = and(...buildConditions(query, true));
    const { limit, offset } = toSlice(query);

    const [rows, [totalRow]] = await Promise.all([
      db
        .select(columns)
        .from(e)
        .leftJoin(shipments, eq(e.shipmentId, shipments.id))
        .leftJoin(clients, eq(shipments.clientId, clients.id))
        .where(where)
        // Desempate por id: regla de `http/pagination` (orden determinista).
        .orderBy(desc(e.receivedAt), desc(e.id))
        .limit(limit)
        .offset(offset),
      db
        .select({ total: count() })
        .from(e)
        .leftJoin(shipments, eq(e.shipmentId, shipments.id))
        .where(where),
    ]);
    return { rows, total: totalRow?.total ?? 0 };
  },

  /** Avisos por resultado, con los mismos filtros salvo el de resultado. */
  async countByStatus(query: ListWebhookEventsQuery) {
    return db
      .select({ status: e.status, n: count() })
      .from(e)
      .leftJoin(shipments, eq(e.shipmentId, shipments.id))
      .where(and(...buildConditions(query, false)))
      .groupBy(e.status);
  },

  /** Una fila por cuenta sobre toda la bitacora: totales y ultimo aviso. */
  async accounts() {
    return db
      .select({
        account: sql<string>`acc`,
        total: sql<number>`count(*)::int`,
        failed: sql<number>`(count(*) filter (where status = 'failed'))::int`,
        pending: sql<number>`(count(*) filter (where status = 'pending'))::int`,
        lastReceivedAt: sql<Date>`max(received_at)`,
      })
      .from(
        db
          .select({ acc: sql<string>`${accountExpr}`.as('acc'), status: e.status, received_at: e.receivedAt })
          .from(e)
          .as('t'),
      )
      .groupBy(sql`acc`)
      .orderBy(sql`acc`);
  },

  /**
   * Avisos del filtro para el Excel de detalle, sin paginar: por dia local,
   * cuenta y hora de llegada. Trae hasta `limit` filas (el servicio pide una
   * de mas para saber si se paso del tope).
   */
  async exportRows(filter: WebhookEventsFilter, limit: number) {
    return db
      .select({ ...columns, day: localDayExpr, shipmentState: shipments.state })
      .from(e)
      .leftJoin(shipments, eq(e.shipmentId, shipments.id))
      .leftJoin(clients, eq(shipments.clientId, clients.id))
      .where(and(...buildConditions(filter, true)))
      .orderBy(asc(localDayExpr), sql`upper(${accountExpr})`, asc(e.receivedAt), asc(e.id))
      .limit(limit);
  },

  /** Conteos del filtro por dia local, cuenta, tipo y resultado (para el resumen). */
  async dailyCounts(filter: WebhookEventsFilter) {
    const t = db
      .select({
        day: localDayExpr.as('day'),
        acc: sql<string>`${accountExpr}`.as('acc'),
        kind: e.kind,
        status: e.status,
        receivedAt: e.receivedAt,
      })
      .from(e)
      .leftJoin(shipments, eq(e.shipmentId, shipments.id))
      .where(and(...buildConditions(filter, true)))
      .as('t');
    return db
      .select({
        day: t.day,
        account: t.acc,
        kind: t.kind,
        status: t.status,
        n: sql<number>`count(*)::int`,
        lastReceivedAt: sql<Date | string>`max(${t.receivedAt})`,
      })
      .from(t)
      .groupBy(t.day, t.acc, t.kind, t.status)
      .orderBy(t.day, t.acc);
  },

  /** Codigo y nombre de las cuentas exclusivas (las de terceros); son un punado. */
  async exclusiveAccountNames() {
    return db.select({ code: providerAccounts.code, name: providerAccounts.name }).from(providerAccounts);
  },

  /** Un aviso con su cuerpo original. */
  async find(id: string) {
    const [row] = await db
      .select({ ...columns, payload: e.payload })
      .from(e)
      .leftJoin(shipments, eq(e.shipmentId, shipments.id))
      .leftJoin(clients, eq(shipments.clientId, clients.id))
      .where(eq(e.id, id))
      .limit(1);
    return row ?? null;
  },
};
