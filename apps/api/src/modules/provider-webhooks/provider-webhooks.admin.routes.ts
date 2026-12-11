/**
 * Bitacora de avisos de Helga para el portal: `/api/provider-webhooks`.
 * Solo lectura y solo admin (permiso provider_webhooks.read).
 *
 * No confundir con `provider-webhooks.routes.ts`, que es la puerta por la que
 * ENTRAN los avisos (`/api/webhooks/helga`, autenticada con la llave de Helga).
 */
import { Hono } from 'hono';
import { z } from 'zod';
import { Permission, listWebhookEventsQuerySchema } from '@courier/shared';
import type { AppEnv } from '../../core/http';
import { requirePermission } from '../../core/middleware/requirePermission';
import { requireSession } from '../../core/middleware/requireSession';
import { zValidator } from '../../core/validator';
import { providerWebhooksAdminService } from './provider-webhooks.admin.service';

export const providerWebhooksAdminRoutes = new Hono<AppEnv>();

providerWebhooksAdminRoutes.use('*', requireSession(), requirePermission(Permission.ProviderWebhooksRead));

providerWebhooksAdminRoutes.get('/events', zValidator('query', listWebhookEventsQuerySchema), async (c) =>
  c.json(await providerWebhooksAdminService.list(c.req.valid('query'))),
);

providerWebhooksAdminRoutes.get(
  '/events/:id',
  zValidator('param', z.object({ id: z.string().uuid('Aviso inválido.') })),
  async (c) => c.json(await providerWebhooksAdminService.get(c.req.valid('param').id)),
);
