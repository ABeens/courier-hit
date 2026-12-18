/**
 * Adopcion del tracking real en la sincronizacion (op. B), para los tramites que
 * nacieron con el HAWB como tracking provisional, y union del duplicado sin
 * dueño con la prealerta del dueño.
 * Runner: node:test. Correr con `pnpm --filter @courier/api test`.
 */
import { afterEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { State } from '@courier/shared';
import type { Session } from '@courier/shared';
import { providerSyncRepo } from './provider-sync.repo';
import { providerSyncService, type SyncReport } from './provider-sync.service';
import { shipmentsRepo } from './shipments.repo';

const session = { userId: 'robot' } as Session;

/** Sin dueño, nacido del aviso de Helga con el LES como tracking provisional. */
const provisional = {
  id: '1',
  code: 'HSX000012605',
  clientId: null,
  state: State.RecibidoBodegaMiami,
  tracking: 'LES48681808',
  hawb: 'LES48681808',
};

/** La prealerta del dueño, que ya tiene la guia real y el mismo LES. */
const prealert = { id: '2', code: 'HSX000010711', clientId: 'c1', hawb: 'les48681808' };

function emptyReport(): SyncReport {
  return {
    checked: 0,
    advanced: 0,
    incidents: [],
    unknownStates: [],
    lockerMismatches: [],
    unknownAccounts: [],
    trackingMismatches: [],
    trackingsAdopted: 0,
    provisionalTrackingTaken: [],
    duplicatesDiscarded: [],
  };
}

function stubRepos(
  taken: string[] = [],
  updateError?: unknown,
  holders: Array<{ id: string; code: string; clientId: string | null; hawb: string | null }> = [],
  work = false,
) {
  mock.method(providerSyncRepo, 'activeTrackings', async () => new Set(taken));
  mock.method(providerSyncRepo, 'activeByTracking', async () => holders);
  mock.method(providerSyncRepo, 'hasWork', async () => work);
  const discard = mock.method(shipmentsRepo, 'setDiscarded', async () => undefined);
  const update = mock.method(shipmentsRepo, 'update', async () => {
    if (updateError) throw updateError;
    return { id: '1' };
  });
  return { update, discard };
}

afterEach(() => mock.restoreAll());

test('op. B trae la guia real: reemplaza el tracking provisional', async () => {
  const { update } = stubRepos();
  const report = emptyReport();
  const discarded = await providerSyncService.adoptProvisionalTracking(
    session,
    provisional,
    { tracking: ' 1Z999AA10123456784 ' },
    report,
  );
  assert.equal(discarded, false);
  assert.equal(update.mock.callCount(), 1);
  assert.deepEqual(update.mock.calls[0]!.arguments, ['1', { tracking: '1Z999AA10123456784' }]);
  assert.equal(report.trackingsAdopted, 1);
});

test('la guia real es de la prealerta con el mismo LES: el sin dueño se descarta', async () => {
  const { update, discard } = stubRepos(['1Z999AA10123456784'], undefined, [prealert]);
  const report = emptyReport();
  const discarded = await providerSyncService.adoptProvisionalTracking(
    session,
    provisional,
    { tracking: '1z999aa10123456784' },
    report,
  );
  assert.equal(discarded, true);
  assert.equal(update.mock.callCount(), 0);
  assert.equal(discard.mock.callCount(), 1);
  const [id, state, userId, reason] = discard.mock.calls[0]!.arguments;
  assert.equal(id, '1');
  assert.equal(state, State.RecibidoBodegaMiami);
  assert.equal(userId, 'robot');
  assert.match(String(reason), /Duplicado de HSX000010711/);
  assert.deepEqual(report.duplicatesDiscarded, ['HSX000012605 -> HSX000010711']);
  assert.equal(report.provisionalTrackingTaken.length, 0);
});

test('cuenta exclusiva: la copia nace con el mismo dueño de la prealerta y se descarta', async () => {
  const { discard } = stubRepos(['GFUS01086678057345'], undefined, [prealert]);
  const report = emptyReport();
  const discarded = await providerSyncService.adoptProvisionalTracking(
    session,
    { ...provisional, clientId: 'c1' },
    { tracking: 'GFUS01086678057345' },
    report,
  );
  assert.equal(discarded, true);
  assert.equal(discard.mock.callCount(), 1);
  assert.deepEqual(report.duplicatesDiscarded, ['HSX000012605 -> HSX000010711']);
});

test('sin las tres señales no se descarta: solo se reporta', async () => {
  const cases = [
    // La prealerta aun no tiene LES: se espera a la pasada siguiente.
    { shipment: provisional, holders: [{ ...prealert, hawb: null }] },
    // Otro LES: puede ser otra caja de Helga con la misma guia.
    { shipment: provisional, holders: [{ ...prealert, hawb: 'LES00000001' }] },
    // Quien tiene la guia tampoco tiene dueño.
    { shipment: provisional, holders: [{ ...prealert, clientId: null }] },
    // Varios tramites con esa guia: ambiguo.
    { shipment: provisional, holders: [prealert, { ...prealert, id: '3', code: 'HSX000010712' }] },
    // La copia es de OTRO dueño: decide una persona.
    { shipment: { ...provisional, clientId: 'c9' }, holders: [prealert] },
    // La copia es del mismo dueño pero ya tiene trabajo encima.
    { shipment: { ...provisional, clientId: 'c1' }, holders: [prealert], work: true },
  ];
  for (const { shipment, holders, work } of cases) {
    const { discard } = stubRepos(['1Z999'], undefined, holders, work);
    const report = emptyReport();
    const discarded = await providerSyncService.adoptProvisionalTracking(session, shipment, { tracking: '1Z999' }, report);
    assert.equal(discarded, false);
    assert.equal(discard.mock.callCount(), 0);
    assert.equal(report.provisionalTrackingTaken.length, 1);
    assert.match(report.provisionalTrackingTaken[0]!, /HSX000012605/);
    mock.restoreAll();
  }
});

test('choque con el indice unico en la escritura: se intenta unir y, si no, se reporta', async () => {
  stubRepos([], Object.assign(new Error('dup'), { code: '23505' }));
  const report = emptyReport();
  await providerSyncService.adoptProvisionalTracking(session, provisional, { tracking: '1Z999' }, report);
  assert.equal(report.trackingsAdopted, 0);
  assert.equal(report.provisionalTrackingTaken.length, 1);
});

test('falla el descarte: no lanza y queda reportado', async () => {
  stubRepos(['1Z999'], undefined, [prealert]);
  mock.method(shipmentsRepo, 'setDiscarded', async () => {
    throw new Error('base caida');
  });
  const report = emptyReport();
  const discarded = await providerSyncService.adoptProvisionalTracking(session, provisional, { tracking: '1Z999' }, report);
  assert.equal(discarded, false);
  assert.equal(report.provisionalTrackingTaken.length, 1);
});

test('nada que adoptar: tracking real ya puesto, sin HAWB, o Helga repite el HAWB', async () => {
  const { update, discard } = stubRepos();
  const report = emptyReport();
  await providerSyncService.adoptProvisionalTracking(session, { ...provisional, tracking: 'TBA123' }, { tracking: '1Z999' }, report);
  await providerSyncService.adoptProvisionalTracking(session, { ...provisional, hawb: null }, { tracking: '1Z999' }, report);
  await providerSyncService.adoptProvisionalTracking(session, provisional, { tracking: 'les48681808' }, report);
  await providerSyncService.adoptProvisionalTracking(session, provisional, {}, report);
  assert.equal(update.mock.callCount(), 0);
  assert.equal(discard.mock.callCount(), 0);
  assert.equal(report.trackingsAdopted, 0);
  assert.equal(report.provisionalTrackingTaken.length, 0);
});
