import type { FastifyInstance } from 'fastify';
import { authOf } from '../plugins/security.js';
import type { BonusService } from '../services/bonus.js';

export function bonusRoutes(app: FastifyInstance, deps: { bonus: BonusService }): void {
  const auth = { preHandler: app.requireAuth };
  app.get('/api/bonus', auth, async (req, reply) => {
    return reply.header('cache-control', 'no-store').send(await deps.bonus.state(authOf(req).user.id));
  });
  app.post('/api/bonus/cancel', auth, async (req, reply) => {
    return reply.header('cache-control', 'no-store').send(await deps.bonus.cancel(authOf(req).user.id));
  });
  app.post('/api/bonus/transfer', auth, async (req, reply) => {
    return reply.header('cache-control', 'no-store').send(await deps.bonus.transfer(authOf(req).user.id));
  });
}
