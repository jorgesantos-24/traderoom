import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AdminCouponInput } from '@traderoom/shared';
import { authOf } from '../plugins/security.js';
import type { CouponService } from '../services/coupons.js';

const IdParams = z.object({ id: z.coerce.number().int().positive() });

export function couponRoutes(app: FastifyInstance, deps: { coupons: CouponService }): void {
  const auth = { preHandler: app.requireAuth };
  const admin = { preHandler: app.requireAdmin };
  const noStore = 'no-store';

  app.get('/api/coupons', auth, async (req, reply) => {
    return reply.header('cache-control', noStore).send(await deps.coupons.list(authOf(req).user.id));
  });
  app.get('/api/admin/coupons', admin, async (_req, reply) => {
    return reply.header('cache-control', noStore).send({ coupons: await deps.coupons.adminList() });
  });
  app.post('/api/admin/coupons', admin, async (req, reply) => {
    const coupon = await deps.coupons.create(authOf(req).user.id, AdminCouponInput.parse(req.body));
    return reply.header('cache-control', noStore).send({ coupon });
  });
  app.put('/api/admin/coupons/:id', admin, async (req, reply) => {
    const { id } = IdParams.parse(req.params);
    const coupon = await deps.coupons.update(authOf(req).user.id, id, AdminCouponInput.parse(req.body));
    return reply.header('cache-control', noStore).send({ coupon });
  });
}
