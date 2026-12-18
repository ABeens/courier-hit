/**
 * Exportacion a Excel de la bitacora de avisos de Helga (pantalla "Avisos de
 * Helga"). Dos libros, con los mismos filtros de la pantalla:
 *
 * - Resumen por fecha: con la forma de la tabla "Por cuenta" de la pantalla
 *   (Cuenta, Avisos, Ultimo aviso, Fallidos, Pendientes...). Una hoja con cada
 *   dia y sus cuentas debajo, y otra con el total por cuenta del rango.
 * - Detalle: un renglon por aviso, ordenado por dia, cuenta y hora.
 *
 * Los dias y las horas van en la hora de Costa Rica: la API guarda UTC, pero la
 * hoja es presentacion y Excel no tiene zona horaria (igual que `reports.xlsx`).
 */
import ExcelJS from 'exceljs';
import {
  STATE_LABELS,
  WEBHOOK_KIND_LABELS,
  WEBHOOK_STATUS_LABELS,
  WebhookKind,
  WebhookStatus,
} from '@courier/shared';
import type { State } from '@courier/shared';
import { toLocalDate } from '../reports/reports.xlsx';

const COLOR = {
  head: 'FF374151',
  headFill: 'FFF3F4F6',
  groupFill: 'FFF9FAFB',
  border: 'FFE5E7EB',
} as const;

const FONT = 'Segoe UI';
const DATE_FORMAT = 'dd/mm/yyyy';
const DATE_TIME_FORMAT = 'dd/mm/yyyy hh:mm:ss';
const TIME_FORMAT = 'hh:mm:ss';

/** Orden de los resultados en las columnas: primero lo que pide atencion. */
const STATUS_ORDER: WebhookStatus[] = [
  WebhookStatus.Failed,
  WebhookStatus.Pending,
  WebhookStatus.Processed,
  WebhookStatus.Ignored,
  WebhookStatus.Duplicate,
];

/** Conteos de un renglon del resumen. */
export interface SummaryCounts {
  total: number;
  /** Instante UTC del ultimo aviso del renglon (ISO). */
  lastReceivedAt: string;
  byKind: Record<WebhookKind, number>;
  byStatus: Record<WebhookStatus, number>;
}

/** Una cuenta: en un dia, o en todo el rango del filtro. */
export interface AccountSummaryRow extends SummaryCounts {
  account: string;
  /** Nombre de la cuenta Miami; null si no es ninguna de las nuestras. */
  accountName: string | null;
}

/** Un dia (local `YYYY-MM-DD`) con sus cuentas, ordenadas. */
export interface DaySummaryRow extends SummaryCounts {
  day: string;
  accounts: AccountSummaryRow[];
}

export interface DetailRow {
  day: string;
  receivedAt: string;
  processedAt: string | null;
  account: string;
  accountName: string | null;
  keyAccount: string;
  kind: WebhookKind;
  hawb: string;
  externalId: string;
  providerState: string | null;
  status: WebhookStatus;
  result: string | null;
  attempts: number;
  shipmentCode: string | null;
  shipmentState: State | null;
  clientCode: string | null;
}

/** Dia `YYYY-MM-DD` como fecha de Excel (medianoche, sin hora oculta). */
function dayToDate(day: string): Date {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y!, m! - 1, d!));
}

/** Hora de pared de un instante como fraccion de dia (celda de solo hora). */
function timeOfDay(iso: string): number {
  const local = toLocalDate(iso);
  return (local.getUTCHours() * 3600 + local.getUTCMinutes() * 60 + local.getUTCSeconds()) / 86_400;
}

interface Column<T> {
  label: string;
  value: (row: T) => ExcelJS.CellValue;
  format?: string;
  width: number;
}

/** Hoja con encabezado congelado, autofiltro y, opcionalmente, renglon de totales. */
function addSheet<T>(
  workbook: ExcelJS.Workbook,
  name: string,
  columns: Column<T>[],
  rows: T[],
  totals?: ExcelJS.CellValue[],
  /** `group`: renglon de cabecera (en negrita, con fondo). `child`: renglon agrupado bajo el anterior. */
  rowKind?: (row: T) => 'group' | 'child' | undefined,
): void {
  const ws = workbook.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });

  const header = ws.addRow(columns.map((c) => c.label));
  header.eachCell((cell) => {
    cell.font = { name: FONT, size: 10, bold: true, color: { argb: COLOR.head } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLOR.headFill } };
    cell.border = { bottom: { style: 'thin', color: { argb: COLOR.border } } };
    cell.alignment = { vertical: 'middle', wrapText: true };
  });

  for (const row of rows) {
    const kind = rowKind?.(row);
    const added = ws.addRow(columns.map((c) => c.value(row)));
    // Los renglones de cuenta quedan plegables bajo su dia (esquema de Excel).
    if (kind === 'child') added.outlineLevel = 1;
    added.eachCell({ includeEmpty: kind === 'group' }, (cell, col) => {
      cell.font = { name: FONT, size: 10, bold: kind === 'group' };
      if (kind === 'group') {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: COLOR.groupFill } };
        cell.border = { top: { style: 'thin', color: { argb: COLOR.border } } };
      }
      const format = columns[col - 1]?.format;
      if (format) cell.numFmt = format;
    });
  }
  if (rowKind) ws.properties.outlineProperties = { summaryBelow: false, summaryRight: true };

  if (totals) {
    const added = ws.addRow(totals);
    added.eachCell((cell) => {
      cell.font = { name: FONT, size: 10, bold: true };
      cell.border = { top: { style: 'thin', color: { argb: COLOR.border } } };
    });
  }

  columns.forEach((c, i) => {
    ws.getColumn(i + 1).width = c.width;
  });
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };
}

/**
 * Columnas de conteo, en el orden de la tabla "Por cuenta" de la pantalla
 * (Avisos, Ultimo aviso, Fallidos, Pendientes) y luego el resto.
 */
function countColumns<T extends SummaryCounts>(): Column<T>[] {
  return [
    { label: 'Avisos', value: (r) => r.total, format: '#,##0', width: 10 },
    {
      label: 'Último aviso',
      value: (r) => (r.lastReceivedAt ? toLocalDate(r.lastReceivedAt) : null),
      format: DATE_TIME_FORMAT,
      width: 20,
    },
    ...STATUS_ORDER.map<Column<T>>((s) => ({
      label: WEBHOOK_STATUS_LABELS[s],
      value: (r) => r.byStatus[s],
      format: '#,##0',
      width: 12,
    })),
    ...Object.values(WebhookKind).map<Column<T>>((k) => ({
      label: WEBHOOK_KIND_LABELS[k],
      value: (r) => r.byKind[k],
      format: '#,##0',
      width: 18,
    })),
  ];
}

/** Renglon de totales de un grupo de renglones, alineado con `countColumns`. */
function sumCounts(rows: SummaryCounts[]): ExcelJS.CellValue[] {
  const last = rows.reduce((max, r) => (r.lastReceivedAt > max ? r.lastReceivedAt : max), '');
  return [
    rows.reduce((n, r) => n + r.total, 0),
    last ? toLocalDate(last) : null,
    ...STATUS_ORDER.map((s) => rows.reduce((n, r) => n + r.byStatus[s], 0)),
    ...Object.values(WebhookKind).map((k) => rows.reduce((n, r) => n + r.byKind[k], 0)),
  ];
}

async function toBytes(workbook: ExcelJS.Workbook): Promise<Uint8Array<ArrayBuffer>> {
  // Copia a un `Uint8Array` propio: es lo que acepta `c.body` de Hono.
  const data = new Uint8Array(await workbook.xlsx.writeBuffer());
  const out = new Uint8Array(data.byteLength);
  out.set(data);
  return out;
}

/** Renglon de la hoja por fecha y cuenta: la cabecera del dia o una de sus cuentas. */
type DayAccountLine = SummaryCounts & { day: string; account: string; accountName: string | null; group: boolean };

/**
 * Libro "Resumen por fecha":
 * - "Por fecha y cuenta": cada dia en un renglon (total del dia) y debajo sus
 *   cuentas, plegables.
 * - "Por cuenta": la misma tabla de la pantalla, sobre el rango del filtro.
 */
export async function renderWebhookSummaryXlsx(
  accounts: AccountSummaryRow[],
  days: DaySummaryRow[],
): Promise<Uint8Array<ArrayBuffer>> {
  const workbook = new ExcelJS.Workbook();

  const lines: DayAccountLine[] = days.flatMap((d) => [
    {
      ...d,
      account: `Todas (${d.accounts.length} ${d.accounts.length === 1 ? 'cuenta' : 'cuentas'})`,
      accountName: null,
      group: true,
    },
    ...d.accounts.map((a) => ({ ...a, day: d.day, group: false })),
  ]);
  addSheet<DayAccountLine>(
    workbook,
    'Por fecha y cuenta',
    [
      { label: 'Fecha', value: (r) => dayToDate(r.day), format: DATE_FORMAT, width: 12 },
      { label: 'Cuenta', value: (r) => r.account, width: 18 },
      { label: 'Nombre de la cuenta', value: (r) => r.accountName, width: 28 },
      ...countColumns<DayAccountLine>(),
    ],
    lines,
    ['Total', null, null, ...sumCounts(days)],
    (r) => (r.group ? 'group' : 'child'),
  );

  addSheet<AccountSummaryRow>(
    workbook,
    'Por cuenta',
    [
      { label: 'Cuenta', value: (r) => r.account, width: 14 },
      { label: 'Nombre de la cuenta', value: (r) => r.accountName, width: 28 },
      ...countColumns<AccountSummaryRow>(),
    ],
    accounts,
    ['Total', null, ...sumCounts(accounts)],
  );

  return toBytes(workbook);
}

/** Libro "Detalle": un renglon por aviso. */
export async function renderWebhookDetailXlsx(rows: DetailRow[]): Promise<Uint8Array<ArrayBuffer>> {
  const workbook = new ExcelJS.Workbook();
  addSheet<DetailRow>(workbook, 'Detalle', [
    { label: 'Fecha', value: (r) => dayToDate(r.day), format: DATE_FORMAT, width: 12 },
    { label: 'Cuenta', value: (r) => r.account, width: 14 },
    { label: 'Nombre de la cuenta', value: (r) => r.accountName, width: 28 },
    { label: 'Hora', value: (r) => timeOfDay(r.receivedAt), format: TIME_FORMAT, width: 10 },
    { label: 'Tipo de aviso', value: (r) => WEBHOOK_KIND_LABELS[r.kind] ?? r.kind, width: 20 },
    { label: 'HAWB', value: (r) => r.hawb, width: 18 },
    { label: 'Estado en Helga', value: (r) => r.providerState, width: 28 },
    { label: 'Resultado', value: (r) => WEBHOOK_STATUS_LABELS[r.status] ?? r.status, width: 13 },
    { label: 'Qué pasó', value: (r) => r.result, width: 60 },
    { label: 'Intentos', value: (r) => r.attempts, format: '0', width: 9 },
    { label: 'Trámite', value: (r) => r.shipmentCode, width: 16 },
    { label: 'Estado del trámite', value: (r) => (r.shipmentState ? STATE_LABELS[r.shipmentState] : null), width: 26 },
    { label: 'Cliente', value: (r) => r.clientCode, width: 14 },
    {
      label: 'Procesado',
      value: (r) => (r.processedAt ? toLocalDate(r.processedAt) : null),
      format: DATE_TIME_FORMAT,
      width: 20,
    },
    { label: 'Id del evento (code / evento_id)', value: (r) => r.externalId, width: 24 },
    { label: 'Cuenta de la llave', value: (r) => r.keyAccount, width: 14 },
  ], rows);
  return toBytes(workbook);
}
