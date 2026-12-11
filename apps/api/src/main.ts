/**
 * Arranque: monta los modulos bajo /api y levanta el servidor (docs/02-api.md §4).
 */
import { serve } from '@hono/node-server';
import { config, helgaMode } from './core/config';
import { createApp } from './core/http';
import { createScheduler } from './core/scheduler/jobs';
import { helgaMockRoutes } from './integrations/helga/helga.mock.routes';
import { apiKeysRoutes } from './modules/api-keys/api-keys.routes';
import { auditRoutes } from './modules/audit/audit.routes';
import { authRoutes } from './modules/auth/auth.routes';
import { usersRoutes } from './modules/users/users.routes';
import { costServicesRoutes } from './modules/cost-services/cost-services.routes';
import { costsRoutes } from './modules/costs/costs.routes';
import { tariffsRoutes } from './modules/tariffs/tariffs.routes';
import { routesRoutes } from './modules/routes/routes.routes';
import { clientsRoutes } from './modules/clients/clients.routes';
import { providerAccountsRoutes } from './modules/provider-accounts/provider-accounts.routes';
import { shipmentsRoutes } from './modules/shipments/shipments.routes';
import { announcementsRoutes } from './modules/announcements/announcements.routes';
import { paymentsRoutes } from './modules/payments/payments.routes';
import { proformasRoutes } from './modules/proformas/proformas.routes';
import { deliveriesRoutes } from './modules/deliveries/deliveries.routes';
import { reportsRoutes } from './modules/reports/reports.routes';
import { dashboardRoutes } from './modules/dashboard/dashboard.routes';
import { publicApiRoutes } from './modules/public-api/public.routes';
import { settingsRoutes } from './modules/settings/settings.routes';
import { providerWebhooksRoutes } from './modules/provider-webhooks/provider-webhooks.routes';
import { providerWebhooksAdminRoutes } from './modules/provider-webhooks/provider-webhooks.admin.routes';

const app = createApp();
app.route('/api/auth', authRoutes);
app.route('/api/users', usersRoutes);
app.route('/api/cost-services', costServicesRoutes);
app.route('/api/costs', costsRoutes);
app.route('/api/tariffs', tariffsRoutes);
app.route('/api/routes', routesRoutes);
app.route('/api/clients', clientsRoutes);
app.route('/api/provider-accounts', providerAccountsRoutes);
app.route('/api/shipments', shipmentsRoutes);
app.route('/api/announcements', announcementsRoutes);
app.route('/api/payments', paymentsRoutes);
app.route('/api/proformas', proformasRoutes);
app.route('/api/deliveries', deliveriesRoutes);
app.route('/api/reports', reportsRoutes);
app.route('/api/dashboard', dashboardRoutes);
app.route('/api/settings', settingsRoutes);
app.route('/api/api-keys', apiKeysRoutes);
app.route('/api/audit', auditRoutes);
app.route('/api/provider-webhooks', providerWebhooksAdminRoutes);

/**
 * Avisos de Helga (docs/webhooks-helga-plan.html). Ruta propia porque la llama
 * un sistema externo con su propia llave por cuenta Miami: no es portal ni API
 * publica de clientes.
 */
app.route('/api/webhooks/helga', providerWebhooksRoutes);

/**
 * API PUBLICA para clientes (docs/16). Se monta bajo su propia version y no
 * junto al resto: lo de arriba es el portal —contrato interno, cambia con las
 * pantallas— y esto es un compromiso con sistemas de terceros que no
 * controlamos. Un cambio incompatible aqui se publica como `/api/v2`.
 */
app.route('/api/v1', publicApiRoutes);

// Panel de control del proveedor simulado. Solo existe con HELGA_MODE=simulated,
// modo que el arranque prohibe en produccion: no es parte de la API del producto.
if (helgaMode === 'simulated') {
  app.route('/api/dev/helga', helgaMockRoutes);
}

serve({ fetch: app.fetch, port: config.PORT }, (info) => {
  console.log(`[api] escuchando en http://localhost:${info.port}`);
});

// Robot de tareas programadas: arranca despues del servidor. Si esta apagado o
// no hay tareas que agendar, `createScheduler` devuelve null y no pasa nada.
const scheduler = createScheduler();
if (scheduler) {
  scheduler.start();
  // Apagado limpio: al recibir la senal de cierre, cancelamos los temporizadores
  // pendientes para que el proceso pueda salir sin dejar corridas colgando.
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => scheduler.stop());
  }
}

export { app };
