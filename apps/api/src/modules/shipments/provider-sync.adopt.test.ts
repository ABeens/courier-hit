/**
 * Adopcion del tracking real en la sincronizacion (op. B), para los tramites que
 * nacieron con el HAWB como tracking provisional.
 * Runner: node:test. Correr con `pnpm --filter @courier/api test`.
 */
import { afterEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
import { providerSyncRepo } from './provider-sync.repo';
import { providerSyncService, type SyncReport } from './provider-sync.service';
import { shipmentsRepo } from './shipments.repo';

const provisional = { id: '1', code: 'HSX000012605', tracking: 'LES48681808', hawb: 'LES48681808' };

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
  };
}

function stubRepos(taken: string[] = [], updateError?: unknown) {
  mock.method(providerSyncRepo, 'activeTrackings', async () => new Set(taken));
  return mock.method(shipmentsRepo, 'update', async () => {
    if (updateError) throw updateError;
    return { id: '1' };
  });
}

afterEach(() => mock.restoreAll());

test('op. B trae la guia real: reemplaza el tracking provisional', async () => {
  const update = stubRepos();
  const report = emptyReport();
  await providerSyncService.adoptProvisionalTracking(provisional, { tracking: ' 1Z999AA10123456784 ' }, report);
  assert.equal(update.mock.callCount(), 1);
  assert.deepEqual(update.mock.calls[0]!.arguments, ['1', { tracking: '1Z999AA10123456784' }]);
  assert.equal(report.trackingsAdopted, 1);
});

test('la guia real ya es de otro tramite activo: no se toca y se reporta', async () => {
  const update = stubRepos(['1Z999AA10123456784']);
  const report = emptyReport();
  await providerSyncService.adoptProvisionalTracking(provisional, { tracking: '1z999aa10123456784' }, report);
  assert.equal(update.mock.callCount(), 0);
  assert.equal(report.provisionalTrackingTaken.length, 1);
  assert.match(report.provisionalTrackingTaken[0]!, /HSX000012605/);
});

test('choque con el indice unico en la escritura: se reporta, no lanza', async () => {
  stubRepos([], Object.assign(new Error('dup'), { code: '23505' }));
  const report = emptyReport();
  await providerSyncService.adoptProvisionalTracking(provisional, { tracking: '1Z999' }, report);
  assert.equal(report.trackingsAdopted, 0);
  assert.equal(report.provisionalTrackingTaken.length, 1);
});

test('nada que adoptar: tracking real ya puesto, sin HAWB, o Helga repite el HAWB', async () => {
  const update = stubRepos();
  const report = emptyReport();
  await providerSyncService.adoptProvisionalTracking({ ...provisional, tracking: 'TBA123' }, { tracking: '1Z999' }, report);
  await providerSyncService.adoptProvisionalTracking({ ...provisional, hawb: null }, { tracking: '1Z999' }, report);
  await providerSyncService.adoptProvisionalTracking(provisional, { tracking: 'les48681808' }, report);
  await providerSyncService.adoptProvisionalTracking(provisional, {}, report);
  assert.equal(update.mock.callCount(), 0);
  assert.equal(report.trackingsAdopted, 0);
  assert.equal(report.provisionalTrackingTaken.length, 0);
});
