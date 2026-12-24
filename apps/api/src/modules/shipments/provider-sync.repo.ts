/**
 * Lecturas de la sincronizacion con el proveedor. Solo consulta: los cambios de
 * estado los escribe `shipmentsRepo.transition`, que es el punto unico.
 */
import { and, asc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { Flow, ShipmentType, State, flowForType } from '@courier/shared';
import { db } from '../../core/db';
import { clients } from '../auth/auth.schema';
import { shipments } from './shipments.schema';

/**
 * Solo Paqueteria se sincroniza: Transporte y Agenciamiento los mueve el
 * administrador a mano y el proveedor no sabe nada de ellos.
 */
const PACKAGE_TYPES = Object.values(ShipmentType).filter(
  (t) => flowForType(t) === Flow.Paqueteria,
) as [ShipmentType, ...ShipmentType[]];

/**
 * Estados del tramo del proveedor que todavia vale la pena consultar. `EnAduanas`
 * es el ULTIMO estado del proveedor (docs/13 §3.4): al alcanzarlo, el tramite
 * pasa al flujo manual de HS Global y ya no hay nada que sincronizar, asi que no
 * se incluye. Un envio en `Prealertado` si se consulta: op. B devuelve 404 hasta
 * que el paquete llega a bodega, y es justo esa consulta la que detecta la llegada.
 */
const PROVIDER_TRAMO_STATES = [
  State.Prealertado,
  State.RecibidoBodegaMiami,
  State.PreparandoEnvio,
  State.EnTransitoCostaRica,
] as [State, ...State[]];

/** Ultimo estado del proveedor: ver la excepcion del HAWB en `shipmentsInProviderTramo`. */
const PROVIDER_LAST_STATE = State.EnAduanas;

export const providerSyncRepo = {
  /**
   * Nuestros envios de Paqueteria que siguen dentro del tramo del proveedor. La
   * sincronizacion parte de AQUI (no de Helga): la op. B consulta un paquete por
   * su tracking, asi que se recorre lo que tenemos y se le pregunta a Helga por
   * cada uno. Se ordena por el consultado hace mas tiempo (`providerCheckedAt`,
   * los nunca consultados primero) y se acota con `limit` para acotar cada
   * corrida. Asi el lote ROTA: lo que se consulto pasa al final aunque no haya
   * cambiado nada, y lo recien llegado entra en las proximas corridas.
   */
  async shipmentsInProviderTramo(limit: number) {
    return db
      .select({
        id: shipments.id,
        code: shipments.code,
        clientId: shipments.clientId,
        state: shipments.state,
        shipmentType: shipments.shipmentType,
        tracking: shipments.tracking,
        description: shipments.description,
        // Lo que el proveedor tiene registrado del paquete: se refresca en cada
        // consulta (`providerTextPatch`).
        content: shipments.content,
        notes: shipments.notes,
        // El HAWB (LES) que le pone la bodega: un paquete prealertado no lo tiene
        // hasta que llega, y la op. B es la que lo trae (`Sello`).
        hawb: shipments.hawb,
        weightKg: shipments.weightKg,
        lengthCm: shipments.lengthCm,
        widthCm: shipments.widthCm,
        heightCm: shipments.heightCm,
        volumetricWeightKg: shipments.volumetricWeightKg,
        // Sub-casillero del dueño: con el se comprueba que el paquete que devuelve
        // el proveedor es de este cliente y no de otro (`checkLockerMatch`).
        clientSubLocker: clients.helgaSubLocker,
        /**
         * De que cuenta del proveedor vino el paquete. Es lo que decide CON QUE
         * TOKEN se le pregunta a Helga por este tracking: cada cuenta solo ve sus
         * paquetes, y con el token equivocado la respuesta es un 404 que se leeria
         * como "todavia no llega a bodega". `null` = la cuenta principal.
         */
        providerAccountCode: shipments.providerAccountCode,
      })
      .from(shipments)
      /**
       * LEFT JOIN: los tramites SIN DUEÑO (descubiertos en Helga sin casillero
       * nuestro) tambien entran. No para avanzarlos, que sin dueño no avanzan
       * (ver `run`), sino para refrescar sus datos: la op. E puede traer el
       * paquete antes de que la bodega digite contenido y notas, y las notas
       * suelen decir justo de quien es. Con INNER JOIN se quedaban vacios.
       */
      .leftJoin(clients, eq(shipments.clientId, clients.id))
      .where(
        and(
          sql`${shipments.shipmentType} in ${PACKAGE_TYPES}`,
          /**
           * Un tramite DESCARTADO no se sincroniza. Esta archivado: no avanza, no
           * se le refrescan datos y no se vuelve a evaluar como duplicado. Sin
           * esto, cada pasada volvia a descartar las copias ya descartadas (una
           * linea nueva en su historial cada vez) y avanzaba de estado las
           * descartadas con dueño. Si alguien lo restaura, vuelve a la cola.
           */
          isNull(shipments.discardedAt),
          /**
           * En Aduanas SIN HAWB tambien entra, solo para recoger el `Sello`: los
           * que llegaron alli antes de que la sincronizacion guardara el HAWB se
           * quedaban sin LES para siempre, porque al salir del tramo nadie volvia
           * a preguntar. La op. B sigue respondiendo despues de En Aduanas
           * (verificado en vivo con un paquete ya entregado), y en cuanto el HAWB
           * se guarda el paquete sale solo de la cola. El estado no se toca:
           * `advanceTowards` nunca pasa de En Aduanas.
           */
          or(
            inArray(shipments.state, PROVIDER_TRAMO_STATES),
            and(eq(shipments.state, PROVIDER_LAST_STATE), isNull(shipments.hawb)),
          ),
        ),
      )
      .orderBy(sql`${shipments.providerCheckedAt} asc nulls first`, asc(shipments.updatedAt))
      .limit(limit);
  },

  /**
   * Anota que a este envio ya le toco su turno en la sincronizacion. Va aparte de
   * `shipmentsRepo.update` a proposito: no toca `updated_at`, que dice cuando
   * cambio el tramite, no cuando se le pregunto al proveedor.
   */
  async markChecked(id: string): Promise<void> {
    await db.update(shipments).set({ providerCheckedAt: new Date() }).where(eq(shipments.id, id));
  },

  /**
   * De un lote de trackings, cuales YA tienen un tramite activo nuestro. Lo usa el
   * descubrimiento (flujo 2, docs/13 §3.3) para descartar de una sola consulta lo
   * que ya entro por el flujo 1.
   *
   * El criterio es "activo", el MISMO del indice unico parcial
   * `shipments_active_tracking`: ni entregado ni descartado. Cruzar contra el
   * historico completo seria un error por partida doble. Los transportistas
   * reciclan numeros de guia, asi que un tracking ya entregado puede pertenecer a
   * un paquete nuevo y legitimo; y un bulto descartado no reclama su guia, igual
   * que en `findActiveByHawb`. En los dos casos el indice unico deja pasar el alta
   * nueva, asi que darla por conocida aqui dejaria el paquete fuera del sistema
   * sin que nadie se entere.
   *
   * Los dos filtros tienen que estar los DOS para que el indice sirva: Postgres
   * solo usa un indice parcial cuando el WHERE de la consulta implica el predicado
   * del indice, y sin `discarded_at is null` no puede probarlo y barre la tabla.
   */
  async activeTrackings(trackings: string[]): Promise<Set<string>> {
    if (trackings.length === 0) return new Set();
    /**
     * La comparacion ignora mayusculas y el Set vuelve EN MAYUSCULAS: quien
     * pregunta tiene que normalizar igual (`toUpperCase()`). Helga a veces lista
     * el mismo tracking en otra caja (`E16644D...` y `e16644d...`), y con la
     * comparacion exacta cada variante daba de alta un tramite duplicado.
     * El `upper()` no aprovecha `shipments_active_tracking`; con un listado de
     * unas decenas de filas por corrida, la consulta sigue siendo liviana.
     */
    const upper = [...new Set(trackings.map((t) => t.toUpperCase()))];
    const rows = await db
      .select({ tracking: shipments.tracking })
      .from(shipments)
      .where(
        and(
          inArray(sql`upper(${shipments.tracking})`, upper),
          sql`${shipments.state} <> 'entregado'`,
          isNull(shipments.discardedAt),
        ),
      );
    return new Set(rows.map((r) => r.tracking.toUpperCase()));
  },

  /**
   * Tramites ACTIVOS con ese tracking, sin distinguir mayusculas. Hasta dos, para
   * que quien llama distinga "uno" de "varios" en vez de quedarse con el primero.
   * Lo usa la union de duplicados (`discardProvisionalDuplicate`): necesita saber
   * de quien es y que HAWB tiene el tramite que ya ocupa la guia real.
   */
  async activeByTracking(
    tracking: string,
  ): Promise<Array<{ id: string; code: string; clientId: string | null; hawb: string | null }>> {
    return db
      .select({ id: shipments.id, code: shipments.code, clientId: shipments.clientId, hawb: shipments.hawb })
      .from(shipments)
      .where(
        and(
          sql`upper(${shipments.tracking}) = ${tracking.trim().toUpperCase()}`,
          sql`${shipments.state} <> 'entregado'`,
          isNull(shipments.discardedAt),
        ),
      )
      .limit(2);
  },

  /**
   * True si el tramite ya tiene trabajo encima: pagos, una proforma, costos o
   * intentos de entrega. Un tramite asi no se descarta solo aunque sea un
   * duplicado: moverle ese trabajo a la prealerta es decision de una persona.
   * Mismo criterio que `infra/scripts/helga-limpiar-duplicados-hawb.ps1`.
   */
  async hasWork(id: string): Promise<boolean> {
    const rows = (await db.execute(sql`
      select (
        exists (select 1 from payments where shipment_id = ${id})
        or exists (select 1 from proforma_shipments where shipment_id = ${id})
        or exists (select 1 from shipment_costs where shipment_id = ${id})
        or exists (select 1 from delivery_attempts where shipment_id = ${id})
      ) as work
    `)) as Array<{ work: boolean }>;
    return rows[0]?.work === true;
  },

  /**
   * Tramites ACTIVOS por HAWB, para un lote. La clave del Map es el HAWB EN
   * MAYUSCULAS. Lo usa el descubrimiento para no dar de alta otra vez un paquete
   * que ya entro por el aviso (webhook) de Helga: el aviso suele llegar sin
   * `package_notes`, asi que ese tramite nace con el HAWB como tracking y el
   * cruce por tracking no lo ve. Se apoya en `shipments_hawb_upper_idx`.
   */
  async activeByHawbs(
    hawbs: string[],
  ): Promise<Map<string, Array<{ id: string; code: string; tracking: string; hawb: string }>>> {
    const result = new Map<string, Array<{ id: string; code: string; tracking: string; hawb: string }>>();
    const upper = [...new Set(hawbs.map((h) => h.trim().toUpperCase()).filter(Boolean))];
    if (upper.length === 0) return result;
    const rows = await db
      .select({ id: shipments.id, code: shipments.code, tracking: shipments.tracking, hawb: shipments.hawb })
      .from(shipments)
      .where(
        and(
          inArray(sql`upper(${shipments.hawb})`, upper),
          sql`${shipments.state} <> 'entregado'`,
          isNull(shipments.discardedAt),
        ),
      );
    for (const row of rows) {
      if (!row.hawb) continue;
      const key = row.hawb.toUpperCase();
      const list = result.get(key) ?? [];
      list.push({ id: row.id, code: row.code, tracking: row.tracking, hawb: row.hawb });
      result.set(key, list);
    }
    return result;
  },
};
