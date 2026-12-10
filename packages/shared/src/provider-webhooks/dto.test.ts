import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Role } from '../auth/roles';
import { Permission, can } from '../auth/permissions';

test('la bitácora de avisos de Helga es solo del administrador', () => {
  assert.equal(can(Role.Admin, Permission.ProviderWebhooksRead), true);
  for (const role of Object.values(Role).filter((r) => r !== Role.Admin)) {
    assert.equal(can(role, Permission.ProviderWebhooksRead), false, role);
  }
});
