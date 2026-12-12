/**
 * Dashboards de tramites (docs/manuales/flujo.md L90-145).
 *
 * El manual pide tres tableros de staff con columnas distintas; se resuelven con
 * UNA pantalla y un `view`, porque comparten filtros, paginado y acciones:
 *   - 'paqueteria' -> Consecutivo, Cliente, Tracking, Tienda, Transportista, HAWB…
 *   - 'transporte' -> Consecutivo, Almacen, Cliente, Tracking, DUA…
 *   - 'todos'      -> solo las columnas comunes.
 * El cliente ve DOS variantes propias, sin filtro de cliente ni acciones de
 * staff (la API ya acota el listado a lo suyo); la vista las parte por flujo,
 * que es como el cliente las tiene en el menu:
 *   - 'propios'         -> "Mis paquetes": Paqueteria, y ahi se PREALERTA.
 *   - 'propios-tramites' -> "Otros tramites": aereo, maritimo y agenciamiento,
 *     SOLO CONSULTA. El cliente no prealerta transporte ni agenciamiento: esos
 *     tramites los registra el staff (`tramite.manage`), asi que ese tablero no
 *     ofrece boton de alta. La API aplica la misma regla en /shipments/prealert.
 *
 * El "Monto de Factura" que pide el manual sale del modulo de costos y solo
 * existe una vez APROBADOS: hasta entonces la ficha no lo muestra, para no dar
 * por firme una cifra que todavia se esta armando.
 */
import { useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import {
  Currency,
  Flow,
  MANUAL_SHIPMENT_TYPES,
  Permission,
  ProformaStatus,
  SHIPMENT_TYPE_LABELS,
  STATE_LABELS,
  ShipmentType,
  State,
  billingAmounts,
  billingCurrencyFor,
  can,
  clientFullLabel,
  hasOutstandingBalance,
  isCollectible,
  isPayable,
  formatMoney,
  knownTracking,
  statesOf,
  usesPackageFields,
} from '@courier/shared';
import type { BillingAmounts, ProformaPaymentItem, Role, ShipmentDto } from '@courier/shared';
import { FilterBar } from '../components/FilterBar';
import type { FilterChip } from '../components/FilterBar';
import { IconButton, IconLink } from '../components/IconButton';
import { CardsSkeleton, EmptyList, ListBody } from '../components/ListLoading';
import { Pagination } from '../components/Pagination';
import { PayFlag, awaitingValidation } from '../components/PayFlag';
import { WeightValue } from '../components/WeightValue';
import { API_BASE, api } from '../lib/api';
import { usePagedList } from '../lib/usePagedList';
import { formatDate, formatDayInput, startOfLocalDayUtc, startOfNextLocalDayUtc } from '../lib/datetime';
import { STATE_TONE } from '../lib/tone';
import { ClientShipmentModal } from './ClientShipmentModal';
import { ShipmentFormModal, allowedTypesFor } from './ShipmentFormModal';
import { ShipmentHistoryModal } from './ShipmentHistoryModal';
import { StateAdvanceModal, reachableStates } from './StateAdvanceModal';
import { ProformaPaymentModal } from './ProformaPaymentModal';
import { PaymentResultModal } from './PaymentResultModal';
import type { PaymentResult } from './PaymentResultModal';
import { ShipmentPaymentsModal } from './ShipmentPaymentsModal';
import { ProformaLink } from '../components/ProformaLink';

/** Que tablero se esta mirando. */
export type ShipmentView = 'paqueteria' | 'transporte' | 'todos' | 'propios' | 'propios-tramites';

/**
 * Tipos de tramite que trae cada vista (vacio = todos). Los tableros de staff y
 * los del cliente se acotan igual: lo que cambia entre ellos es quien los mira,
 * no que tramites son.
 */
const TYPES_BY_VIEW: Record<ShipmentView, ShipmentType[]> = {
  paqueteria: [ShipmentType.Paqueteria],
  transporte: [...MANUAL_SHIPMENT_TYPES],
  todos: [],
  propios: [ShipmentType.Paqueteria],
  'propios-tramites': [...MANUAL_SHIPMENT_TYPES],
};

/**
 * Par etiqueta/valor de una ficha. Centraliza el guion de "sin dato" para que
 * un campo vacio no se confunda con uno que no aplica a ese tipo de tramite.
 * `mono` es para identificadores (tracking, DUA, HAWB): en monoespaciada los
 * digitos alinean y es mas facil cotejarlos contra una guia impresa.
 */
function Field({ label, value, mono, due }: { label: string; value: ReactNode; mono?: boolean; due?: boolean }) {
  const classes = [mono ? 'mono' : '', value ? '' : 'empty-val', due ? 'is-due' : ''].filter(Boolean).join(' ');
  return (
    <div className="card-item-field">
      <dt>{label}</dt>
      <dd className={classes || undefined}>{value ?? '—'}</dd>
    </div>
  );
}

interface CardField {
  label: string;
  /** Texto, o un nodo cuando el valor es un enlace (p. ej. el numero de proforma). */
  value: ReactNode;
  mono?: boolean;
  /** Saldo pendiente de cobro: se pinta en rojo para que se vea que falta pagar. */
  due?: boolean;
}

/** Bloque tematico dentro de una ficha. */
interface CardSection {
  title: string;
  fields: CardField[];
  /** Resalta el bloque como importe a cobrar. */
  money?: boolean;
}

/** Etiqueta de la guia segun el tipo: tracking en Paqueteria, AWB/BL en el resto. */
function trackingField(row: ShipmentDto): CardField {
  return {
    label: usesPackageFields(row.shipmentType) ? 'Tracking' : 'Tracking (AWB/BL)',
    // Sin la siembra (consecutivo o HAWB provisional): eso no es la guia de la tienda.
    value: knownTracking(row),
    mono: true,
  };
}

/**
 * HAWB, el identificador que le pone la bodega de Miami al paquete. Va SIEMPRE
 * junto al tracking y nunca en su lugar: son dos numeros distintos que conviven
 * (el de la tienda y el del courier), y el cliente que llama preguntando por su
 * paquete necesita poder leer el que le pidan.
 *
 * Se muestra tambien vacio ("—") mientras el paquete no ha llegado a Miami: ahi
 * el hueco ES el dato, dice que todavia no hay HAWB asignado.
 *
 * "(LES)" es como lo nombra la operacion, y es el nombre por el que el cliente
 * lo va a oir; "HAWB" solo, sin esa pista, no lo reconoce nadie por telefono.
 */
function hawbField(row: ShipmentDto): CardField {
  return { label: 'HAWB (LES)', value: row.hawb, mono: true };
}

/**
 * Identificadores de la ficha. En Paqueteria son DOS y van juntos; en Transporte
 * y Agenciamiento el HAWB no existe como campo, asi que la seccion se queda con
 * su unica guia en vez de inventar una fila vacia que no aplica.
 */
/**
 * De qué cuenta del operador de Miami entró el paquete: la principal de HS
 * Global o la dedicada de un cliente consolidado. Responde de un vistazo por qué
 * casillero llegó y con qué cuenta se está consultando su estado.
 */
function originField(row: ShipmentDto): CardField[] {
  if (!row.providerAccountDisplayCode) return [];
  return [{ label: 'Cuenta en Miami', value: row.providerAccountDisplayCode, mono: true }];
}

/**
 * Titulo del bloque de guias. Fuera de Paqueteria (aereo, maritimo y
 * agenciamiento) el documento es el conocimiento de embarque, y asi lo nombra la
 * operacion; se resuelve por fila porque en "Todos" conviven ambos mundos.
 */
function guideTitle(row: ShipmentDto): string {
  return row.shipmentType === ShipmentType.Paqueteria ? 'Guías' : 'Conocimiento de embarque';
}

/**
 * CNEE (consignatario) del paquete. Va con las guias porque tambien es un dato
 * por el que se pregunta, y asi lo ven por igual el staff y el titular.
 */
function cneeField(row: ShipmentDto): CardField {
  return { label: 'CNEE', value: row.cnee };
}

/**
 * Peso de la ficha: el que se factura, no el de bascula (es el que cuadra con el
 * flete), con su equivalente en libras de referencia al lado.
 */
function weightField(row: ShipmentDto): CardField {
  return { label: 'Peso', value: row.billableWeightKg != null ? <WeightValue kg={row.billableWeightKg} /> : null };
}

function guideFields(row: ShipmentDto): CardField[] {
  return usesPackageFields(row.shipmentType)
    ? [trackingField(row), hawbField(row), cneeField(row), ...originField(row)]
    : [trackingField(row)];
}

/**
 * Bloque de facturacion, o `null` si el tramite todavia no tiene costos
 * aprobados. El manual pide el monto "($ y ₡)": van como dos campos, no como
 * una cadena, para que cada moneda se lea sola.
 *
 * Esas DOS monedas son para la operación. Al cliente se le factura en la moneda
 * de cobro de su proforma, sin convertir (`billingCurrencyFor`), así que ahí el
 * bloque habla en una sola moneda: enseñarle las dos le da dos cifras para la
 * misma deuda y la pregunta de con cuál se le va a cobrar.
 */
function moneySection(row: ShipmentDto, amounts: BillingAmounts, isOwn: boolean): CardSection | null {
  if (row.invoiceTotalUsd == null || row.invoiceTotalCrc == null) return null;
  const { currency } = amounts;
  return {
    title: 'Facturación',
    money: true,
    fields: [
      // El numero de la proforma en la que se facturo (objetivo 11 del SOW).
      ...(row.proforma?.number
        ? [{ label: 'Proforma', value: <ProformaLink id={row.proforma.id} number={row.proforma.number} />, mono: true }]
        : []),
      ...(currency === Currency.CRC
        ? [
            { label: 'Dólares', value: formatMoney(row.invoiceTotalUsd, Currency.USD) },
            { label: 'Colones', value: formatMoney(row.invoiceTotalCrc, Currency.CRC) },
          ]
        : [{ label: 'Factura', value: formatMoney(amounts.invoiceTotal ?? 0, currency) }]),
      /**
       * El cobro va junto a la factura, no en un bloque aparte: quien mira este
       * bloque pregunta "cuánto es y ya lo pagó". La bandera de la cabecera da la
       * respuesta de un vistazo; estas dos líneas, la cifra exacta.
       */
      { label: 'Abonado', value: formatMoney(amounts.paid, currency) },
      { label: 'Saldo', value: formatMoney(amounts.due, currency), due: isOwn && amounts.due > 0 },
    ],
  };
}

/**
 * Secciones de una ficha, a la medida de lo que necesita cada tablero.
 *
 * No hay un juego unico de campos: Paqueteria se revisa por paquete, detalle y
 * logistica (¿cuanto pesa?, ¿que trae?, ¿de que tienda viene y quien lo trae?), mientras
 * que Transporte y Agenciamiento se revisan por documentacion aduanal (DUA,
 * almacen). Los tableros mixtos se quedan con lo comun para no inventar
 * columnas que la mitad de las filas no tiene.
 */
function sectionsFor(row: ShipmentDto, view: ShipmentView, amounts: BillingAmounts): CardSection[] {
  const money = moneySection(row, amounts, view === 'propios' || view === 'propios-tramites');
  const entrega: CardField = {
    label: 'Ruta',
    value: row.routeNumber != null ? `Ruta ${row.routeNumber}` : null,
  };

  if (view === 'paqueteria') {
    return [
      {
        title: 'Paquete',
        fields: [
          ...guideFields(row),
          // El peso que se factura, no el de bascula: es el que cuadra con el flete.
          weightField(row),
        ],
      },
      { title: 'Detalle', fields: [{ label: 'Notas', value: row.notes }, { label: 'Contenido', value: row.content }] },
      {
        title: 'Logística',
        fields: [{ label: 'Tienda', value: row.store }, { label: 'Transportista', value: row.carrier }, entrega],
      },
      ...(money ? [money] : []),
    ];
  }

  if (view === 'transporte') {
    return [
      { title: guideTitle(row), fields: guideFields(row) },
      { title: 'Aduana', fields: [{ label: 'DUA', value: row.dua, mono: true }, { label: 'Almacén', value: row.warehouse }] },
      { title: 'Entrega', fields: [entrega] },
      ...(money ? [money] : []),
    ];
  }

  // "Mis paquetes": el titular quiere saber cuánto pesa y qué trae cada paquete
  // (el peso es el que se le factura). La trastienda (tienda, transportista,
  // notas internas) sigue fuera.
  if (view === 'propios') {
    return [
      { title: guideTitle(row), fields: guideFields(row) },
      {
        title: 'Paquete',
        fields: [
          weightField(row),
          { label: 'Contenido', value: row.content },
        ],
      },
      { title: 'Entrega', fields: [entrega] },
      ...(money ? [money] : []),
    ];
  }

  // 'todos' y "Otros trámites": conviven o son trámites, así que solo lo común.
  // Al titular no le toca la trastienda (DUA y almacén, que es documentación que
  // llevamos nosotros) sino sus guías, su ruta y su cobro.
  // Los identificadores SI son comunes: `guideFields` ya resuelve por fila cuál
  // lleva HAWB y cuál no, sin que el tablero tenga que elegir un juego único.
  return [
    { title: guideTitle(row), fields: guideFields(row) },
    { title: 'Entrega', fields: [entrega] },
    ...(money ? [money] : []),
  ];
}

interface Props {
  role: Role;
  /** Vista inicial; en el tablero de paquetes el usuario puede alternar a "Todos". */
  initialView: ShipmentView;
  /**
   * Filtros precargados cuando se llega desde otra pantalla (`NavIntent`): el
   * Resumen abre este tablero YA acotado a la cola o al trámite que se pulsó.
   * Solo son el punto de partida; el usuario los cambia como cualquier otro.
   */
  initialState?: State;
  initialQuery?: string;
}

/** Opciones del filtro por proforma del cliente. */
type ProformaFilter = ProformaStatus.Aprobada | ProformaStatus.Pagada;
const PROFORMA_FILTER_LABELS: Record<ProformaFilter, string> = {
  [ProformaStatus.Aprobada]: 'Pendiente de pago',
  [ProformaStatus.Pagada]: 'Pagada',
};

export function ShipmentsScreen({
  role,
  initialView,
  initialState,
  initialQuery,
}: Props) {
  const [view, setView] = useState<ShipmentView>(initialView);
  const [q, setQ] = useState(initialQuery ?? '');
  const [state, setState] = useState<string>(initialState ?? '');
  /**
   * Estado de la proforma en la que estan (portal del cliente): aprobada es lo
   * que tiene por pagar, pagada lo ya cubierto. Vacio no filtra.
   */
  const [proformaStatus, setProformaStatus] = useState<ProformaFilter | ''>('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [notice, setNotice] = useState<string | null>(null);
  const [modal, setModal] = useState<{ mode: 'create' } | { mode: 'edit'; row: ShipmentDto } | null>(null);
  const [advancing, setAdvancing] = useState<ShipmentDto | null>(null);
  /** Pago de proformas abierto (portal del cliente). */
  const [paying, setPaying] = useState(false);
  /**
   * Desenlace del ultimo pago, pendiente de que el cliente lo cierre. Se anuncia
   * en su propia pantalla y no en el aviso de arriba: entregar dinero es el unico
   * acto del portal que merece una respuesta que haya que cerrar a proposito.
   */
  const [paid, setPaid] = useState<PaymentResult | null>(null);
  /** Trámite cuyos abonos está consultando el staff. */
  const [collecting, setCollecting] = useState<ShipmentDto | null>(null);
  /**
   * Cuantas proformas tiene el titular por pagar. Con el modulo de proformas el
   * cliente paga proformas completas, no paquetes sueltos (decision D2): el boton
   * de la cabecera las abre todas para que elija. Null mientras no se sabe.
   */
  const [openProformas, setOpenProformas] = useState<number | null>(null);
  /** Trámite cuyo historial de estados se está mirando (clic sobre la ficha). */
  const [tracing, setTracing] = useState<ShipmentDto | null>(null);
  /** Alta del cliente: vive aqui dentro, no en una pantalla aparte. */
  const [registering, setRegistering] = useState(false);

  /** Tablero del titular (cualquiera de los dos): sin acciones de staff. */
  const isOwn = view === 'propios' || view === 'propios-tramites';
  /** El de Paqueteria, el unico donde el alta se llama prealerta. */
  const isOwnPackages = view === 'propios';
  const canWrite = can(role, Permission.PackageWrite) || can(role, Permission.TramiteManage);
  const canPay = can(role, Permission.PackagePay);
  /** Quitar documentos adjuntos, desde el historial del tramite (solo admin). */
  const canRemoveDocuments = can(role, Permission.ShipmentDocumentsDelete);
  /**
   * El staff abre los pagos del trámite para CONSULTARLOS (abonos, comprobante,
   * quién los registró y quién los aprobó). Registrar y validar un depósito se
   * hace en el detalle de la proforma: el cobro es por proforma completa.
   */
  const canCollect =
    can(role, Permission.PaymentsRecord) || can(role, Permission.PaymentsValidate);

  /**
   * Tipos que se pueden dar de alta DESDE ESTE TABLERO: el alta hereda el filtro
   * de la vista, porque un trámite creado fuera de el desaparece del listado al
   * guardar. Si la interseccion con los permisos del rol queda vacia, no hay nada
   * que crear aqui y el boton no se ofrece.
   */
  const creatableTypes = useMemo(() => allowedTypesFor(role, TYPES_BY_VIEW[view]), [role, view]);

  useEffect(() => setView(initialView), [initialView]);

  /**
   * Estados ofrecidos en el filtro. Cuando la vista se limita a un unico flow,
   * solo tienen sentido los estados de esa maquina; si no, se ofrecen todos.
   */
  const stateOptions = useMemo(() => {
    if (view === 'paqueteria') return statesOf(Flow.Paqueteria);
    if (view === 'transporte') {
      return [...new Set([...statesOf(Flow.Transporte), ...statesOf(Flow.Agenciamiento)])];
    }
    /**
     * Las vistas del cliente ofrecen los estados de SU flujo, menos el de COBRO,
     * por lo mismo que no se pinta su píldora en la ficha: ofrecerla en el filtro
     * seria enseñarle por la puerta de atras la etiqueta que se le oculta.
     *
     * Cuál es el de cobro depende del flujo, así que se pregunta con `isPayable`.
     * En Trámites son dos distintos (Transporte cobra en facturación y
     * Agenciamiento en la proforma) y se cae el de cada uno.
     */
    if (view === 'propios') {
      return statesOf(Flow.Paqueteria).filter((s) => !isPayable(Flow.Paqueteria, s));
    }
    if (view === 'propios-tramites') {
      return [
        ...new Set([
          ...statesOf(Flow.Transporte).filter((s) => !isPayable(Flow.Transporte, s)),
          ...statesOf(Flow.Agenciamiento).filter((s) => !isPayable(Flow.Agenciamiento, s)),
        ]),
      ];
    }
    return Object.values(State);
  }, [view]);

  // Si al cambiar de vista el estado filtrado ya no aplica, se limpia.
  useEffect(() => {
    if (state && !stateOptions.includes(state as State)) setState('');
  }, [state, stateOptions]);

  /**
   * El listado. TODOS los filtros viajan a la API: ninguno se aplica sobre lo ya
   * cargado, porque con el listado paginado eso solo recortaria la pagina visible
   * y el contador de la cabecera diria una cifra que no es.
   */
  const list = usePagedList<ShipmentDto>(
    '/shipments',
    {
      q: q.trim() || undefined,
      state: state || undefined,
      shipmentType: TYPES_BY_VIEW[view].join(',') || undefined,
      proformaStatus: proformaStatus || undefined,
      // El usuario elige dias en su hora local; el rango viaja como instantes UTC.
      from: from ? startOfLocalDayUtc(from) : undefined,
      to: to ? startOfNextLocalDayUtc(to) : undefined,
    },
    { errorMessage: 'No se pudo cargar el listado.' },
  );
  const { error, setError, reload: load } = list;

  /**
   * Lo que se está aplicando ademas del buscador, en el mismo orden en que sale
   * en el panel. Con el panel cerrado esto es lo UNICO que dice por que el
   * listado esta recortado, asi que cada ficha nombra su campo y su valor.
   */
  const chips: FilterChip[] = [
    ...(state ? [{ label: `Estado: ${STATE_LABELS[state as State]}`, onClear: () => setState('') }] : []),
    ...(proformaStatus
      ? [{ label: `Proforma: ${PROFORMA_FILTER_LABELS[proformaStatus]}`, onClear: () => setProformaStatus('') }]
      : []),
    ...(from ? [{ label: `Desde: ${formatDayInput(from)}`, onClear: () => setFrom('') }] : []),
    ...(to ? [{ label: `Hasta: ${formatDayInput(to)}`, onClear: () => setTo('') }] : []),
  ];

  /** Deja el listado sin recortar. El buscador no entra: se ve y se limpia solo. */
  function clearFilters() {
    setState('');
    setProformaStatus('');
    setFrom('');
    setTo('');
  }

  /** Como se llama lo que se lista; lo usan el contador y el pie de paginacion. */
  /**
   * Proformas por pagar del titular: una consulta para toda la pantalla, en las
   * dos vistas del cliente (paquetes y otros tramites pagan igual, por proforma).
   */
  useEffect(() => {
    if (!isOwn || !canPay) {
      setOpenProformas(null);
      return;
    }
    let alive = true;
    api
      .get<{ items: ProformaPaymentItem[] }>('/payments/proformas/open')
      .then((r) => alive && setOpenProformas(r.items.filter((i) => i.due > 0 && !i.inValidation).length))
      .catch(() => alive && setOpenProformas(null));
    return () => {
      alive = false;
    };
  }, [isOwn, canPay, list.data]);

  const noun = isOwnPackages ? 'paquetes' : 'trámites';

  const title = isOwnPackages
    ? 'Mis paquetes'
    : view === 'propios-tramites'
      ? 'Otros trámites'
      : view === 'paqueteria'
        ? 'Paquetería'
        : view === 'transporte'
          ? 'Transporte y agenciamiento'
          : 'Todos los trámites';

  return (
    <div className="fadeIn">
      <div className="head-row">
        <div>
          <div className="title">{title}</div>
          {list.data && (
            <div className="count">
              {/* El TOTAL del filtro, no las filas de la pagina: con la lista
                  paginada, "50 trámites" bajo un filtro que devuelve mil seria
                  una cifra falsa, y es la cifra por la que se pregunta. */}
              {list.total.toLocaleString('es-CR')} {noun}
              {/* La ficha pulsable no se anuncia sola: sin esta linea el historial
                  solo lo encuentra quien pruebe a hacer clic por curiosidad. */}
              {isOwn && list.total > 0 && ' · toca uno para ver su historial'}
            </div>
          )}
        </div>
        {isOwn ? (
          /* El unico alta del titular es la PREALERTA de Paqueteria: avisar de una
             compra que viene en camino a Miami. "Otros tramites" (transporte y
             agenciamiento) es solo consulta: esos tramites nacen de una gestion
             que negocia el staff y los registra quien tiene `tramite.manage`, asi
             que ahi no se ofrece boton. La API aplica la misma regla. */
          <div className="actions">
            {/*
              El cobro es de PROFORMAS, no de un paquete: el boton vive en la
              cabecera y abre todas las pendientes para que el cliente elija.
              Aparece solo cuando hay algo que cobrar.
            */}
            {canPay && (openProformas ?? 0) > 0 && (
              <button className="btn btn-primary" onClick={() => setPaying(true)}>
                Pagar proformas ({openProformas})
              </button>
            )}
            {isOwnPackages && (
              <button className="btn btn-primary" onClick={() => setRegistering(true)}>
                + Prealertar
              </button>
            )}
          </div>
        ) : (
          canWrite && creatableTypes.length > 0 && (
            <button className="btn btn-primary" onClick={() => setModal({ mode: 'create' })}>
              {/* Mismo nombre y mismo formulario que el boton de la sala de
                  control: el alta de un paquete con dueño es una prealerta. */}
              {view === 'paqueteria' ? '+ Prealertar' : '+ Nuevo trámite'}
            </button>
          )
        )}
      </div>

      {error && <div className="banner err" style={{ marginBottom: 14 }}>{error}</div>}
      {notice && <div className="banner ok" style={{ marginBottom: 14 }}>{notice}</div>}

      <FilterBar
        search={{
          value: q,
          onChange: setQ,
          placeholder: isOwn
            ? 'Buscar por consecutivo, tracking, LES o descripción…'
            : 'Buscar por consecutivo, tracking, LES, casillero, cuenta en Miami o cliente…',
        }}
        chips={chips}
        onClearAll={clearFilters}
      >
        <div>
          <label className="field-label" htmlFor="f-state">Estado</label>
          <select id="f-state" className="input" value={state} onChange={(e) => setState(e.target.value)}>
            <option value="">Todos los estados</option>
            {stateOptions.map((s) => (
              <option key={s} value={s}>{STATE_LABELS[s]}</option>
            ))}
          </select>
        </div>

        {/* La cola de tesorería (pagos por validar) ya no vive aquí: el cobro
            es por proforma completa y se valida en la bandeja de Proformas. */}

        {/* Por proforma: lo que el cliente tiene por pagar (aprobada) y lo que
            ya pagó. Solo en sus tableros: el staff sigue con la cola de
            tesorería de arriba. El borrador no se ofrece: el cliente no lo ve. */}
        {isOwn && (
          <div>
            <label className="field-label" htmlFor="f-proforma">Proforma</label>
            <select
              id="f-proforma" className="input" value={proformaStatus}
              onChange={(e) => setProformaStatus(e.target.value as ProformaFilter | '')}
            >
              <option value="">Todas</option>
              <option value={ProformaStatus.Aprobada}>{PROFORMA_FILTER_LABELS[ProformaStatus.Aprobada]}</option>
              <option value={ProformaStatus.Pagada}>{PROFORMA_FILTER_LABELS[ProformaStatus.Pagada]}</option>
            </select>
          </div>
        )}

        {/* El rango va en una fila: son los dos extremos de UN filtro, y
            separados en dos bloques sueltos se leen como dos fechas sin relación. */}
        <div className="field-pair">
          <div>
            <label className="field-label" htmlFor="f-from">Desde</label>
            <input
              id="f-from" className="input" type="date" value={from}
              onChange={(e) => setFrom(e.target.value)}
            />
          </div>
          <div>
            <label className="field-label" htmlFor="f-to">Hasta</label>
            <input
              id="f-to" className="input" type="date" value={to}
              onChange={(e) => setTo(e.target.value)}
            />
          </div>
        </div>

        {/* Alternador del tablero de paquetes. Tambien cuando se llega con
            'todos' precargado desde el Resumen: es el mismo tablero abierto en
            su vista amplia, y sin el selector no habria forma de volver.
            No es un filtro que se "quite" (siempre tiene valor), asi que no
            pinta ficha: el titulo de la pantalla ya dice cual esta puesta. */}
        {(initialView === 'paqueteria' || initialView === 'todos') && (
          <div>
            <label className="field-label" htmlFor="f-view">Vista</label>
            <select
              id="f-view" className="input" value={view}
              onChange={(e) => setView(e.target.value as ShipmentView)}
            >
              <option value="paqueteria">Solo paquetería</option>
              <option value="todos">Todos los trámites</option>
            </select>
          </div>
        )}
      </FilterBar>

      {list.loading && <CardsSkeleton />}

      <ListBody refreshing={list.refreshing}>
        <div className="cards">
        {list.items.map((row) => {
          /**
           * Moneda en la que esta ficha habla de dinero. Se resuelve UNA vez por
           * fila y la usan la bandera y el bloque de facturación: son la misma
           * deuda contada dos veces, y verla en dos monedas distintas dentro de
           * la misma tarjeta es peor que no verla.
           */
          const amounts = billingAmounts(
            row,
            billingCurrencyFor(row.chargeCurrency, role),
            row.settled,
          );
          return (
          <article
            className={`card-item tone-${STATE_TONE[row.state]}${isOwn ? ' is-clickable' : ''}`}
            key={row.id}
            /*
              La ficha del titular ABRE su trazabilidad. Además del botón «Ver
              historial» del aside, el gesto va sobre la tarjeta entera porque
              pulsar la tarjeta es lo que el cliente intenta igual, y en su
              tablero no hay otra acción que le compita por el clic.

              No se usa <button> como contenedor: dentro ya viven el enlace al
              documento y el botón de pago, y un control no puede anidar otros.
              De ahí el rol y el teclado puestos a mano.

              Los tableros de staff NO son pulsables: ahí la tarjeta está llena de
              acciones (editar, avanzar, corregir) y un clic al aire abriendo una
              ventana estorbaría más de lo que ayuda. Ahí el historial se abre
              solo con el botón.
            */
            {...(isOwn
              ? {
                  role: 'button',
                  tabIndex: 0,
                  'aria-label': `Ver historial de ${row.code}`,
                  onClick: () => setTracing(row),
                  onKeyDown: (e: React.KeyboardEvent<HTMLElement>) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setTracing(row);
                    }
                  },
                }
              : {})}
          >
            <div className="card-item-head">
              <div className="card-item-ident">
                <span className="card-item-code">{row.code}</span>
                <div className="card-item-title">{row.description}</div>
                {/* La fecha de ingreso vive aquí, con la identidad: es cuándo
                    entró el trámite, no un dato operativo de ningún bloque. */}
                <div className="card-item-sub">
                  <span className="sub-type">{SHIPMENT_TYPE_LABELS[row.shipmentType]}</span>
                  {!isOwn && (
                    <span className="sub-client">
                      {clientFullLabel(row.client)}
                    </span>
                  )}
                  <span className="sub-date">Ingresó {formatDate(row.createdAt)}</span>
                </div>
              </div>
              {/* Las acciones de la ficha tienen la suya propia: un clic aqui no
                  debe abrir ademas el historial de la tarjeta que las contiene. */}
              <div className="card-item-aside" onClick={(e) => e.stopPropagation()}>
                {/* Antes de la píldora de estado: el operador que barre la lista
                    busca primero si el trámite se puede mover, y eso depende del
                    cobro. Sin factura aprobada no pinta nada. */}
                <PayFlag
                  chargeCurrency={row.chargeCurrency}
                  invoiceTotalUsd={row.invoiceTotalUsd}
                  invoiceTotalCrc={row.invoiceTotalCrc}
                  settledUsd={row.settledUsd}
                  settledCrc={row.settledCrc}
                  settled={row.settled}
                  pendingUsd={row.pendingUsd}
                  pendingCrc={row.pendingCrc}
                  amounts={amounts}
                  debt={isOwn}
                />
                {/*
                  Al cliente NO se le muestra "En bodega preparando". Es la
                  etiqueta operativa de que la factura ya está aprobada y el
                  paquete espera en bodega; junto al botón "Pagar" le dice dos
                  veces lo mismo, y sigue diciéndolo después de pagar —el pago no
                  mueve el trámite—, que es justo cuando le hace dudar de si su
                  pago entró. Lo que le importa de ese momento ya se lo cuenta la
                  bandera de cobro: saldo, en validación o pagado.
                */}
                {!(isOwn && isCollectible(row.flow, row)) && (
                  <span className="spill"><span className="dot" />{STATE_LABELS[row.state]}</span>
                )}
                {/* Historial del trámite, en TODAS las fichas de Paquetería y
                    Trámites. En los tableros de staff es la única vía (la
                    tarjeta no es pulsable); en el del cliente duplica el gesto
                    de la tarjeta, pero un botón visible se descubre y un clic
                    "al aire" no. El aside corta la propagación, así que aquí
                    no se abre dos veces. */}
                <IconButton label="Ver historial" icon="clock" onClick={() => setTracing(row)} />
                {/* Documentos del trámite (la orden de compra y la factura que
                    adjuntó el cliente al prealertar). Con uno solo es un <a>: la
                    descarga la resuelve el navegador contra la API, que es quien
                    comprueba el permiso, y la clave del almacén no viaja en la
                    URL. Con varios abre el historial, que los lista uno a uno. */}
                {row.documentFileKeys.length === 1 && (
                  <IconLink
                    label="Ver documento"
                    icon="download"
                    href={`${API_BASE}/api/shipments/${row.id}/documents/0`}
                  />
                )}
                {row.documentFileKeys.length > 1 && (
                  <IconButton
                    label={`Ver documentos (${row.documentFileKeys.length})`}
                    icon="download"
                    onClick={() => setTracing(row)}
                  />
                )}
                {canWrite && !isOwn && (
                  <IconButton label="Editar trámite" icon="edit" onClick={() => setModal({ mode: 'edit', row })} />
                )}
                {/* Avance manual, en los TRES flujos. La frontera no es el tipo
                    de trámite sino quién reporta el hecho: `reachableStates` ya
                    descarta los estados que mueve el proveedor, así que en
                    Paquetería el botón aparece de facturación en adelante y calla
                    mientras el paquete está en manos de Helga. Antes se vetaba
                    Paquetería entera y esos estados solo se movían de rebote
                    desde recepción, costos o rutas: no había forma de avanzar
                    un paquete desde el tablero. */}
                {canWrite && !isOwn && reachableStates(row, role).length > 0 && (
                  <IconButton label="Avanzar de estado" icon="arrowR" onClick={() => setAdvancing(row)} />
                )}
                {/*
                  Aqui NO hay "Corregir estado" ni "Reasignar dueño". Los dos son
                  cambios contra flujo y viven solo en la sala de control, que es
                  la pantalla donde enmendar es lo que se va a hacer. Pegados al
                  boton de avanzar eran un atajo para saltarse la maquina justo
                  cuando esta bloquea (falta la factura, falta el pago), y le
                  aparecian a roles que en este tablero solo consultan.

                  Para enmendar: Sala de control -> pila "Todos los tramites",
                  que busca por consecutivo, guia, casillero o cliente.
                */}
                {/*
                  Pagos del trámite (staff), solo consulta. Aparece con la
                  FACTURA APROBADA: antes no hay cobro que mirar. El depósito se
                  registra y se valida en el detalle de la proforma.
                */}
                {canCollect && !isOwn && row.invoiceTotalCrc != null && (
                  <IconButton
                    label="Ver los pagos del trámite"
                    icon="receipt"
                    onClick={() => setCollecting(row)}
                  />
                )}
                {/*
                  El cobro solo tiene sentido con la factura ya aprobada, que es
                  justo lo que significa "En bodega preparando".

                  Pero el estado NO alcanza como condición: el pago no mueve el
                  trámite, así que uno ya cobrado se queda en "En bodega preparando"
                  hasta que la operación lo despacha. Con solo el estado, el
                  cliente seguía viendo "Pagar" después de pagar.

                  Con el saldo cubierto no se ofrece nada; con el comprobante en
                  revisión se ofrece "Ver pago", que abre el mismo modal para
                  consultar sin empujar a pagar de nuevo.

                  Y se pregunta por el estado de cobro O POSTERIOR, no por el
                  exacto: un cliente exento de la retención por pago tiene
                  paquetes en ruta (o ya entregados) con saldo, y el botón no
                  puede desaparecer justo cuando el paquete sale.
                */}
                {canPay && hasOutstandingBalance(row.flow, row) && (
                  /*
                    Cuenta CONSOLIDADA: no se paga paquete por paquete. El botón de
                    pagar no se ofrece —la API lo rechazaría igual— y en su lugar
                    queda el de consulta, para que el cliente pueda mirar los
                    abonos del paquete sin que la ficha parezca rota. El cobro se
                    lanza desde la cabecera, sobre la cuenta entera.
                  */
                  awaitingValidation(row) ? (
                    <IconButton
                      label="Pago en validación"
                      icon="receipt"
                      hint="Recibimos tu pago y lo estamos validando."
                      onClick={() => setPaying(true)}
                    />
                  ) : (
                    <IconButton
                      label="Pagar"
                      icon="card"
                      tone="primary"
                      hint={row.proforma?.number ? `Se paga con la proforma ${row.proforma.number}` : undefined}
                      onClick={() => setPaying(true)}
                    />
                  )
                )}
              </div>
            </div>

            <div className="card-item-body">
              {sectionsFor(row, view, amounts).map((section) => (
                <section className={`card-sec${section.money ? ' is-money' : ''}`} key={section.title}>
                  <div className="card-sec-title">{section.title}</div>
                  <dl className="card-sec-fields">
                    {section.fields.map((f) => (
                      <Field key={f.label} label={f.label} value={f.value} mono={f.mono} due={f.due} />
                    ))}
                  </dl>
                </section>
              ))}
            </div>
          </article>
          );
        })}
        </div>

        <Pagination
          page={list.page}
          pageSize={list.pageSize}
          total={list.total}
          totalPages={list.totalPages}
          onPage={list.goToPage}
          busy={list.refreshing}
          noun={noun}
        />
      </ListBody>

      <EmptyList loading={list.loading} empty={list.items.length === 0}>
        No hay trámites que coincidan.
      </EmptyList>

      {advancing && (
        <StateAdvanceModal
          row={advancing}
          role={role}
          onClose={() => setAdvancing(null)}
          onSaved={(message) => {
            setAdvancing(null);
            setNotice(message);
            setError(null);
            void load();
          }}
        />
      )}

      {paying && (
        <ProformaPaymentModal
          onClose={() => {
            setPaying(false);
            void load();
          }}
          onPaid={(result) => {
            setPaying(false);
            setPaid(result);
            setError(null);
            void load();
          }}
          onProcessing={(result) => setPaid(result)}
        />
      )}

      {/*
        La confirmacion sustituye al modal del pago, no se apila encima: para
        cuando aparece, el cobro ya termino y lo que habia detras (el formulario,
        el medio de pago) ya no se puede tocar.
      */}
      {paid && <PaymentResultModal result={paid} onClose={() => setPaid(null)} />}

      {collecting && (
        <ShipmentPaymentsModal
          shipment={collecting}
          role={role}
          /*
            Recargar tambien al cerrar: dentro se puede haber aprobado o
            rechazado un abono sin llegar a `onSaved`, y la bandera de cobro de
            la ficha de atras quedaria mostrando cifras viejas.
          */
          onClose={() => {
            setCollecting(null);
            void load();
          }}
          onSaved={(message) => {
            setCollecting(null);
            setNotice(message);
            setError(null);
            void load();
          }}
        />
      )}

      {tracing && (
        <ShipmentHistoryModal
          row={tracing}
          onClose={() => setTracing(null)}
          canRemoveDocuments={canRemoveDocuments && !isOwn}
          onChanged={() => void load()}
        />
      )}

      {registering && (
        /* Solo se abre desde "Mis paquetes": el modal es la prealerta de
           Paqueteria y no admite otro tipo. */
        <ClientShipmentModal
          /*
            Recargar tambien al cerrar: el modal se queda abierto tras registrar
            (permite encadenar varios y reintentar el documento), asi que el
            cierre puede llegar con tramites ya creados detras.
          */
          onClose={() => {
            setRegistering(false);
            void load();
          }}
          onCreated={() => {
            setError(null);
            void load();
          }}
        />
      )}

      {modal && (
        <ShipmentFormModal
          mode={modal.mode}
          role={role}
          boardTypes={TYPES_BY_VIEW[view]}
          row={modal.mode === 'edit' ? modal.row : undefined}
          onClose={() => setModal(null)}
          onSaved={(message) => {
            setModal(null);
            setNotice(message ?? null);
            setError(null);
            void load();
          }}
        />
      )}
    </div>
  );
}
