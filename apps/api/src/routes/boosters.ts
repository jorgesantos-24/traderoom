import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AdminBoosterInput } from '@traderoom/shared';
import { authOf } from '../plugins/security.js';
import type { BoosterService } from '../services/boosters.js';

const IdParams = z.object({ id: z.coerce.number().int().positive() });

export function boosterRoutes(app: FastifyInstance, deps: { boosters: BoosterService }): void {
  const auth = { preHandler: app.requireAuth };
  const admin = { preHandler: app.requireAdmin };
  const noStore = 'no-store';

  app.get('/api/boosters', auth, async (req, reply) => {
    return reply.header('cache-control', noStore).send(await deps.boosters.list(authOf(req).user.id));
  });
  app.post('/api/boosters/:id/buy', auth, async (req, reply) => {
    const { id } = IdParams.parse(req.params);
    return reply.header('cache-control', noStore).send(await deps.boosters.buy(authOf(req).user.id, id));
  });
  app.get('/api/admin/boosters', admin, async (_req, reply) => {
    return reply.header('cache-control', noStore).send({ boosters: await deps.boosters.adminList() });
  });
  app.post('/api/admin/boosters', admin, async (req, reply) => {
    const booster = await deps.boosters.create(authOf(req).user.id, AdminBoosterInput.parse(req.body));
    return reply.header('cache-control', noStore).send({ booster });
  });
  app.put('/api/admin/boosters/:id', admin, async (req, reply) => {
    const { id } = IdParams.parse(req.params);
    const booster = await deps.boosters.update(authOf(req).user.id, id, AdminBoosterInput.parse(req.body));
    return reply.header('cache-control', noStore).send({ booster });
  });
}
