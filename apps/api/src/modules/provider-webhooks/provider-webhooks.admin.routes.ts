/**
 * Bitacora de avisos de Helga para el portal: `/api/provider-webhooks`.
 * Solo lectura y solo admin (permiso provider_webhooks.read).
 *
 * No confundir con `provider-webhooks.routes.ts`, que es la puerta por la que
 * ENTRAN los avisos (`/api/webhooks/helga`, autenticada con la llave de Helga).
 */
import { Hono } from 'hono';
import { z } from 'zod';
import {
  Permission,
  WebhookExportReport,
  exportWebhookEventsQuerySchema,
  listWebhookEventsQuerySchema,
} from '@courier/shared';
import type { AppEnv } from '../../core/http';
import { requirePermission } from '../../core/middleware/requirePermission';
import { requireSession } from '../../core/middleware/requireSession';
import { zValidator } from '../../core/validator';
import { providerWebhooksAdminService } from './provider-webhooks.admin.service';
import { renderWebhookDetailXlsx, renderWebhookSummaryXlsx } from './provider-webhooks.xlsx';

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export const providerWebhooksAdminRoutes = new Hono<AppEnv>();

providerWebhooksAdminRoutes.use('*', requireSession(), requirePermission(Permission.ProviderWebhooksRead));

providerWebhooksAdminRoutes.get('/events', zValidator('query', listWebhookEventsQuerySchema), async (c) =>
  c.json(await providerWebhooksAdminService.list(c.req.valid('query'))),
);

/**
 * Excel con los filtros de la pantalla: resumen por fecha (y por fecha y
 * cuenta) o detalle aviso por aviso. Va antes de `/events/:id`.
 */
providerWebhooksAdminRoutes.get('/events/export.xlsx', zValidator('query', exportWebhookEventsQuerySchema), async (c) => {
  const { report, ...filter } = c.req.valid('query');
  const body =
    report === WebhookExportReport.Summary
      ? await (async () => {
          const { accounts, days } = await providerWebhooksAdminService.exportSummary(filter);
          return renderWebhookSummaryXlsx(accounts, days);
        })()
      : await renderWebhookDetailXlsx(await providerWebhooksAdminService.exportDetail(filter));
  const name = report === WebhookExportReport.Summary ? 'avisos-helga-resumen' : 'avisos-helga-detalle';
  return c.body(body, 200, {
    'content-type': XLSX_TYPE,
    'content-disposition': `attachment; filename="${name}.xlsx"`,
  });
});

providerWebhooksAdminRoutes.get(
  '/events/:id',
  zValidator('param', z.object({ id: z.string().uuid('Aviso inválido.') })),
  async (c) => c.json(await providerWebhooksAdminService.get(c.req.valid('param').id)),
);
