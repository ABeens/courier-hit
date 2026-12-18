/**
 * Reglas de negocio de los tramites.
 *
 * Tres decisiones que viven aqui y en ningun otro lado:
 *
 * 1. ESTADO INICIAL. Nunca llega del cliente: sale de `initialState(flow)` de la
 *    maquina compartida. Alta y prealerta arrancan igual (Prealertado).
 * 2. PERMISO SEGUN TIPO. El RBAC separa Paqueteria (package.write) de Transporte
 *    y Agenciamiento (tramite.manage), asi que el permiso del alta depende del
 *    tipo que viene en el cuerpo: no se puede resolver con un middleware fijo.
 * 3. ALCANCE. Con un permiso de scope Own (el rol client) la consulta se acota al
 *    casillero de la SESION, nunca a un clientId del query string.
 */
import {
  CORRECTION_NOTE_PREFIX,
  Condition,
  Currency,
  DOCUMENT_ATTACHMENT,
  DeliveryOutcome,
  HelgaSyncStatus,
  MAX_SHIPMENT_DOCUMENTS,
  Permission,
  Role,
  STATE_LABELS,
  ShipmentField,
  ShipmentType,
  State,
  can,
  conditionsFor,
  editableFieldsAt,
  flowForType,
  initialState,
  isWeightEditableInProforma,
  knownTracking,
  chargeBasisFor,
  chargeCurrencyOf,
  isSettled,
  paged,
  paymentGateWaived,
  pendingAmount,
  roundMoney,
  settledAmount,
  stateForOutcome,
  usesPackageFields,
} from '@courier/shared';
import type {
  AssignShipmentOwnerInput,
  CorrectUnassignedShipmentInput,
  CreateShipmentInput,
  DiscardShipmentInput,
  Flow,
  ListShipmentsQuery,
  Page,
  PrealertShipmentInput,
  RegisterUnassignedShipmentInput,
  Session,
  ShipmentDto,
  ShipmentEventsResponse,
  ShipmentPhotoDto,
  ShipmentPhotosResponse,
  UpdateShipmentInput,
} from '@courier/shared';
import type { HelgaAccount } from '../../core/config';
import { helgaPrincipalAccountCode } from '../../core/config';
import { AuthErrors, ShipmentErrors, isProviderRateLimited } from '../../core/errors';
import { formatProformaNumber, formatShipmentCode, shipmentDisplayedWeightKg } from '@courier/shared';
import {
  createHelgaPrealert,
  deleteHelgaPrealert,
  isHelgaEnabled,
  isHelgaSimulated,
} from '../../integrations/helga/helga.client';
import type { HelgaCallPriority } from '../../integrations/helga/helga.client';
import type { HelgaPackagePhoto } from '../../integrations/helga/helga.types';
import { StorageErrors, storage } from '../../core/storage';
import { clientsRepo } from '../clients/clients.repo';
import { deliveriesRepo } from '../deliveries/deliveries.repo';
import { proformaDraftsService } from '../proformas/proforma-drafts.service';
import { providerAccountsRepo } from '../provider-accounts/provider-accounts.repo';
import { providerAccountsService } from '../provider-accounts/provider-accounts.service';
import { shipmentsRepo } from './shipments.repo';
import { lookupProviderPackage } from './provider-sync.service';

/** Fila de la vista de lectura del repo (tramite + cliente + ruta). */
type ShipmentRowView = Awaited<ReturnType<typeof shipmentsRepo.findById>>;

/** Resumen de una corrida de reconciliacion de prealertas (para el log del robot). */
interface PrealertReconcileReport {
  checked: number;
  synced: number;
  failed: number;
}

/**
 * Cuantas prealertas reenvia el robot por corrida. Acota el trabajo (y las
 * llamadas al proveedor) de cada pasada; el resto se drena en las siguientes.
 */
const PREALERT_RECONCILE_BATCH = 50;

/**
 * Cuanto vale una respuesta de fotos antes de volver a preguntarle al proveedor.
 *
 * Las fotos se piden AL VUELO en cada apertura del detalle (ver `photos`), o sea
 * una llamada al proveedor por clic, y son el unico consumo de su limite de
 * peticiones que crece con el trafico de personas en vez de con el del robot.
 * Un minuto no envejece nada (las fotos de un paquete no cambian mientras esta
 * en bodega) y convierte una pantalla que alguien abre y cierra varias veces en
 * una sola peticion.
 *
 * Es CORTA a proposito: las urls vienen firmadas y no sabemos cuanto dura la
 * firma, asi que guardarlas mas tiempo arriesga mostrar imagenes rotas, que es
 * justo lo que `photos` evita no persistiendolas.
 */
const PHOTOS_CACHE_TTL_MS = 60_000;

/** Tope de entradas de la cache de fotos, para que no crezca con el historico. */
const PHOTOS_CACHE_MAX = 500;

/**
 * Cache en memoria del proceso, igual que el resto de contadores de esta API
 * (hoy es UNA instancia, docs/12). Se pierde en cada despliegue y no pasa nada:
 * lo peor que ocurre es una consulta de mas al proveedor.
 */
const photosCache = new Map<string, { expiresAt: number; value: ShipmentPhotosResponse }>();

/** Lee de la cache, descartando lo vencido. */
function cachedPhotos(key: string): ShipmentPhotosResponse | null {
  const hit = photosCache.get(key);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) {
    photosCache.delete(key);
    return null;
  }
  return hit.value;
}

/** Guarda en la cache, barriendo lo vencido cuando el mapa se hace grande. */
function cachePhotos(key: string, value: ShipmentPhotosResponse): void {
  if (photosCache.size >= PHOTOS_CACHE_MAX) {
    const now = Date.now();
    for (const [k, v] of photosCache) {
      if (v.expiresAt <= now) photosCache.delete(k);
    }
    // Sigue llena aunque se haya barrido lo vencido: se vacia entera. Es una
    // cache de un minuto, reconstruirla cuesta lo que costaba antes de tenerla.
    if (photosCache.size >= PHOTOS_CACHE_MAX) photosCache.clear();
  }
  photosCache.set(key, { expiresAt: Date.now() + PHOTOS_CACHE_TTL_MS, value });
}

/**
 * Permiso necesario para dar de alta o editar un tramite de ese tipo. Paqueteria
 * la maneja bodega (package.write); Transporte y Agenciamiento son manuales y los
 * lleva quien gestiona tramites (tramite.manage).
 */
function writePermissionFor(type: ShipmentType): Permission {
  return usesPackageFields(type) ? Permission.PackageWrite : Permission.TramiteManage;
}

/** 403 si el rol de la sesion no puede escribir tramites de ese tipo. */
function assertCanWrite(session: Session, type: ShipmentType): void {
  if (!can(session.role, writePermissionFor(type))) throw AuthErrors.forbidden();
}

/**
 * Casillero al que se acota la consulta, o `undefined` si el rol ve todo.
 * El rol client tiene package.read.own: solo sus propios tramites.
 */
function ownerScopeFor(session: Session): string | undefined {
  if (session.role !== Role.Client) return undefined;
  if (!session.clientId) throw ShipmentErrors.missingClientProfile();
  return session.clientId;
}

/**
 * Nota de un asiento del historial tal como puede verla el TITULAR, o null si esa
 * nota no es para el. Ver `shipmentsService.events` para el por que.
 *
 * Dos filtros, y los dos hacen falta: el estado tiene que EXIGIR comentario (solo
 * entonces la nota es la explicacion que se le debe al cliente) y el asiento no
 * puede ser una correccion administrativa, que llega al mismo estado por la
 * puerta de atras y guarda ahi el motivo de un error nuestro.
 */
function ownerVisibleNote(flow: Flow, state: State, note: string | null): string | null {
  if (!note) return null;
  if (!conditionsFor(flow, state).includes(Condition.RequiresComment)) return null;
  if (note.startsWith(CORRECTION_NOTE_PREFIX)) return null;
  return note;
}

/**
 * Ruta de la API por la que se sirve UNA foto de un intento de entrega (por su
 * posicion en el intento). La arma la API y no la web para que el contrato del
 * historial sea "aqui estan las fotos" y no "aqui hay un id y un numero, ya sabes
 * donde pedirlas".
 */
function deliveryPhotoPath(shipmentId: string, attemptId: string, index: number): string {
  return `/api/shipments/${shipmentId}/delivery-photos/${attemptId}/${index}`;
}

/**
 * Asiento del historial -> rutas de las fotos que lo prueban, para los asientos
 * que salieron de un intento de entrega con fotos (hoy, solo «Entregado»).
 *
 * El intento y el asiento no se apuntan entre si en la BD: el mensajero registra
 * la visita y el servicio de entregas avanza el tramite JUSTO despues, en la
 * misma llamada (`deliveriesService.record`). Ese orden es lo que permite
 * emparejarlos aqui sin una columna nueva: cada intento con foto se casa con el
 * primer asiento libre de su estado destino que se escribio DESPUES de el. Un
 * asiento que llego a «Entregado» por otra puerta (una correccion administrativa,
 * una sincronizacion) no tiene intento detras y se queda sin foto, que es lo
 * cierto: nadie la subio.
 */
function deliveryPhotosByEvent(
  shipmentId: string,
  events: { id: string; state: State; createdAt: Date }[],
  attempts: { id: string; outcome: DeliveryOutcome; photoFileKeys: string[]; createdAt: Date }[],
): Map<string, string[]> {
  const photosByEvent = new Map<string, string[]>();
  const claimed = new Set<string>();

  // Los dos vienen del mas antiguo al mas reciente; el emparejamiento depende de eso.
  for (const attempt of attempts) {
    if (attempt.photoFileKeys.length === 0) continue;
    const target = stateForOutcome(attempt.outcome);
    const event = events.find(
      (e) => !claimed.has(e.id) && e.state === target && e.createdAt >= attempt.createdAt,
    );
    if (!event) continue;
    claimed.add(event.id);
    /**
     * El indice, y no la clave del almacen: la web no tiene por que conocer la
     * ruta interna del archivo, y el orden del array es el orden en que el
     * mensajero disparo las fotos.
     */
    photosByEvent.set(
      event.id,
      attempt.photoFileKeys.map((_, i) => deliveryPhotoPath(shipmentId, attempt.id, i)),
    );
  }

  return photosByEvent;
}

/**
 * Instante en que la bodega registro una foto, normalizado a UTC ISO como el
 * resto de la API.
 *
 * El proveedor lo manda SIN zona (`"2026-09-01 00:04:52"`) y se interpreta como
 * UTC. No es una suposicion gratuita: en los paquetes de la cuenta principal ese
 * `created_at` va exactamente 5 horas por delante del `fecha_recibido` del mismo
 * paquete, que su sistema (colombiano) emite en hora de Bogota (UTC-5). Leerlo
 * como local nos correria las fotos 5 o 6 horas segun quien mire.
 *
 * TODO(13): confirmarlo por escrito con Helga. Mientras tanto la unica
 * consecuencia de equivocarse es la hora que se lee debajo de la foto.
 */
function photoTakenAt(raw: string | undefined): string | null {
  if (!raw?.trim()) return null;
  const normalized = raw.trim().replace(' ', 'T');
  const hasZone = /(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(normalized);
  const parsed = new Date(hasZone ? normalized : `${normalized}Z`);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

/**
 * Foto del proveedor -> DTO, o `null` si no es una foto que el titular deba ver.
 *
 * Se descartan dos casos. Sin `urlImagen` no hay nada que pintar (su API no
 * ofrece otra forma de llegar al fichero). Y `is_prueba_entrega` marca la prueba
 * de ENTREGA del proveedor —la firma de que le dejo el paquete a HS Global— que
 * no es una foto del paquete en bodega y no responde a lo que el cliente viene a
 * ver aqui.
 */
function toPhotoDto(photo: HelgaPackagePhoto): ShipmentPhotoDto | null {
  if (photo.is_prueba_entrega === true) return null;
  const url = photo.urlImagen?.trim();
  if (!url) return null;
  return {
    id: String(photo.id ?? url),
    url,
    takenAt: photoTakenAt(photo.created_at),
  };
}

/**
 * Fila de BD -> DTO de la API. Deriva el flow y normaliza fechas a ISO (UTC).
 * Exportado porque los modulos que mueven tramites (transiciones, recepcion,
 * entregas) devuelven el tramite actualizado y deben serializarlo IGUAL que el
 * listado: dos mapeos distintos del mismo tramite serian dos contratos.
 */
export function toDto(row: NonNullable<ShipmentRowView>): ShipmentDto {
  return {
    id: row.id,
    code: row.code,
    shipmentType: row.shipmentType,
    flow: flowForType(row.shipmentType),
    state: row.state,
    /**
     * `null` cuando el paquete llego a bodega sin dueño y espera en la sala de
     * control. Los tres campos vienen del mismo LEFT JOIN, asi que o estan los
     * tres o no esta ninguno; se comprueba `clientId` y los otros dos se dan por
     * buenos en vez de repetir la pregunta tres veces.
     */
    client:
      row.clientId === null
        ? null
        : { id: row.clientId, code: row.clientCode ?? '', name: row.clientName ?? '' },
    tracking: row.tracking,
    description: row.description,
    content: row.content,
    notes: row.notes,
    store: row.store,
    carrier: row.carrier,
    hawb: row.hawb,
    weightKg: row.weightKg,
    rateKind: row.rateKind,
    billableWeightKg: shipmentDisplayedWeightKg(row.shipmentType, row.weightKg, row.rateKind),
    lengthCm: row.lengthCm,
    widthCm: row.widthCm,
    heightCm: row.heightCm,
    volumetricWeightKg: row.volumetricWeightKg,
    declaredValueUsd: row.declaredValueUsd,
    insuredValueUsd: row.insuredValueUsd,
    tariffPosition: row.tariffPosition,
    retain: row.retain,
    cnee: row.cnee,
    documentFileKeys: row.documentFileKeys,
    warehouse: row.warehouse,
    dua: row.dua,
    billingNotes: row.billingNotes,
    providerAccountCode: row.providerAccountCode,
    // null en la base = la principal; la ficha la muestra con su codigo igual.
    providerAccountDisplayCode: usesPackageFields(row.shipmentType)
      ? (row.providerAccountCode ?? helgaPrincipalAccountCode)
      : null,
    routeNumber: row.routeNumber,
    invoiceTotalUsd: row.invoiceTotalUsd,
    invoiceTotalCrc: row.invoiceTotalCrc,
    electronicInvoiceNumber: row.electronicInvoiceNumber,
    proforma:
      row.proformaId === null || row.proformaStatus === null
        ? null
        : {
            id: row.proformaId,
            number: row.proformaNumber === null ? null : formatProformaNumber(row.proformaNumber),
            status: row.proformaStatus,
            currency: chargeCurrencyOf(row),
          },
    chargeCurrency: chargeCurrencyOf(row),
    /**
     * Bandera de cobro, derivada aqui en cada lectura a partir de los abonos que
     * trajo la consulta. Las dos cifras salen de las funciones compartidas, las
     * mismas que usan la cotizacion del cliente, el reporte financiero y la
     * guarda Condition.RequiresConfirmedPayment: si algun dia discrepan es que
     * alguien sumo por su cuenta, no que haya dos reglas.
     */
    settledCrc: settledAmount(row.settlement, Currency.CRC),
    /**
     * Y la bandera se decide en la MONEDA DE COBRO del tramite, no en la columna
     * de colones que va justo arriba: se cobra en la moneda de su proforma
     * (`chargeCurrencyOf`) y es contra esa cifra contra la que se cancela.
     */
    settled: isSettled(row.settlement, chargeBasisFor(row)),
    pendingCrc: pendingAmount(row.settlement, Currency.CRC),
    /**
     * Los mismos abonos en dolares. Se mandan SIEMPRE, no solo en Paqueteria: la
     * moneda en que se leen la elige la pantalla segun quien mira
     * (`billingCurrencyFor`), y un DTO que cambia de forma segun el tipo de
     * tramite obligaria a cada consumidor a repetir esa condicion.
     */
    settledUsd: settledAmount(row.settlement, Currency.USD),
    pendingUsd: pendingAmount(row.settlement, Currency.USD),
    // Resuelta contra el flow: la bandera del casillero sola no dice si aplica.
    paymentGateWaived: paymentGateWaived(flowForType(row.shipmentType), row.clientPaymentGateExempt === true),
    discardedAt: row.discardedAt?.toISOString() ?? null,
    discardReason: row.discardReason,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Un tracking activo no se puede repetir (mismo criterio que el indice parcial).
 *
 * El choque tiene DOS lecturas y por eso hay dos errores. Si el trámite que ocupa
 * el tracking ya tiene dueño, es un duplicado y no hay nada que hacer. Si no lo
 * tiene, es un paquete que el operador de Miami reportó antes de que su dueño lo
 * prealertara: la caja está en bodega esperando y lo que corresponde es que el
 * cliente nos avise para asignársela, no que se quede pensando que su prealerta
 * ya estaba hecha.
 */
async function assertTrackingFree(tracking: string): Promise<void> {
  const clash = await shipmentsRepo.findActiveByTracking(tracking);
  if (!clash) return;
  if (clash.clientId === null) throw ShipmentErrors.trackingHeldUnassigned(clash.code);
  throw ShipmentErrors.trackingInUse(clash.code);
}

/**
 * Estado con el que nace un paquete registrado en la sala de control.
 *
 * "Facturación en proceso" y no "Prealertado": el paquete ya esta fisicamente en
 * la bodega de HS Global —por eso lo estamos registrando—, y hacerlo nacer al
 * principio del flujo seria mentir sobre donde esta. Es el mismo estado al que lo
 * habria llevado la recepcion normal si el LES hubiera resuelto a un tramite, asi
 * que en cuanto se le asigne dueño continua por donde le toca: costos, factura,
 * cobro, entrega.
 */
const UNASSIGNED_INITIAL_STATE = State.FacturacionEnProceso;

/** 409 si el tramite esta archivado: primero se restaura, despues se opera. */
function assertNotDiscarded(row: { discardedAt: Date | null }): void {
  if (row.discardedAt !== null) throw ShipmentErrors.discarded();
}

/**
 * Guarda los documentos de un tramite, en orden, y devuelve sus claves. Si uno
 * se rechaza (formato, tamaño) se borran los que ya habian entrado: o entran
 * todos o ninguno, y no quedan huerfanos en el almacen.
 */
async function storeDocuments(files: File[]): Promise<string[]> {
  const keys: string[] = [];
  try {
    for (const file of files) keys.push(await storage.put('documents', file, DOCUMENT_ATTACHMENT));
  } catch (err) {
    await removeFiles(keys);
    throw err;
  }
  return keys;
}

/** Borra archivos del almacen recien guardados que ya nadie va a alcanzar. */
async function removeFiles(keys: string[]): Promise<void> {
  await Promise.all(keys.map((key) => storage.remove(key)));
}

/**
 * A quien se prealerta el paquete de un cliente, y con que cuenta.
 *
 * - Consolidado: su cuenta exclusiva y el destinatario de esa cuenta. Lanza si
 *   la cuenta no sirve para prealertar; el que llama lo sella 'failed'.
 * - Normal: la principal (`account` ausente) y el destinatario de su casillero.
 * - `null`: casillero sin enlazar. No es un fallo: queda 'pending' hasta que se
 *   enlace.
 */
async function prealertTarget(
  clientId: string,
  priority?: HelgaCallPriority,
): Promise<{ account?: HelgaAccount; recipientId: string } | null> {
  const consolidated = await providerAccountsService.prealertTargetFor(clientId, priority);
  if (consolidated) return consolidated;
  const link = await clientsRepo.providerLinkFor(clientId);
  return link?.helgaClientId ? { recipientId: link.helgaClientId } : null;
}

export const shipmentsService = {
  /**
   * Una pagina del dashboard, acotada al casillero propio cuando el rol es client.
   *
   * Las dos consultas van en paralelo: son independientes (una trae la pagina, la
   * otra cuenta el filtro completo) y encadenarlas duplicaria la latencia de la
   * pantalla mas usada del portal.
   */
  async list(session: Session, query: ListShipmentsQuery): Promise<Page<ShipmentDto>> {
    const ownerClientId = ownerScopeFor(session);
    const [rows, total] = await Promise.all([
      shipmentsRepo.list(query, ownerClientId),
      shipmentsRepo.countList(query, ownerClientId),
    ]);
    return paged(rows.map(toDto), total, query);
  },

  /** Detalle. Un cliente solo puede abrir los suyos (404, no 403: no revela existencia). */
  async get(session: Session, id: string): Promise<ShipmentDto> {
    const row = await shipmentsRepo.findById(id);
    if (!row) throw ShipmentErrors.notFound();

    const owner = ownerScopeFor(session);
    if (owner && row.clientId !== owner) throw ShipmentErrors.notFound();
    return toDto(row);
  },

  /**
   * Historial de estados de un tramite (mismas reglas de acceso que el detalle).
   *
   * Al TITULAR se le devuelve recortado. No es una decision de pantalla sino de
   * exposicion de datos, y por eso vive aqui: la trazabilidad que el cliente pide
   * es "por donde ha pasado mi paquete y cuando", no la trastienda con la que la
   * operacion lo movio. Se le quitan dos cosas:
   *
   *   - QUIEN lo movio: es organigrama interno. Al cliente le responde HS Global,
   *     no la persona que pulso el boton.
   *   - Las notas que NO son para el: el comentario del avance es un campo libre
   *     donde la operacion se deja recados ("ojo, el peso no cuadra"), y la
   *     correccion administrativa guarda ahi el motivo de un error nuestro. La
   *     unica nota escrita PARA el cliente es la que un estado exige
   *     (Condition.RequiresComment: la razon por la que su paquete volvio a
   *     bodega), asi que ese es el filtro, y sale de la maquina de estados en vez
   *     de una lista de estados a mano.
   */
  async events(session: Session, id: string): Promise<ShipmentEventsResponse> {
    const shipment = await this.get(session, id); // valida existencia y propiedad
    const forOwner = session.role === Role.Client;
    const [rows, attempts] = await Promise.all([
      shipmentsRepo.listEvents(id),
      deliveriesRepo.listByShipment(id),
    ]);
    const photosByEvent = deliveryPhotosByEvent(id, rows, attempts);

    return {
      items: rows.map((e) => ({
        id: e.id,
        state: e.state,
        note: forOwner ? ownerVisibleNote(shipment.flow, e.state, e.note) : e.note,
        createdByName: forOwner ? null : e.createdByName,
        createdAt: e.createdAt.toISOString(),
        photoUrls: photosByEvent.get(e.id) ?? [],
      })),
    };
  },

  /**
   * Una foto de un intento de entrega (por su posicion), para pintarla en el
   * historial. Entra por el tramite y no por el modulo de entregas a proposito:
   * ese modulo entero exige `delivery.manage` (es la puerta del mensajero), y
   * quien mira el historial es la operacion o el propio titular. La barrera
   * correcta es la del historial, "puede ver este tramite", que resuelve `get`
   * con su 404 cuando no es suyo.
   *
   * El intento tiene que ser DE ESTE tramite: con solo el id del intento, un
   * cliente podria pasear por las fotos de entrega de los paquetes ajenos
   * pidiendolas a traves de uno suyo.
   */
  async deliveryPhotoFile(
    session: Session,
    id: string,
    attemptId: string,
    index: number,
  ): Promise<{ body: ArrayBuffer; contentType: string }> {
    await this.get(session, id);
    const attempt = await deliveriesRepo.findById(attemptId);
    const key = attempt?.shipmentId === id ? attempt.photoFileKeys[index] : undefined;
    if (!key) throw StorageErrors.notFound();
    return storage.get(key);
  },

  /**
   * Fotos que la bodega de Miami le tomo al paquete (mismas reglas de acceso que
   * el detalle: 404 si el tramite no es del cliente de la sesion).
   *
   * Se preguntan AL VUELO al proveedor y no se guardan. Dos razones, y las dos
   * pesan mas que el ahorro de la llamada:
   *
   *   - la url viene firmada y no sabemos cuanto dura la firma, asi que una url
   *     persistida caducaria en silencio y el detalle mostraria imagenes rotas;
   *   - la foto la sirve el proveedor, no nuestro almacenamiento: copiarla seria
   *     duplicar un dato del que no somos duenos para que envejezca peor.
   *
   * Cualquier tropiezo (integracion apagada, cuenta que ya no se puede descifrar,
   * su API caida, el paquete todavia sin existir de su lado) devuelve
   * `available: false` en vez de lanzar: esto es un extra del detalle y no puede
   * tumbar la pantalla que el cliente vino a ver.
   */
  async photos(session: Session, id: string): Promise<ShipmentPhotosResponse> {
    const shipment = await this.get(session, id); // valida existencia y propiedad
    return this.photosOf(shipment);
  },

  /**
   * Las fotos de un tramite YA autorizado. Sin chequeo de propiedad: quien lo
   * llama tiene que haber acotado antes el tramite a su dueño (la API publica
   * lo hace con el casillero de la llave).
   */
  async photosOf(shipment: ShipmentDto): Promise<ShipmentPhotosResponse> {
    const unavailable: ShipmentPhotosResponse = { items: [], available: false };

    if (!isHelgaEnabled()) return unavailable;
    // Solo Paqueteria pasa por la bodega del proveedor; Transporte y
    // Agenciamiento no tienen paquete que fotografiar alli.
    if (!usesPackageFields(shipment.shipmentType)) return unavailable;

    // Sin guia legible ni HAWB no hay con que preguntar: el paquete desconocido
    // lleva su propio consecutivo en `tracking` y el proveedor no lo reconoceria.
    const tracking = knownTracking(shipment);
    const hawb = shipment.hawb?.trim() || null;
    if (!tracking && !hawb) return unavailable;

    /**
     * La cuenta de la que vino el paquete, igual que en la sincronizacion: con
     * varias cuentas, preguntar con el token de la principal no da un error sino
     * un 404 que se leeria como "este paquete no tiene fotos". Con el proveedor
     * simulado el codigo se ignora, que el simulador es uno solo.
     */
    let account;
    if (shipment.providerAccountCode && !isHelgaSimulated()) {
      const accounts = await providerAccountsService.accountsForImport();
      account = accounts.find((a) => a.account.code === shipment.providerAccountCode)?.account;
      if (!account) return unavailable;
    }

    /**
     * La clave lleva la cuenta ademas del tracking: el mismo tracking consultado
     * con tokens distintos puede devolver cosas distintas (cada cuenta ve solo lo
     * suyo), y servir una respuesta por otra mostraria las fotos equivocadas.
     */
    const cacheKey = `${shipment.providerAccountCode ?? 'principal'}:${hawb ?? tracking}`;
    const cached = cachedPhotos(cacheKey);
    if (cached) return cached;

    try {
      // Por HAWB si lo hay, que Helga busca por igualdad (ver `lookupProviderPackage`).
      const lookup = await lookupProviderPackage({ tracking, hawb }, account);
      // 404: el paquete aun no existe del lado del proveedor (prealerta sin
      // llegar a bodega). No es que no tenga fotos, es que todavia no hay paquete.
      if (lookup.kind === 'not_found') return unavailable;
      // Por tracking la op. B busca por "contiene": puede contestar con OTRO
      // paquete, y sus fotos no son de este cliente.
      if (lookup.kind === 'other_package') {
        console.warn(
          `[helga] las fotos de ${shipment.code} (${lookup.search}) vinieron de otro paquete ` +
            `(${lookup.pkg.tracking ?? '-'} / ${lookup.pkg.Sello ?? '-'}); no se muestran.`,
        );
        return unavailable;
      }
      const { pkg } = lookup;

      const items = (pkg.fotos ?? [])
        .map(toPhotoDto)
        .filter((photo): photo is ShipmentPhotoDto => photo !== null);
      const response: ShipmentPhotosResponse = { items, available: true };
      // Solo se cachea la respuesta BUENA. Un `unavailable` puede venir de un
      // tropiezo pasajero del proveedor, y recordarlo un minuto convertiria un
      // fallo de una peticion en una pantalla sin fotos para todos los que
      // entren despues.
      cachePhotos(cacheKey, response);
      return response;
    } catch (err) {
      console.error(`[helga] fallo pidiendo las fotos de ${shipment.code} (${hawb ?? tracking}):`, err);
      return unavailable;
    }
  },

  /**
   * Adjunta DOCUMENTOS al tramite (la orden de compra, la factura de la tienda)
   * despues del alta. SUMA a los que ya habia, sin pasar de
   * `MAX_SHIPMENT_DOCUMENTS` en total; para cambiar uno se quita con
   * `removeDocument` y se sube el bueno.
   *
   * Va en una peticion aparte de los datos por lo mismo que el comprobante de
   * un deposito: el archivo obliga a multipart y mezclarlo con el JSON validado
   * por Zod significaria validar datos y archivo en la misma transaccion. Aqui
   * ademas compra algo: el documento puede llegar despues, sin repetir la
   * prealerta.
   *
   * El acceso lo resuelve `get`, que ya devuelve 404 (no 403) cuando el tramite
   * no es del cliente de la sesion: quien no puede verlo tampoco puede saber que
   * existe para adjuntarle nada.
   *
   * Que formatos entran NO se decide aqui sino en el borde (`storage.put` con el
   * catalogo `DOCUMENT_ATTACHMENT`), que es el unico punto por el que un archivo
   * entra al sistema.
   */
  async attachDocuments(session: Session, id: string, files: File[]): Promise<ShipmentDto> {
    const shipment = await this.get(session, id);
    if (files.length === 0) throw StorageErrors.fileRequired('el documento del trámite');
    if (shipment.documentFileKeys.length + files.length > MAX_SHIPMENT_DOCUMENTS) {
      throw ShipmentErrors.tooManyDocuments(MAX_SHIPMENT_DOCUMENTS);
    }

    const keys = await storeDocuments(files);
    try {
      await shipmentsRepo.update(id, { documentFileKeys: [...shipment.documentFileKeys, ...keys] });
    } catch (err) {
      await removeFiles(keys);
      throw err;
    }
    return this.get(session, id);
  },

  /**
   * Quita UN documento, por su posicion. Borra tambien el archivo: dejarlo
   * huerfano solo acumula basura en el almacen que ya nadie puede alcanzar
   * (mismo criterio que el comprobante de pago). El permiso
   * (`shipment.documents.delete`, solo admin) lo aplica la ruta; el acceso al
   * tramite, `get`, como al adjuntar.
   */
  async removeDocument(session: Session, id: string, index: number): Promise<ShipmentDto> {
    const shipment = await this.get(session, id);
    const key = shipment.documentFileKeys[index];
    if (!key) throw ShipmentErrors.documentMissing();

    await shipmentsRepo.update(id, { documentFileKeys: shipment.documentFileKeys.filter((_, i) => i !== index) });
    await storage.remove(key);
    return this.get(session, id);
  },

  /**
   * Contenido de un documento adjunto, por su posicion, para descargarlo. Pasa
   * por la API en vez de exponer el almacen: la clave es opaca pero no es un
   * permiso, y quien pide el archivo tiene que superar la misma barrera que para
   * ver el tramite.
   */
  async documentFile(
    session: Session,
    id: string,
    index: number,
  ): Promise<{ body: ArrayBuffer; contentType: string; filename: string }> {
    const shipment = await this.get(session, id);
    const key = shipment.documentFileKeys[index];
    if (!key) throw ShipmentErrors.documentMissing();

    const file = await storage.get(key);
    /**
     * El nombre de la descarga se DERIVA del consecutivo del tramite y de la
     * extension de la clave; no se guarda el nombre original. Asi lo que llega a
     * la cabecera `content-disposition` no lo escribe el usuario, y de paso el
     * archivo cae en el escritorio de quien lo baja ya identificado por tramite.
     * Con varios, la posicion (desde 1) los distingue.
     */
    const ext = key.split('.').pop() ?? 'bin';
    const suffix = shipment.documentFileKeys.length > 1 ? `-${index + 1}` : '';
    return { ...file, filename: `${shipment.code}${suffix}.${ext}` };
  },

  /**
   * Prealerta del titular del casillero. El dueño es SIEMPRE el de la sesion: no
   * se acepta clientId en el cuerpo, asi un cliente no puede prealertar a nombre
   * de otro.
   *
   * SOLO PAQUETERIA. Transporte y Agenciamiento no se prealertan: los registra el
   * staff con `create`, que exige `tramite.manage`. La barrera se repite aqui
   * aunque el schema ya fije el tipo a `Paqueteria`, porque este es el UNICO alta
   * que no pasa por `assertCanWrite`: sin ella, aflojar el schema volveria a
   * abrir el alta de agenciamiento al cliente sin que nada lo delate.
   *
   * En Paqueteria la prealerta se replica ante el proveedor: es lo que lo
   * autoriza a reportarnos el estado del paquete mientras esta en USA. Ese paso
   * NO bloquea —a diferencia del registro del casillero— porque el tramite ya es
   * util de nuestro lado aunque el proveedor no responda; la sincronizacion lo
   * recuperara despues por tracking.
   *
   * Los DOCUMENTOS (la orden de compra y lo que la acompañe) son un parametro
   * explicito y no opcional para que cada puerta tenga que decidir: el portal
   * del cliente exige al menos uno y los pasa siempre (ver la ruta), y la API
   * publica, contrato ya publicado, pasa `[]` a proposito. Con un valor por
   * omision, abrir una puerta nueva dejaria de exigirlos sin que nada lo delate.
   *
   * Cuando vienen, los archivos se guardan ANTES del alta: asi un documento con
   * formato o tamaño no admitido se rechaza sin dejar detras una prealerta que
   * ya ocupa el tracking. Si lo que falla es el alta, se borran los archivos
   * recien guardados para no acumular huerfanos en el almacen.
   */
  async prealert(
    session: Session,
    input: PrealertShipmentInput,
    documents: File[],
  ): Promise<ShipmentDto> {
    if (!session.clientId) throw ShipmentErrors.missingClientProfile();
    if (!usesPackageFields(input.shipmentType)) throw AuthErrors.forbidden();
    if (documents.length > MAX_SHIPMENT_DOCUMENTS) throw ShipmentErrors.tooManyDocuments(MAX_SHIPMENT_DOCUMENTS);

    const documentFileKeys = await storeDocuments(documents);

    let created: ShipmentDto;
    try {
      created = await this.insert(
        {
          clientId: session.clientId,
          shipmentType: input.shipmentType,
          tracking: input.tracking,
          description: input.description,
          store: input.store ?? null,
          carrier: input.carrier ?? null,
          // El cliente solo declara el valor comercial; el asegurado, el arancel y el
          // retener los completa el staff, asi que aqui nacen null.
          declaredValueUsd:
            input.declaredValueUsd === undefined ? null : roundMoney(input.declaredValueUsd, Currency.USD),
          cnee: input.cnee ?? null,
          documentFileKeys,
        },
        session.userId,
      );
    } catch (err) {
      // El tracking repetido es el caso corriente: sin esto, cada reintento del
      // cliente dejaria una copia mas de los documentos que ya nadie alcanza.
      await removeFiles(documentFileKeys);
      throw err;
    }

    // Sin condicion por tipo: llegados aqui el tramite es de Paqueteria, y todo
    // paquete prealertado se replica ante el proveedor.
    await this.prealertWithProvider(session.clientId, created);
    return created;
  },

  /**
   * Replica la prealerta ante el proveedor. Nunca lanza: un fallo aqui no puede
   * deshacer una prealerta ya guardada ni mostrarle un error al cliente por algo
   * que no depende de el.
   *
   * El resultado se sella en `helga_prealert_status` del tramite para que la
   * reconciliacion (pendiente) sepa cuales reenviar:
   * - integracion apagada o casillero sin enlazar -> queda 'pending' (el default
   *   del insert); se reintentara cuando Helga este on y el casillero enlazado.
   * - exito -> 'synced'. fallo del proveedor -> 'failed' con el motivo.
   *
   * Un cliente CONSOLIDADO se prealerta con SU cuenta y el destinatario de esa
   * cuenta (`prealertTargetFor`), no con la principal.
   *
   * Aun sin replicar, la sincronizacion por tracking recupera el paquete cuando
   * llega a bodega: la bandera es una red adelantada, no un requisito.
   */
  async prealertWithProvider(clientId: string, shipment: ShipmentDto): Promise<void> {
    if (!isHelgaEnabled()) return;

    let status: HelgaSyncStatus;
    let error: string | null;
    let prealertId: string | null = null;
    try {
      const target = await prealertTarget(clientId);
      if (!target) {
        console.warn(`[helga] casillero ${shipment.client?.code ?? '(sin dueño)'} sin enlazar: prealerta no replicada.`);
        return;
      }
      prealertId = await createHelgaPrealert({
        helgaClientId: target.recipientId,
        ...(target.account ? { account: target.account } : {}),
        tracking: shipment.tracking,
        description: shipment.description,
        store: shipment.store,
        commercialValue: shipment.declaredValueUsd,
        insuredValue: shipment.insuredValueUsd,
        tariffPosition: shipment.tariffPosition,
        retain: shipment.retain,
      });
      status = HelgaSyncStatus.Synced;
      error = null;
    } catch (err) {
      if (isProviderRateLimited(err)) {
        // No es que el proveedor rechazara la prealerta: es que no le cupo. Queda
        // 'pending' y sin intento gastado, que es exactamente lo que levanta la
        // reconciliacion; sellarla 'failed' pondria un motivo falso en la ficha.
        status = HelgaSyncStatus.Pending;
        error = null;
        console.warn(`[helga] límite de peticiones: la prealerta de ${shipment.tracking} queda pendiente.`);
      } else {
        status = HelgaSyncStatus.Failed;
        error = err instanceof Error ? err.message : String(err);
        console.error(`[helga] no se pudo prealertar ${shipment.tracking}:`, err);
      }
    }

    // Sella el estado sin volver a lanzar: la bandera es informativa para la
    // reconciliacion y no debe tumbar una prealerta ya guardada.
    try {
      await shipmentsRepo.update(shipment.id, {
        helgaPrealertStatus: status,
        // Un limite de peticiones no cuenta como intento: el paquete ni siquiera
        // llego a manos del proveedor.
        helgaPrealertAttempts: status === HelgaSyncStatus.Pending ? 0 : 1,
        helgaPrealertError: error,
        helgaPrealertId: prealertId,
      });
    } catch (err) {
      console.error(`[helga] no se pudo sellar el estado de prealerta de ${shipment.tracking}:`, err);
    }
  },

  /**
   * Tarea del robot: reenvia al proveedor las prealertas que quedaron sin
   * replicar ('pending' o 'failed') y cuyo casillero YA esta enlazado. Reusa la
   * misma llamada de la prealerta en vivo (`createHelgaPrealert`) y sella el
   * resultado en la bandera del tramite, sumando un intento.
   *
   * Nunca lanza por una prealerta: un fallo con una no frena las demas. Aun sin
   * replicar, la sincronizacion por tracking recupera el paquete cuando llega a
   * bodega, asi que esto es una red adelantada, no un requisito.
   */
  async reconcilePrealerts(): Promise<PrealertReconcileReport> {
    const report: PrealertReconcileReport = { checked: 0, synced: 0, failed: 0 };
    if (!isHelgaEnabled()) return report;

    const pending = await shipmentsRepo.findPrealertsToReconcile(PREALERT_RECONCILE_BATCH);
    for (const s of pending) {
      report.checked += 1;

      let status: HelgaSyncStatus;
      let error: string | null;
      let prealertId: string | null = null;
      try {
        // La consulta ya dejo fuera a los casilleros sin enlazar, asi que aqui
        // siempre hay destino; si no, el tramite sigue como estaba.
        const target = await prealertTarget(s.clientId, 'robot');
        if (!target) {
          report.checked -= 1;
          continue;
        }
        prealertId = await createHelgaPrealert({
          helgaClientId: target.recipientId,
          ...(target.account ? { account: target.account } : {}),
          tracking: s.tracking,
          description: s.description,
          store: s.store,
          commercialValue: s.declaredValueUsd,
          insuredValue: s.insuredValueUsd,
          tariffPosition: s.tariffPosition,
          retain: s.retain,
          priority: 'robot',
        });
        status = HelgaSyncStatus.Synced;
        error = null;
        report.synced += 1;
      } catch (err) {
        /**
         * Con el limite alcanzado se corta la corrida SIN sellar nada: el estado
         * de esta prealerta sigue siendo el que era y el contador de intentos no
         * se toca. Las que faltan se recogen en la proxima corrida, que es lo
         * mismo que habria pasado si el lote hubiera sido mas corto.
         */
        if (isProviderRateLimited(err)) {
          report.checked -= 1;
          console.warn(
            `[helga] límite de peticiones: la reconciliación de prealertas se corta y sigue en la próxima corrida.`,
          );
          break;
        }
        status = HelgaSyncStatus.Failed;
        error = err instanceof Error ? err.message : String(err);
        report.failed += 1;
        console.error(`[helga] reconciliación: no se pudo prealertar ${s.tracking}:`, err);
      }

      await shipmentsRepo.update(s.id, {
        helgaPrealertStatus: status,
        helgaPrealertAttempts: s.attempts + 1,
        helgaPrealertError: error,
        // Solo se pisa si el proveedor dio uno: en un fallo hay que conservar el
        // id anterior, que sigue siendo el unico modo de borrar esa prealerta.
        ...(prealertId ? { helgaPrealertId: prealertId } : {}),
      });
    }
    return report;
  },

  /**
   * Alta por un usuario de staff. El permiso depende del tipo de tramite.
   *
   * Los DOCUMENTOS son OPCIONALES aqui (a diferencia de la prealerta del
   * portal): el staff puede adjuntarlos al crear o despues por
   * `attachDocuments`. Cuando vienen, se guardan ANTES del alta y se borran si
   * el alta falla, igual que en `prealert`: un archivo rechazado no deja un
   * tramite ocupando el tracking, y un tracking repetido no deja archivos
   * huerfanos.
   *
   * Un paquete de Paqueteria dado de alta aqui ES una prealerta (el portal la
   * llama asi en el tablero y en la sala de control), asi que sigue el mismo
   * flujo que la del cliente: se replica ante el proveedor al guardar, sin
   * esperar a la reconciliacion.
   */
  async create(session: Session, input: CreateShipmentInput, documents: File[]): Promise<ShipmentDto> {
    assertCanWrite(session, input.shipmentType);

    const client = await clientsRepo.findById(input.clientId);
    if (!client) throw ShipmentErrors.clientNotFound();

    if (documents.length > MAX_SHIPMENT_DOCUMENTS) throw ShipmentErrors.tooManyDocuments(MAX_SHIPMENT_DOCUMENTS);

    const documentFileKeys = await storeDocuments(documents);
    let created: ShipmentDto;
    try {
      created = await this.insert(
        {
          clientId: input.clientId,
          shipmentType: input.shipmentType,
          tracking: input.tracking,
          description: input.description,
          store: input.store ?? null,
          carrier: input.carrier ?? null,
          hawb: input.hawb ?? null,
          // Peso de bascula tal cual, con decimales: el redondeo hacia arriba del
          // manual es una regla de cobro y se aplica al cotizar el flete.
          weightKg: input.weightKg ?? null,
          // Datos para la prealerta del proveedor. Los importes se redondean a 2
          // decimales (USD) en este unico punto; retener y arancel viajan tal cual.
          declaredValueUsd:
            input.declaredValueUsd === undefined ? null : roundMoney(input.declaredValueUsd, Currency.USD),
          insuredValueUsd:
            input.insuredValueUsd === undefined ? null : roundMoney(input.insuredValueUsd, Currency.USD),
          tariffPosition: input.tariffPosition ?? null,
          retain: input.retain ?? null,
          cnee: input.cnee ?? null,
          billingNotes: input.billingNotes ?? null,
          documentFileKeys,
        },
        session.userId,
      );
    } catch (err) {
      await removeFiles(documentFileKeys);
      throw err;
    }

    if (usesPackageFields(input.shipmentType)) await this.prealertWithProvider(input.clientId, created);
    return created;
  },

  /** Inserta con consecutivo y estado inicial derivados; comun a prealerta y alta. */
  async insert(
    values: Omit<Parameters<typeof shipmentsRepo.insert>[0], 'code' | 'state' | 'createdBy'>,
    createdBy: string,
  ): Promise<ShipmentDto> {
    await assertTrackingFree(values.tracking);

    const code = formatShipmentCode(await shipmentsRepo.nextCodeSequence());
    const state = initialState(flowForType(values.shipmentType));

    /**
     * DE QUE CUENTA del proveedor es este paquete. Si su dueno es un cliente
     * consolidado, de la cuenta exclusiva de ese cliente; si no, de la principal
     * (`null`). Se sella al nacer porque es lo que despues le dice a la
     * sincronizacion con que token preguntar por el tracking: cada cuenta de Helga
     * ve solo sus paquetes (ver `shipments.schema`).
     */
    const providerAccount = values.clientId
      ? await providerAccountsRepo.findByClientId(values.clientId)
      : null;

    /**
     * Solo Paqueteria se replica ante el proveedor: los demas tipos nacen sin
     * bandera (`null` = no aplica). El paquete arranca 'pending' y el intento
     * inmediato de `prealertWithProvider` la sella; si no se intenta o falla,
     * queda para la reconciliacion.
     *
     * Un cliente CONSOLIDADO tambien se replica, con su propia cuenta y el
     * destinatario de esa cuenta (`prealertTargetFor`). Antes nacia en `null`
     * porque no habia destinatario nuestro del que colgar la prealerta; desde el
     * 2026-10-20 se sabe que Helga la acepta con el token de la cuenta exclusiva.
     */
    const helgaPrealertStatus = usesPackageFields(values.shipmentType) ? HelgaSyncStatus.Pending : null;

    const id = await shipmentsRepo.insert({
      ...values,
      code,
      state,
      createdBy,
      helgaPrealertStatus,
      providerAccountCode: providerAccount?.code ?? null,
    });
    const row = await shipmentsRepo.findById(id);
    if (!row) throw ShipmentErrors.notFound();
    return toDto(row);
  },

  /**
   * Edicion por staff. Aqui (y no en el DTO) se valida la coherencia tipo <->
   * campos: el PATCH no conoce el tipo del tramite guardado, solo la BD lo sabe.
   */
  async update(session: Session, id: string, patch: UpdateShipmentInput): Promise<ShipmentDto> {
    const current = await shipmentsRepo.findById(id);
    if (!current) throw ShipmentErrors.notFound();
    assertCanWrite(session, current.shipmentType);
    assertNotDiscarded(current);
    /**
     * Un paquete sin dueño no se edita por aqui. No es un capricho de ruta: este
     * PATCH aplica la ventana de edicion por estado, y en "Facturación en
     * proceso" —donde nacen los desconocidos— esa ventana ya congelo el tracking,
     * el HAWB, la tienda y el transportista, que es justo lo que hay que poder
     * corregir mientras se averigua de quien es la caja. Ese caso tiene su propia
     * puerta (`correctUnassigned`), con su propio permiso.
     */
    if (current.clientId === null) throw ShipmentErrors.unassigned();

    const isPackage = usesPackageFields(current.shipmentType);
    // `billingNotes` y `electronicInvoiceNumber` no estan en ninguna de las dos
    // listas: son comunes a los dos flujos (el reporte los pide en ambos).
    const notForThisType = isPackage
      ? (['warehouse', 'dua'] as const)
      : (['store', 'carrier', 'hawb', 'declaredValueUsd', 'insuredValueUsd', 'tariffPosition', 'retain', 'cnee'] as const);
    for (const field of notForThisType) {
      if (patch[field] !== undefined && patch[field] !== null) throw ShipmentErrors.fieldNotForType();
    }

    // Reja por estado: la maquina de estados declara que campos admiten edicion en
    // el estado actual. Un campo presente en el patch (aunque sea `null` para
    // limpiarlo) que no este permitido -> 409. Fuente unica; la web deshabilita los
    // mismos campos con `editableFieldsAt`.
    const editable = [...editableFieldsAt(flowForType(current.shipmentType), current.state)];
    // En un borrador el peso se corrige aunque el tramite ya haya avanzado: es el
    // caso de una proforma corregida (ver `isWeightEditableInProforma`). Aplica a
    // los dos flujos: el peso mueve el flete o los servicios por kilo.
    if (!editable.includes(ShipmentField.WeightKg) && isWeightEditableInProforma(current.proformaStatus)) {
      editable.push(ShipmentField.WeightKg);
    }
    for (const field of Object.values(ShipmentField)) {
      const present = patch[field as keyof UpdateShipmentInput] !== undefined;
      if (present && !editable.includes(field)) {
        throw ShipmentErrors.fieldNotEditableInState(STATE_LABELS[current.state]);
      }
    }

    // Candado de dinero: el peso alimenta la factura. Una vez congelada (costos
    // aprobados) no se puede tocar por PATCH aunque el estado siguiera admitiendolo;
    // corregirlo exige reversar los costos. Depende de la fila, no del estado.
    if (patch.weightKg !== undefined && current.costsApprovedAt != null) {
      throw ShipmentErrors.weightLockedAfterInvoice();
    }

    if (patch.tracking !== undefined && patch.tracking.trim().toUpperCase() !== current.tracking.trim().toUpperCase()) {
      await assertTrackingFree(patch.tracking);
    }

    await shipmentsRepo.update(id, {
      ...(patch.tracking !== undefined ? { tracking: patch.tracking } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.store !== undefined ? { store: patch.store } : {}),
      ...(patch.carrier !== undefined ? { carrier: patch.carrier } : {}),
      ...(patch.hawb !== undefined ? { hawb: patch.hawb } : {}),
      ...(patch.weightKg !== undefined ? { weightKg: patch.weightKg } : {}),
      ...(patch.declaredValueUsd !== undefined
        ? { declaredValueUsd: patch.declaredValueUsd === null ? null : roundMoney(patch.declaredValueUsd, Currency.USD) }
        : {}),
      ...(patch.insuredValueUsd !== undefined
        ? { insuredValueUsd: patch.insuredValueUsd === null ? null : roundMoney(patch.insuredValueUsd, Currency.USD) }
        : {}),
      ...(patch.tariffPosition !== undefined ? { tariffPosition: patch.tariffPosition } : {}),
      ...(patch.retain !== undefined ? { retain: patch.retain } : {}),
      ...(patch.cnee !== undefined ? { cnee: patch.cnee } : {}),
      ...(patch.warehouse !== undefined ? { warehouse: patch.warehouse } : {}),
      ...(patch.dua !== undefined ? { dua: patch.dua } : {}),
      ...(patch.billingNotes !== undefined ? { billingNotes: patch.billingNotes } : {}),
      ...(patch.electronicInvoiceNumber !== undefined
        ? { electronicInvoiceNumber: patch.electronicInvoiceNumber }
        : {}),
    });

    const updated = await shipmentsRepo.findById(id);
    if (!updated) throw ShipmentErrors.notFound();

    // El peso mueve el flete: mientras el paquete este en un borrador de
    // proforma, su linea de flete se recalcula con el peso nuevo. Con la factura
    // congelada no llega aqui (el candado de arriba ya rechazo el cambio).
    if (patch.weightKg !== undefined && patch.weightKg !== current.weightKg) {
      await proformaDraftsService.refreshFreight(session, updated);
    }

    const dto = toDto(updated);

    // El tracking es la LLAVE con la que el proveedor identifica el paquete: si
    // cambia, la prealerta vieja apunta a un envio que ya no existe y la nueva no
    // existe todavia. Se rehace despues de guardar, con el tracking ya persistido.
    if (isPackage && patch.tracking !== undefined && patch.tracking !== current.tracking) {
      await this.reprealertAfterTrackingChange(dto, current.helgaPrealertId);
    }

    return dto;
  },

  // -------------------------------------------------------------------------
  // Sala de control: paquetes sin dueño (permiso control_room.manage)
  // -------------------------------------------------------------------------

  /**
   * Da de alta un paquete que aparecio en la bodega de HS Global y que nadie
   * anuncio: ni el cliente lo prealerto ni el operador de Miami lo reporto.
   *
   * Tres cosas lo separan del alta normal, y las tres son consecuencia de no
   * saber de quien es:
   *
   * 1. NACE SIN DUEÑO (`clientId: null`). Es el punto entero del alta.
   * 2. NACE EN "FACTURACIÓN EN PROCESO", no en "Prealertado": el bulto ya esta
   *    en la bodega (ver `UNASSIGNED_INITIAL_STATE`).
   * 3. NO SE PREALERTA ANTE EL PROVEEDOR, y la bandera queda en `null` en vez de
   *    'pending'. Prealertar es decirle a Helga "a este destinatario le viene un
   *    paquete", y aqui no hay destinatario ni le viene nada: el paquete ya
   *    cruzo. Con `null` la reconciliacion del robot no lo levanta nunca, que es
   *    lo correcto: seguiria sin poder mandarlo, porque un paquete sin casillero
   *    no tiene destinatario en Helga.
   *
   * El TIPO es siempre Paqueteria. Un aereo o un agenciamiento no aparecen solos
   * en una bodega: nacen de una gestion negociada con un cliente concreto, asi que
   * un tramite de esos sin dueño no describe ninguna situacion real.
   */
  async registerUnassigned(
    session: Session,
    input: RegisterUnassignedShipmentInput,
  ): Promise<ShipmentDto> {
    const code = formatShipmentCode(await shipmentsRepo.nextCodeSequence());
    /**
     * Sin guia legible se siembra el consecutivo como tracking. La columna es
     * obligatoria (es la llave contra el proveedor y contra el indice de
     * duplicados) y aflojarla por este caso obligaria a revisar el nulo en todos
     * los cruces por tracking del sistema. El consecutivo es unico por
     * construccion y no se puede confundir con la guia de ninguna tienda;
     * `knownTracking` deshace la siembra al pintarlo.
     */
    const tracking = input.tracking ?? code;
    await assertTrackingFree(tracking);

    const id = await shipmentsRepo.insert(
      {
        code,
        clientId: null,
        shipmentType: ShipmentType.Paqueteria,
        state: UNASSIGNED_INITIAL_STATE,
        tracking,
        description: input.description,
        store: input.store ?? null,
        carrier: input.carrier ?? null,
        hawb: input.hawb ?? null,
        weightKg: input.weightKg ?? null,
        declaredValueUsd:
          input.declaredValueUsd === undefined
            ? null
            : roundMoney(input.declaredValueUsd, Currency.USD),
        cnee: input.cnee ?? null,
        billingNotes: input.billingNotes ?? null,
        // Ver decision 3 de la cabecera: `null` = no aplica, no 'pending'.
        helgaPrealertStatus: null,
        createdBy: session.userId,
      },
      // El historial de este tramite empieza a media maquina; sin esta linea, en
      // seis meses nadie sabria por que no tiene ni prealerta ni recepcion.
      `${CORRECTION_NOTE_PREFIX}paquete encontrado en bodega sin aviso previo. Registrado sin dueño desde la sala de control.`,
    );

    const row = await shipmentsRepo.findById(id);
    if (!row) throw ShipmentErrors.notFound();
    return toDto(row);
  },

  /**
   * Corrige los datos de un paquete que TODAVIA no tiene dueño.
   *
   * Se salta la ventana de edicion por estado a proposito (ver
   * `correctUnassignedShipmentSchema`): esa ventana protege un tramite que fluye,
   * y este no fluye. Lo que si se conserva es la unicidad del tracking, que no es
   * politica de proceso sino integridad: dos tramites activos con la misma guia
   * rompen la sincronizacion con el proveedor y la recepcion en bodega.
   */
  async correctUnassigned(
    session: Session,
    id: string,
    patch: CorrectUnassignedShipmentInput,
  ): Promise<ShipmentDto> {
    const current = await shipmentsRepo.findById(id);
    if (!current) throw ShipmentErrors.notFound();
    assertNotDiscarded(current);
    if (current.clientId !== null) {
      throw ShipmentErrors.alreadyAssigned(current.clientCode ?? '');
    }

    if (patch.tracking !== undefined && patch.tracking.trim().toUpperCase() !== current.tracking.trim().toUpperCase()) {
      await assertTrackingFree(patch.tracking);
    }

    await shipmentsRepo.update(id, {
      ...(patch.tracking !== undefined ? { tracking: patch.tracking } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.store !== undefined ? { store: patch.store } : {}),
      ...(patch.carrier !== undefined ? { carrier: patch.carrier } : {}),
      ...(patch.hawb !== undefined ? { hawb: patch.hawb } : {}),
      ...(patch.weightKg !== undefined ? { weightKg: patch.weightKg } : {}),
      ...(patch.declaredValueUsd !== undefined
        ? {
            declaredValueUsd:
              patch.declaredValueUsd === null
                ? null
                : roundMoney(patch.declaredValueUsd, Currency.USD),
          }
        : {}),
      ...(patch.cnee !== undefined ? { cnee: patch.cnee } : {}),
      ...(patch.billingNotes !== undefined ? { billingNotes: patch.billingNotes } : {}),
    });

    const updated = await shipmentsRepo.findById(id);
    if (!updated) throw ShipmentErrors.notFound();
    return toDto(updated);
  },

  /**
   * Escribe (o cambia) el dueño del tramite. UNA operacion para los dos casos de
   * la sala de control, porque para el sistema son el mismo acto:
   *
   *   - ASIGNAR: el paquete desconocido encontro a su dueño.
   *   - REASIGNAR: el paquete estaba cargado al casillero equivocado (homonimos,
   *     dos cuentas de la misma familia, un dedazo en el alta).
   *
   * Lo que NO se toca: el estado. Asignar dueño no mueve el paquete, y un tramite
   * que ya venia avanzado sigue donde estaba. Tampoco se notifica al cliente
   * nuevo: se le esta corrigiendo un registro, no avisando de un avance, y el
   * correo llegaria sin contexto ("su paquete esta en facturación" de un paquete
   * del que nunca supo nada).
   *
   * Dos candados, y los dos son de dinero:
   *
   *   - FACTURA CONGELADA (`costsApprovedAt`): el total se calculo con la tarifa
   *     del casillero actual y ya se le presento. Cambiar el dueño despues
   *     traslada una deuda entre dos clientes sin asiento que lo explique.
   *   - PAGOS REGISTRADOS: los abonos cuelgan del tramite, no del cliente, asi
   *     que el nuevo dueño heredaria pagos que nunca hizo. Se exige resolverlos
   *     antes (anular el pago o reversar los costos), que son actos con rastro.
   *
   * Ninguno aplica al paquete desconocido, que nace sin costos y sin pagos: los
   * candados solo muerden en la reasignacion, que es donde hay algo que romper.
   */
  async assignOwner(
    session: Session,
    id: string,
    input: AssignShipmentOwnerInput,
  ): Promise<ShipmentDto> {
    const current = await shipmentsRepo.findById(id);
    if (!current) throw ShipmentErrors.notFound();
    assertNotDiscarded(current);
    if (current.clientId === input.clientId) throw ShipmentErrors.sameOwner();

    const client = await clientsRepo.findById(input.clientId);
    if (!client) throw ShipmentErrors.clientNotFound();

    const isReassignment = current.clientId !== null;
    if (isReassignment) {
      if (current.costsApprovedAt != null) throw ShipmentErrors.ownerLockedAfterInvoice();
      // `settlement` trae TODOS los abonos del tramite, no solo los confirmados:
      // un comprobante en validacion tambien esta a nombre del dueño actual.
      if (current.settlement.length > 0) throw ShipmentErrors.ownerLockedByPayments();
    }

    const previousOwner = isReassignment
      ? `${current.clientCode ?? ''} (${current.clientName ?? ''})`
      : 'sin dueño';
    // El prefijo de correccion es lo que mantiene esta linea fuera del historial
    // que ve el titular: el cliente nuevo no tiene por que leer a quien se le
    // habia cargado su paquete por error.
    const note =
      `${CORRECTION_NOTE_PREFIX}dueño cambiado de ${previousOwner} a ` +
      `${client.code} (${client.name}). ${input.note}`;

    await shipmentsRepo.assignOwner(id, current.state, input.clientId, session.userId, note);

    const updated = await shipmentsRepo.findById(id);
    if (!updated) throw ShipmentErrors.notFound();

    /**
     * La proforma sigue al dueño. Sale del borrador del cliente anterior (que se
     * borra si quedo vacio) y, si esta en facturacion, entra al del nuevo con el
     * flete de SU tarifa. El paquete desconocido entra aqui a su primer borrador:
     * nacio en facturacion, pero sin dueño no tenia a quien facturarle.
     */
    await proformaDraftsService.onOwnerChanged(
      session,
      updated,
      updated.state === State.FacturacionEnProceso,
    );

    const dto = toDto(updated);

    /**
     * Prealerta ante el proveedor: solo tiene sentido si el paquete SIGUE en
     * manos de Helga, y eso hoy solo pasa en "Prealertado" (los demas estados de
     * la etapa de Miami los escribe la sincronizacion, que ya trabaja sobre un
     * paquete que Helga tiene fisicamente y con destinatario asignado de su
     * lado). Reasignar ahi es cambiar a quien le va a entregar, asi que la
     * prealerta vieja se borra y se rehace a nombre del casillero nuevo.
     *
     * En cualquier otro estado —incluido el paquete desconocido, que nace ya en
     * facturacion— no se toca nada del proveedor: el bulto ya cruzo y una
     * prealerta nueva solo crearia un fantasma en su sistema.
     */
    if (usesPackageFields(dto.shipmentType) && dto.state === State.Prealertado) {
      await this.reprealertAfterTrackingChange(dto, current.helgaPrealertId);
    }

    return dto;
  },

  /**
   * Archiva un paquete, tenga dueño o no: llego destrozado, era relleno de la
   * carga, se devolvio al operador de Miami o simplemente no da para mas.
   *
   * NO borra la fila. El bulto estuvo fisicamente en la bodega y esa evidencia es
   * justo lo que alguien va a reclamar dentro de seis meses; lo que desaparece es
   * de las pantallas y del indice de trackings activos, para que un desconocido
   * mal digitado no bloquee el alta del envio legitimo que traiga esa guia.
   *
   * Con dueño, el tramite deja de verse tambien en el portal del cliente, en las
   * entregas y en los reportes, y una proforma en borrador que lo incluya ya no
   * se puede aprobar hasta quitarlo o restaurarlo.
   */
  async discard(session: Session, id: string, input: DiscardShipmentInput): Promise<ShipmentDto> {
    const current = await shipmentsRepo.findById(id);
    if (!current) throw ShipmentErrors.notFound();
    if (current.discardedAt !== null) throw ShipmentErrors.discarded();

    await shipmentsRepo.setDiscarded(
      id,
      current.state,
      session.userId,
      input.reason,
      `${CORRECTION_NOTE_PREFIX}paquete descartado. ${input.reason}`,
    );

    const updated = await shipmentsRepo.findById(id);
    if (!updated) throw ShipmentErrors.notFound();
    return toDto(updated);
  },

  /**
   * Deshace un descarte. Existe porque descartar es un clic y equivocarse de fila
   * en una lista de cajas anonimas es facil; sin vuelta atras, el unico arreglo
   * seria dar de alta el paquete otra vez y perder su historial.
   *
   * El tracking vuelve a entrar al indice de activos, asi que se comprueba que
   * nadie lo haya ocupado mientras estaba archivado.
   */
  async restore(session: Session, id: string): Promise<ShipmentDto> {
    const current = await shipmentsRepo.findById(id);
    if (!current) throw ShipmentErrors.notFound();
    if (current.discardedAt === null) throw ShipmentErrors.notDiscarded();

    await assertTrackingFree(current.tracking);
    await shipmentsRepo.setDiscarded(
      id,
      current.state,
      session.userId,
      null,
      `${CORRECTION_NOTE_PREFIX}descarte deshecho: el paquete vuelve a la sala de control.`,
    );

    const updated = await shipmentsRepo.findById(id);
    if (!updated) throw ShipmentErrors.notFound();

    // Si lo sacaron de su proforma (o se elimino) mientras estaba descartado,
    // vuelve a un borrador del cliente. Si sigue en una, no se hace nada.
    if (updated.state === State.FacturacionEnProceso) {
      await proformaDraftsService.onEnterBilling(session, updated);
    }
    return toDto(updated);
  },

  /**
   * Rehace la prealerta cuando cambia el tracking: borra la anterior en Helga
   * (op. F) y crea una nueva con el tracking corregido.
   *
   * NUNCA lanza. Corregir un tracking mal digitado es una operacion de bodega que
   * no puede fallar porque el proveedor no responda; si algo sale mal, el tramite
   * queda 'failed' y la reconciliacion lo reintenta.
   *
   * El borrado va PRIMERO y su fallo no impide crear la nueva: quedarse sin
   * prealerta valida seria peor que dejar una huerfana. Un `false` (404) tampoco
   * es error: la prealerta ya no estaba, que es justo lo que se buscaba.
   */
  async reprealertAfterTrackingChange(
    shipment: ShipmentDto,
    previousPrealertId: string | null,
  ): Promise<void> {
    if (!isHelgaEnabled()) return;
    // Sin casillero no hay destinatario al que prealertar. Solo puede pasar por
    // la sala de control (un paquete sin dueño), y ahi la prealerta no aplica.
    if (!shipment.client) return;

    if (previousPrealertId) {
      try {
        // Se borra con la cuenta que la creo: la de un consolidado no la ve la principal.
        const account = await providerAccountsService.helgaAccountForCode(shipment.providerAccountCode);
        const removed = await deleteHelgaPrealert(previousPrealertId, account ?? undefined);
        if (!removed) {
          console.warn(`[helga] la prealerta ${previousPrealertId} ya no existía al cambiar el tracking.`);
        }
      } catch (err) {
        console.error(`[helga] no se pudo borrar la prealerta ${previousPrealertId}:`, err);
      }
    }

    await this.prealertWithProvider(shipment.client.id, shipment);
  },
};
