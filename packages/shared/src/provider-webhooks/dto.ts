/**
 * Bitacora de los avisos (webhooks) de Helga, vista desde el portal.
 *
 * Cada aviso que manda Helga queda en `provider_webhook_events` con su cuerpo
 * original, la hora de llegada y el resultado de procesarlo (ver el modulo
 * `provider-webhooks` de la API). Esta es la lectura de esa tabla para la
 * pantalla "Avisos de Helga": solo lectura y solo admin.
 */
import { z } from 'zod';
import { paginationQuerySchema } from '../http/pagination';

/** Tipo de aviso. Valores iguales a la columna `kind`. */
export enum WebhookKind {
  /** Creacion de paquete (`POST /api/webhooks/helga/paquetes`). */
  Package = 'package',
  /** Nuevo estado de la guia (`POST /api/webhooks/helga/tracking`). */
  Tracking = 'tracking',
}

export const WEBHOOK_KIND_LABELS: Record<WebhookKind, string> = {
  [WebhookKind.Package]: 'Creación de paquete',
  [WebhookKind.Tracking]: 'Cambio de estado',
};

/** Resultado de un aviso. Valores iguales a la columna `status`. */
export enum WebhookStatus {
  /** Guardado, esperando al procesador. */
  Pending = 'pending',
  /** Hizo algo: creo o asocio un tramite, o movio su estado. */
  Processed = 'processed',
  /** Reenvio de algo que ya teniamos. */
  Duplicate = 'duplicate',
  /** Se considero y no cambio nada (el campo `result` dice por que). */
  Ignored = 'ignored',
  /** Fallo tecnico; se reintenta hasta 5 veces. */
  Failed = 'failed',
}

export const WEBHOOK_STATUS_LABELS: Record<WebhookStatus, string> = {
  [WebhookStatus.Pending]: 'Pendiente',
  [WebhookStatus.Processed]: 'Procesado',
  [WebhookStatus.Duplicate]: 'Duplicado',
  [WebhookStatus.Ignored]: 'Sin cambios',
  [WebhookStatus.Failed]: 'Fallido',
};

/** Intentos maximos del procesador ante fallos tecnicos. */
export const WEBHOOK_MAX_ATTEMPTS = 5;

const instantSchema = z.string().datetime({ offset: true, message: 'Fecha inválida.' });

/** Filtros de la bitacora, comunes al listado y a la exportacion. Todos se aplican en SQL. */
export const webhookEventsFilterSchema = z.object({
  /** Busca en el HAWB, el id del evento, el resultado y el consecutivo del tramite. */
  q: z.string().trim().optional(),
  kind: z.nativeEnum(WebhookKind).optional(),
  status: z.nativeEnum(WebhookStatus).optional(),
  /** Cuenta Miami del paquete (`SJO...`). */
  account: z.string().trim().max(32).optional(),
  /** Inicio del rango por hora de llegada, inclusive. */
  from: instantSchema.optional(),
  /** Fin del rango, exclusivo (la web manda el inicio del dia siguiente). */
  to: instantSchema.optional(),
});
export type WebhookEventsFilter = z.infer<typeof webhookEventsFilterSchema>;

/** Filtros del listado (pagina a pagina). */
export const listWebhookEventsQuerySchema = webhookEventsFilterSchema.merge(paginationQuerySchema);
export type ListWebhookEventsQuery = z.infer<typeof listWebhookEventsQuerySchema>;

/** Que Excel se baja desde la pantalla "Avisos de Helga". */
export enum WebhookExportReport {
  /** Conteos por dia (y por dia y cuenta): tipos de aviso y resultados. */
  Summary = 'summary',
  /** Un renglon por aviso, ordenado por dia, cuenta y hora. */
  Detail = 'detail',
}

export const WEBHOOK_EXPORT_LABELS: Record<WebhookExportReport, string> = {
  [WebhookExportReport.Summary]: 'Resumen por fecha',
  [WebhookExportReport.Detail]: 'Detalle por fecha y cuenta',
};

/**
 * Tope de renglones del detalle. Pasado este numero se pide acotar el filtro
 * (por ejemplo, el rango de fechas) en vez de recortar en silencio.
 */
export const WEBHOOK_EXPORT_MAX_ROWS = 50_000;

/** Exportacion a Excel: los mismos filtros del listado, sin paginar. */
export const exportWebhookEventsQuerySchema = webhookEventsFilterSchema.extend({
  report: z.nativeEnum(WebhookExportReport),
});
export type ExportWebhookEventsQuery = z.infer<typeof exportWebhookEventsQuerySchema>;

/** Fila del listado. */
export interface WebhookEventDto {
  id: string;
  kind: WebhookKind;
  status: WebhookStatus;
  /** Instante UTC de llegada (ISO 8601); la vista lo pasa a hora local. */
  receivedAt: string;
  /** Instante UTC del ultimo procesamiento; null si sigue pendiente. */
  processedAt: string | null;
  /**
   * Cuenta Miami del paquete: `shipper.code` en la creacion; en el tracking, la
   * de la creacion del mismo HAWB (el tracking no la trae). Si no se conoce, la
   * cuenta de la llave con que entro.
   */
  account: string;
  /**
   * A nombre de quien esta la cuenta Miami ("ZUCA"): de la configuracion para
   * la principal y de `provider_accounts` para las exclusivas. null si la
   * cuenta no es ninguna de las nuestras.
   */
  accountName: string | null;
  /** Cuenta de la llave con que entro (hoy, una sola para todo el ambiente). */
  keyAccount: string;
  hawb: string;
  /** Llave de idempotencia: `code` (creacion) o `evento_id` (tracking). */
  externalId: string;
  /** Estado que mando Helga (`estado_de_guia.descripcion`); null en la creacion. */
  providerState: string | null;
  /** Que se hizo o por que no se hizo nada, en texto. */
  result: string | null;
  attempts: number;
  /** Tramite creado o tocado; null si no hubo. */
  shipmentId: string | null;
  shipmentCode: string | null;
  /** Dueño ACTUAL del tramite; null si no hay tramite o sigue sin dueño. */
  clientCode: string | null;
}

/** Detalle de un aviso: la fila mas el cuerpo original. */
export interface WebhookEventDetailDto extends WebhookEventDto {
  /** Cuerpo JSON tal cual llego. */
  payload: unknown;
}

/** Resumen de una cuenta: para ver de un vistazo si a alguna dejaron de llegarle avisos. */
export interface WebhookAccountSummary {
  account: string;
  /** Nombre de la cuenta Miami; null si no es ninguna de las nuestras. */
  accountName: string | null;
  total: number;
  failed: number;
  pending: number;
  /** Instante UTC del ultimo aviso recibido de la cuenta. */
  lastReceivedAt: string;
}

/** Contadores que acompañan al listado. */
export interface WebhookEventsSummary {
  /** Avisos por resultado, con los filtros aplicados salvo el de resultado. */
  byStatus: Record<WebhookStatus, number>;
  /** Una fila por cuenta, sobre TODA la bitacora (sin filtros). */
  accounts: WebhookAccountSummary[];
}
