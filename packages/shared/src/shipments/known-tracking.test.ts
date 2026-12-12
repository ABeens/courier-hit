import { test } from 'node:test';
import assert from 'node:assert/strict';
import { knownTracking } from './shipment';

test('knownTracking: el consecutivo sembrado se muestra como hueco', () => {
  assert.equal(knownTracking({ code: 'HSX000012715', tracking: 'HSX000012715', hawb: null }), null);
});

test('knownTracking: el HAWB como tracking provisional se muestra como hueco', () => {
  assert.equal(knownTracking({ code: 'HSX000012715', tracking: 'LES48692371', hawb: 'LES48692371' }), null);
  assert.equal(knownTracking({ code: 'HSX000012715', tracking: 'les48692371', hawb: 'LES48692371 ' }), null);
});

test('knownTracking: una guia real se muestra tal cual', () => {
  assert.equal(
    knownTracking({ code: 'HSX000012715', tracking: '1Z999AA10123456784', hawb: 'LES48692371' }),
    '1Z999AA10123456784',
  );
  assert.equal(knownTracking({ code: 'HSX1', tracking: 'TBA123', hawb: null }), 'TBA123');
  assert.equal(knownTracking({ code: 'HSX1', tracking: 'TBA123' }), 'TBA123');
});
