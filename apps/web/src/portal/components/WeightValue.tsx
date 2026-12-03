import { kgToLb } from '@courier/shared';

/**
 * Peso en kg con su equivalente en libras al lado, mas pequeño y en gris.
 *
 * El kg es la cifra que manda (es con la que se cobra); las libras van solo de
 * referencia, para el cliente que compra en tiendas de EE. UU. y piensa en lb.
 * Se calculan del mismo kg que se muestra, asi que siempre cuadran con el.
 */
export function WeightValue({ kg }: { kg: number }) {
  return (
    <>
      {kg} kg<span className="weight-lb">{kgToLb(kg).toFixed(1)} lb</span>
    </>
  );
}
