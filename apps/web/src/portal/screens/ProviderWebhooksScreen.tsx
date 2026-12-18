/**
 * Pantalla "Avisos de Helga" (permiso provider_webhooks.read, solo admin).
 *
 * Es SOLO CONSULTA: la bitacora de cada aviso (webhook) que mando Helga, con su
 * cuerpo original y lo que la plataforma hizo con el (creo o asocio un tramite,
 * movio su estado, o por que no hizo nada). Sirve para trazar un paquete de
 * punta a punta y para ver de un vistazo si a alguna cuenta dejaron de llegarle
 * avisos o si alguno fallo.
 */
import { useState } from 'react';
import {
  WEBHOOK_EXPORT_LABELS,
  WEBHOOK_EXPORT_MAX_ROWS,
  WEBHOOK_KIND_LABELS,
  WEBHOOK_MAX_ATTEMPTS,
  WEBHOOK_STATUS_LABELS,
  WebhookExportReport,
  WebhookKind,
  WebhookStatus,
} from '@courier/shared';
import type {
  ShipmentDto,
  WebhookAccountSummary,
  WebhookEventDetailDto,
  WebhookEventDto,
  WebhookEventsSummary,
} from '@courier/shared';
import { FilterBar } from '../components/FilterBar';
import type { FilterChip } from '../components/FilterBar';
import { EmptyList, ListBody, TableSkeleton } from '../components/ListLoading';
import { ModalOverlay } from '../components/ModalOverlay';
import { Pagination } from '../components/Pagination';
import { API_BASE, ApiError, api } from '../lib/api';
import { formatDayInput, formatDateTimeSeconds, startOfLocalDayUtc, startOfNextLocalDayUtc } from '../lib/datetime';
import { showToast } from '../lib/toast';
import { usePagedList } from '../lib/usePagedList';
import { ShipmentHistoryModal } from './ShipmentHistoryModal';

/** Color de cada resultado: lo que hay que mirar (fallido, pendiente) resalta. */
const STATUS_TONE: Record<WebhookStatus, string> = {
  [WebhookStatus.Processed]: 'ok',
  [WebhookStatus.Duplicate]: 'off',
  [WebhookStatus.Ignored]: 'off',
  [WebhookStatus.Pending]: 'warn',
  [WebhookStatus.Failed]: 'danger',
};

/** Orden de las fichas del resumen: primero lo que pide atención. */
const STATUS_ORDER: WebhookStatus[] = [
  WebhookStatus.Failed,
  WebhookStatus.Pending,
  WebhookStatus.Processed,
  WebhookStatus.Ignored,
  WebhookStatus.Duplicate,
];

/**
 * Horas sin avisos a partir de las cuales una cuenta se marca. Una cuenta
 * activa recibe avisos a diario; un dia entero de silencio merece una mirada
 * (puede ser solo un dia sin paquetes, por eso es aviso y no error).
 */
const QUIET_HOURS = 24;

function StatusPill({ status }: { status: WebhookStatus }) {
  return (
    <span className={`spill ${STATUS_TONE[status]}`}>
      <span className="dot" />
      {WEBHOOK_STATUS_LABELS[status]}
    </span>
  );
}

/**
 * Cuenta Miami: el nombre (a nombre de quien esta) y debajo el casillero. Si la
 * cuenta no es ninguna de las nuestras no hay nombre y queda solo el codigo.
 */
function AccountCell({ account, name }: { account: string; name: string | null }) {
  if (!name) return <span className="mono">{account}</span>;
  return (
    <>
      {name}
      <div className="cell-sub mono">{account}</div>
    </>
  );
}

function hoursSince(iso: string): number {
  return (Date.now() - new Date(iso).getTime()) / 3_600_000;
}

export function ProviderWebhooksScreen() {
  const [q, setQ] = useState('');
  const [kind, setKind] = useState<WebhookKind | ''>('');
  const [status, setStatus] = useState<WebhookStatus | ''>('');
  const [account, setAccount] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [openId, setOpenId] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);

  const list = usePagedList<WebhookEventDto, { summary: WebhookEventsSummary }>(
    '/provider-webhooks/events',
    {
      q: q.trim() || undefined,
      kind: kind || undefined,
      status: status || undefined,
      account: account.trim() || undefined,
      from: from ? startOfLocalDayUtc(from) : undefined,
      to: to ? startOfNextLocalDayUtc(to) : undefined,
    },
    { errorMessage: 'No se pudo cargar la bitácora de avisos.' },
  );
  const summary = list.data?.summary;

  const chips: FilterChip[] = [
    ...(kind ? [{ label: `Tipo: ${WEBHOOK_KIND_LABELS[kind]}`, onClear: () => setKind('') }] : []),
    ...(status ? [{ label: `Resultado: ${WEBHOOK_STATUS_LABELS[status]}`, onClear: () => setStatus('') }] : []),
    ...(account.trim() ? [{ label: `Cuenta: ${account.trim()}`, onClear: () => setAccount('') }] : []),
    ...(from ? [{ label: `Desde: ${formatDayInput(from)}`, onClear: () => setFrom('') }] : []),
    ...(to ? [{ label: `Hasta: ${formatDayInput(to)}`, onClear: () => setTo('') }] : []),
  ];
  const filtered = Boolean(kind || status || account.trim() || from || to || q.trim());

  /**
   * La descarga es una navegacion normal y no un `fetch`: el navegador tiene que
   * recibir el `content-disposition` para guardar el archivo, y la cookie de
   * sesion viaja igual por ser el mismo origen de la API. Lleva los mismos
   * filtros que la lista: lo que se ve es lo que se exporta.
   */
  function downloadExport(report: WebhookExportReport) {
    const params = new URLSearchParams({ report });
    if (q.trim()) params.set('q', q.trim());
    if (kind) params.set('kind', kind);
    if (status) params.set('status', status);
    if (account.trim()) params.set('account', account.trim());
    if (from) params.set('from', startOfLocalDayUtc(from));
    if (to) params.set('to', startOfNextLocalDayUtc(to));
    window.open(`${API_BASE}/api/provider-webhooks/events/export.xlsx?${params.toString()}`, '_blank');
    setExporting(false);
  }

  return (
    <div className="fadeIn">
      <div className="head-row">
        <div>
          <div className="title">Avisos de Helga</div>
          {list.data && <div className="count">{list.total.toLocaleString('es-CR')} avisos</div>}
        </div>
        <div className="actions">
          <button
            type="button"
            className="btn btn-ghost"
            disabled={!list.data || list.total === 0}
            title="Bajar en Excel un resumen por fecha o el detalle por fecha y cuenta, con los filtros aplicados"
            onClick={() => setExporting(true)}
          >
            Exportar
          </button>
        </div>
      </div>

      {list.error && <div className="banner err" style={{ marginBottom: 14 }}>{list.error}</div>}

      {summary && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, marginBottom: 14 }}>
          {STATUS_ORDER.map((s) => {
            const active = status === s;
            return (
              <button
                key={s}
                type="button"
                className={`spill ${STATUS_TONE[s]}`}
                style={{ cursor: 'pointer', border: active ? '1px solid currentColor' : '1px solid transparent' }}
                onClick={() => setStatus(active ? '' : s)}
                title={active ? 'Quitar filtro' : `Ver solo: ${WEBHOOK_STATUS_LABELS[s]}`}
              >
                <span className="dot" />
                {WEBHOOK_STATUS_LABELS[s]}: {summary.byStatus[s].toLocaleString('es-CR')}
              </button>
            );
          })}
        </div>
      )}

      {summary && summary.accounts.length > 0 && (
        <AccountsSummary
          accounts={summary.accounts}
          selected={account.trim()}
          onSelect={(code) => setAccount(account.trim().toUpperCase() === code.toUpperCase() ? '' : code)}
        />
      )}

      <FilterBar
        search={{ value: q, onChange: setQ, placeholder: 'Buscar por HAWB, id del evento, trámite o resultado…' }}
        chips={chips}
        onClearAll={() => {
          setKind('');
          setStatus('');
          setAccount('');
          setFrom('');
          setTo('');
        }}
      >
        <div className="field-pair">
          <div>
            <label className="field-label" htmlFor="wh-kind">Tipo de aviso</label>
            <select id="wh-kind" className="input" value={kind} onChange={(e) => setKind(e.target.value as WebhookKind | '')}>
              <option value="">Todos</option>
              {Object.values(WebhookKind).map((k) => (
                <option key={k} value={k}>{WEBHOOK_KIND_LABELS[k]}</option>
              ))}
            </select>
          </div>
          <div>
            <label className="field-label" htmlFor="wh-status">Resultado</label>
            <select id="wh-status" className="input" value={status} onChange={(e) => setStatus(e.target.value as WebhookStatus | '')}>
              <option value="">Todos</option>
              {STATUS_ORDER.map((s) => (
                <option key={s} value={s}>{WEBHOOK_STATUS_LABELS[s]}</option>
              ))}
            </select>
          </div>
        </div>
        <div>
          <label className="field-label" htmlFor="wh-account">Cuenta Miami</label>
          <input
            id="wh-account"
            className="input"
            placeholder="SJO…"
            value={account}
            onChange={(e) => setAccount(e.target.value)}
          />
        </div>
        <div className="field-pair">
          <div>
            <label className="field-label" htmlFor="wh-from">Desde</label>
            <input id="wh-from" className="input" type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          </div>
          <div>
            <label className="field-label" htmlFor="wh-to">Hasta</label>
            <input id="wh-to" className="input" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          </div>
        </div>
      </FilterBar>

      <ListBody refreshing={list.refreshing}>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Llegó</th>
                <th>Aviso</th>
                <th>Cuenta</th>
                <th>HAWB</th>
                <th>Resultado</th>
                <th>Trámite</th>
              </tr>
            </thead>
            {list.loading && <TableSkeleton cols={6} />}
            <tbody>
              {list.items.map((row) => (
                <tr
                  key={row.id}
                  onClick={() => setOpenId(row.id)}
                  style={{ cursor: 'pointer' }}
                  title="Ver el detalle y el JSON que mandó Helga"
                >
                  <td style={{ whiteSpace: 'nowrap' }}>{formatDateTimeSeconds(row.receivedAt)}</td>
                  <td>
                    {WEBHOOK_KIND_LABELS[row.kind]}
                    {row.providerState && <div className="cell-sub">{row.providerState}</div>}
                  </td>
                  <td><AccountCell account={row.account} name={row.accountName} /></td>
                  <td className="mono">{row.hawb}</td>
                  <td style={{ minWidth: 280 }}>
                    <StatusPill status={row.status} />
                    {row.result && <div className="cell-sub" style={{ marginTop: 4, whiteSpace: 'pre-wrap' }}>{row.result}</div>}
                    {row.attempts > 1 && (
                      <div className="cell-sub">Intentos: {row.attempts} de {WEBHOOK_MAX_ATTEMPTS}</div>
                    )}
                  </td>
                  <td>
                    {row.shipmentCode ? (
                      <>
                        <span className="mono">{row.shipmentCode}</span>
                        <div className="cell-sub">{row.clientCode ?? 'Sin dueño'}</div>
                      </>
                    ) : (
                      <span className="muted">-</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <Pagination
          page={list.page}
          pageSize={list.pageSize}
          total={list.total}
          totalPages={list.totalPages}
          onPage={list.goToPage}
          busy={list.refreshing}
          noun="avisos"
        />
      </ListBody>

      <EmptyList loading={list.loading} empty={list.items.length === 0}>
        {filtered ? 'No hay avisos con ese filtro.' : 'Todavía no ha llegado ningún aviso de Helga.'}
      </EmptyList>

      {exporting && (
        <ExportModal
          total={list.total}
          chips={chips.map((c) => c.label).concat(q.trim() ? [`Búsqueda: ${q.trim()}`] : [])}
          onExport={downloadExport}
          onClose={() => setExporting(false)}
        />
      )}

      {openId && <WebhookEventModal id={openId} onClose={() => setOpenId(null)} onTrace={(hawb) => {
        setOpenId(null);
        setQ(hawb);
      }} />}
    </div>
  );
}

/** Qué trae cada Excel, para elegir sin tener que abrirlos. */
const EXPORT_DESCRIPTIONS: Record<WebhookExportReport, string> = {
  [WebhookExportReport.Summary]:
    'Cada día con sus cuentas debajo (avisos, último aviso, fallidos, pendientes y demás resultados), y una hoja con el total por cuenta como la tabla de esta pantalla.',
  [WebhookExportReport.Detail]:
    'Un renglón por aviso, ordenado por fecha, cuenta y hora: tipo, HAWB, estado en Helga, resultado, trámite y su estado.',
};

/** Elegir qué Excel bajar: resumen por fecha o detalle. Usa los filtros de la pantalla. */
function ExportModal({
  total,
  chips,
  onExport,
  onClose,
}: {
  total: number;
  chips: string[];
  onExport: (report: WebhookExportReport) => void;
  onClose: () => void;
}) {
  const tooMany = total > WEBHOOK_EXPORT_MAX_ROWS;
  return (
    <ModalOverlay onClose={onClose}>
      <div className="modal fadeUp" onMouseDown={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h3>Exportar avisos</h3>
          <p>
            {total.toLocaleString('es-CR')} avisos
            {chips.length > 0 ? ` con el filtro: ${chips.join(' · ')}` : ', sin filtros (toda la bitácora)'}
          </p>
        </div>
        <div className="modal-body" style={{ display: 'grid', gap: 12 }}>
          {Object.values(WebhookExportReport).map((report) => {
            const blocked = report === WebhookExportReport.Detail && tooMany;
            return (
              <div
                key={report}
                style={{
                  display: 'flex',
                  gap: 12,
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  padding: 12,
                  border: '1px solid var(--line)',
                  borderRadius: 'var(--r-xs)',
                }}
              >
                <div>
                  <div style={{ fontWeight: 600 }}>{WEBHOOK_EXPORT_LABELS[report]}</div>
                  <div className="cell-sub">{EXPORT_DESCRIPTIONS[report]}</div>
                  {blocked && (
                    <div className="cell-sub" style={{ color: 'var(--danger)' }}>
                      Pasa de {WEBHOOK_EXPORT_MAX_ROWS.toLocaleString('es-CR')} avisos. Acota el rango de fechas.
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={blocked}
                  onClick={() => onExport(report)}
                >
                  Excel
                </button>
              </div>
            );
          })}
        </div>
        <div className="modal-foot">
          <button type="button" className="btn btn-ghost" onClick={onClose}>Cerrar</button>
        </div>
      </div>
    </ModalOverlay>
  );
}

/** Una fila por cuenta: cuántos avisos, cuándo llegó el último y si hay fallos. */
function AccountsSummary({
  accounts,
  selected,
  onSelect,
}: {
  accounts: WebhookAccountSummary[];
  selected: string;
  onSelect: (account: string) => void;
}) {
  return (
    <details style={{ marginBottom: 14 }}>
      <summary style={{ cursor: 'pointer', fontWeight: 600, marginBottom: 8 }}>
        Por cuenta ({accounts.length})
      </summary>
      <div className="table-wrap">
        <table className="table">
          <thead>
            <tr>
              <th>Cuenta</th>
              <th>Avisos</th>
              <th>Último aviso</th>
              <th>Fallidos</th>
              <th>Pendientes</th>
            </tr>
          </thead>
          <tbody>
            {accounts.map((a) => {
              const quiet = hoursSince(a.lastReceivedAt) >= QUIET_HOURS;
              const isSelected = selected.toUpperCase() === a.account.toUpperCase();
              return (
                <tr
                  key={a.account}
                  onClick={() => onSelect(a.account)}
                  style={{ cursor: 'pointer', fontWeight: isSelected ? 600 : undefined }}
                  title={isSelected ? 'Quitar filtro' : 'Ver solo los avisos de esta cuenta'}
                >
                  <td><AccountCell account={a.account} name={a.accountName} /></td>
                  <td>{a.total.toLocaleString('es-CR')}</td>
                  <td>
                    {formatDateTimeSeconds(a.lastReceivedAt)}
                    {quiet && (
                      <div>
                        <span className="spill warn">
                          <span className="dot" />
                          Sin avisos hace {Math.floor(hoursSince(a.lastReceivedAt))} h
                        </span>
                      </div>
                    )}
                  </td>
                  <td>{a.failed > 0 ? <span className="spill danger"><span className="dot" />{a.failed}</span> : 0}</td>
                  <td>{a.pending > 0 ? <span className="spill warn"><span className="dot" />{a.pending}</span> : 0}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </details>
  );
}

/** Detalle de un aviso: datos, resultado y el JSON tal cual llegó. */
function WebhookEventModal({
  id,
  onClose,
  onTrace,
}: {
  id: string;
  onClose: () => void;
  /** Filtra la lista por el HAWB del aviso: toda la historia del paquete. */
  onTrace: (hawb: string) => void;
}) {
  const [event, setEvent] = useState<WebhookEventDetailDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [requested, setRequested] = useState<string | null>(null);
  const [shipment, setShipment] = useState<ShipmentDto | null>(null);
  const [loadingShipment, setLoadingShipment] = useState(false);

  // Se pide una vez por id. Va en el render (y no en un efecto) siguiendo el
  // patron de usePagedList: evita la doble peticion del modo estricto.
  if (requested !== id) {
    setRequested(id);
    setEvent(null);
    setError(null);
    api
      .get<WebhookEventDetailDto>(`/provider-webhooks/events/${id}`)
      .then(setEvent)
      .catch((err) => setError(err instanceof ApiError ? err.message : 'No se pudo cargar el aviso.'));
  }

  const json = event ? JSON.stringify(event.payload, null, 2) : '';

  async function openShipment() {
    if (!event?.shipmentId) return;
    setLoadingShipment(true);
    try {
      setShipment(await api.get<ShipmentDto>(`/shipments/${event.shipmentId}`));
    } catch (err) {
      showToast(err instanceof ApiError ? err.message : 'No se pudo abrir el trámite.', 'err');
    } finally {
      setLoadingShipment(false);
    }
  }

  async function copyJson() {
    try {
      await navigator.clipboard.writeText(json);
      showToast('JSON copiado.', 'ok');
    } catch {
      showToast('No se pudo copiar. Selecciona el texto y cópialo a mano.', 'err');
    }
  }

  return (
    <>
      <ModalOverlay onClose={onClose}>
        <div className="modal modal-lg fadeUp" onMouseDown={(e) => e.stopPropagation()}>
          <div className="modal-head">
            <h3>{event ? `${WEBHOOK_KIND_LABELS[event.kind]} · ${event.hawb}` : 'Aviso de Helga'}</h3>
            {event && <p>Llegó el {formatDateTimeSeconds(event.receivedAt)}</p>}
          </div>

          <div className="modal-body">
            {error && <div className="banner err">{error}</div>}
            {!event && !error && <div className="muted">Cargando…</div>}
            {event && (
              <>
                <table className="table">
                  <tbody>
                    <tr><th style={{ width: 170 }}>Resultado</th><td><StatusPill status={event.status} /></td></tr>
                    <tr><th>Qué pasó</th><td style={{ whiteSpace: 'pre-wrap' }}>{event.result ?? <span className="muted">Todavía no se procesa.</span>}</td></tr>
                    {event.providerState && <tr><th>Estado en Helga</th><td>{event.providerState}</td></tr>}
                    <tr><th>Cuenta</th><td>{event.accountName && <>{event.accountName} · </>}<span className="mono">{event.account}</span>{event.keyAccount !== event.account && <span className="cell-sub"> (llave {event.keyAccount})</span>}</td></tr>
                    <tr><th>HAWB</th><td className="mono">{event.hawb}</td></tr>
                    <tr><th>{event.kind === WebhookKind.Tracking ? 'evento_id' : 'code'}</th><td className="mono">{event.externalId}</td></tr>
                    <tr><th>Procesado</th><td>{event.processedAt ? formatDateTimeSeconds(event.processedAt) : <span className="muted">-</span>}</td></tr>
                    <tr><th>Intentos</th><td>{event.attempts} de {WEBHOOK_MAX_ATTEMPTS}</td></tr>
                    <tr>
                      <th>Trámite</th>
                      <td>
                        {event.shipmentCode ? (
                          <>
                            <span className="mono">{event.shipmentCode}</span>{' '}
                            <span className="cell-sub">{event.clientCode ?? 'Sin dueño'}</span>{' '}
                            <button type="button" className="btn-link" onClick={openShipment} disabled={loadingShipment}>
                              {loadingShipment ? 'Abriendo…' : 'Ver historial'}
                            </button>
                          </>
                        ) : (
                          <span className="muted">Ninguno</span>
                        )}
                      </td>
                    </tr>
                  </tbody>
                </table>

                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginTop: 4 }}>
                  <div className="field-label" style={{ margin: 0 }}>JSON recibido</div>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={copyJson}>Copiar JSON</button>
                </div>
                <pre
                  className="mono"
                  style={{
                    margin: 0,
                    maxHeight: 360,
                    overflow: 'auto',
                    padding: 12,
                    fontSize: 12,
                    lineHeight: 1.5,
                    background: 'var(--paper-2)',
                    border: '1px solid var(--line)',
                    borderRadius: 'var(--r-xs)',
                    whiteSpace: 'pre',
                  }}
                >
                  {json}
                </pre>
              </>
            )}
          </div>

          <div className="modal-foot">
            {event && (
              <button type="button" className="btn btn-ghost" onClick={() => onTrace(event.hawb)}>
                Ver todos los avisos de este HAWB
              </button>
            )}
            <button type="button" className="btn btn-primary" onClick={onClose}>Cerrar</button>
          </div>
        </div>
      </ModalOverlay>

      {shipment && <ShipmentHistoryModal row={shipment} onClose={() => setShipment(null)} />}
    </>
  );
}
