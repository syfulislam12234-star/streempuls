export function registerCouponValidationRoute(app, {
  optionalStreamAuthentication,
  couponRateLimit,
  handler,
}) {
  app.post(
    ['/api/v1/promocodes/apply', '/api/coupons/validate'],
    optionalStreamAuthentication,
    couponRateLimit,
    handler,
  );
}
