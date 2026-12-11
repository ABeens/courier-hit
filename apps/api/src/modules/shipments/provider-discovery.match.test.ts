/**
 * Cruce del descubrimiento (op. E) contra tramites que ya existen por HAWB.
 * Runner: node:test. Correr con `pnpm --filter @courier/api test`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { trackingToAdopt } from './provider-discovery.match';

const fromWebhook = { id: '1', code: 'HSX000012605', tracking: 'LES48681808', hawb: 'LES48681808' };

test('tracking provisional (= HAWB) se reemplaza por el de la tienda', () => {
  assert.equal(trackingToAdopt(fromWebhook, ' 420331829361289677071322379842 ', new Set()), '420331829361289677071322379842');
});

test('provisional se reconoce sin importar mayúsculas', () => {
  assert.equal(trackingToAdopt({ ...fromWebhook, tracking: 'les48681808' }, 'ABC123', new Set()), 'ABC123');
});

test('un tracking real ya puesto no se pisa', () => {
  assert.equal(trackingToAdopt({ ...fromWebhook, tracking: '1Z999' }, 'ABC123', new Set()), null);
});

test('sin tracking en la fila, o igual al actual, no hay nada que hacer', () => {
  assert.equal(trackingToAdopt(fromWebhook, null, new Set()), null);
  assert.equal(trackingToAdopt(fromWebhook, '  ', new Set()), null);
  assert.equal(trackingToAdopt(fromWebhook, 'les48681808', new Set()), null);
});

test('no se adopta un tracking que ya ocupa otro trámite activo', () => {
  assert.equal(trackingToAdopt(fromWebhook, 'abc123', new Set(['ABC123'])), null);
});

test('un texto que no es tracking ("ENTREGA PERSONAL") no se adopta', () => {
  assert.equal(trackingToAdopt(fromWebhook, 'ENTREGA PERSONAL', new Set()), null);
});
