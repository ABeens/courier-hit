/**
 * Reglas puras del cruce del descubrimiento (op. E) contra lo que ya tenemos.
 * Viven aparte del servicio para poder probarlas sin base de datos.
 */

/** Tramite activo que ya tiene el HAWB de la fila. */
export interface HawbMatch {
  id: string;
  code: string;
  tracking: string;
  hawb: string;
}

/**
 * Forma de un tracking de transportadora: letras, digitos y guiones, sin
 * espacios. Helga a veces pone textos como "ENTREGA PERSONAL" en el campo; eso
 * no identifica un paquete y, adoptado, ocuparia el indice unico de trackings
 * activos para el siguiente paquete que traiga el mismo texto.
 */
const TRACKING_SHAPE = /^[A-Za-z0-9-]+$/;

/**
 * Tracking real que hay que ponerle a un tramite que ya existe por HAWB, o
 * `null` si no hay que tocar nada.
 *
 * Caso: el aviso (webhook) de creacion llega sin `package_notes`, y el tramite
 * nace con el HAWB como tracking PROVISIONAL. Minutos despues la op. E lista el
 * paquete con el tracking de la tienda: ese es el bueno, y es el que el cliente
 * conoce y con el que la sincronizacion (op. B) pregunta despues.
 *
 * Solo se reemplaza un tracking provisional (igual al HAWB). Uno que ya es real
 * no se pisa: lo puso una persona o una prealerta. Tampoco se adopta un tracking
 * que ya ocupa OTRO tramite activo (`takenUpper`, en mayusculas).
 */
export function trackingToAdopt(
  existing: HawbMatch,
  rowTracking: string | null | undefined,
  takenUpper: ReadonlySet<string>,
): string | null {
  const real = rowTracking?.trim();
  if (!real || !TRACKING_SHAPE.test(real)) return null;
  if (existing.tracking.trim().toUpperCase() !== existing.hawb.trim().toUpperCase()) return null;
  if (real.toUpperCase() === existing.tracking.trim().toUpperCase()) return null;
  if (takenUpper.has(real.toUpperCase())) return null;
  return real;
}
