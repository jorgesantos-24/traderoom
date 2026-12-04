import type { FastifyInstance } from 'fastify';
import { authOf } from '../plugins/security.js';
import type { ReferralService } from '../services/referrals.js';

export function referralRoutes(app: FastifyInstance, deps: { referrals: ReferralService }): void {
  app.get('/api/referrals', { preHandler: app.requireAuth }, async (req, reply) => {
    return reply.header('cache-control', 'no-store').send(await deps.referrals.summary(authOf(req).user.id));
  });
}
