import rateLimit from "express-rate-limit";

export const escapeRegex = (value) =>
  String(value ?? "").slice(0, 100).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Render sits behind Cloudflare, which sets this header itself.
const clientIp = (req) => req.headers["cf-connecting-ip"] || req.ip;

const limiter = ({ windowMinutes, max, keyGenerator = clientIp, ...rest }) =>
  rateLimit({
    windowMs: windowMinutes * 60 * 1000,
    max,
    keyGenerator,
    standardHeaders: true,
    legacyHeaders: false,
    validate: false,
    message: {
      success: false,
      message: `Too many attempts. Please wait ${windowMinutes} minutes and try again.`,
    },
    ...rest,
  });

const emailKey = (req) => String(req.body?.email ?? "").trim().toLowerCase() || clientIp(req);

// Login failures answer with HTTP 200, so success is flagged explicitly.
export const loginLimiter = limiter({
  windowMinutes: 15,
  max: 10,
  keyGenerator: (req) => `${clientIp(req)}|${emailKey(req)}`,
  skipSuccessfulRequests: true,
  requestWasSuccessful: (req, res) => res.locals.loginOk === true,
});
export const loginIpLimiter = limiter({
  windowMinutes: 15,
  max: 50,
  skipSuccessfulRequests: true,
  requestWasSuccessful: (req, res) => res.locals.loginOk === true,
});
export const otpRequestLimiter = limiter({ windowMinutes: 60, max: 5, keyGenerator: emailKey });
export const otpIpLimiter = limiter({ windowMinutes: 60, max: 20 });
export const resetLimiter = limiter({ windowMinutes: 15, max: 10 });
export const formLimiter = limiter({ windowMinutes: 60, max: 10 });

// Hides hidden variants and who wrote each review from non-admin visitors.
export const publicProduct = (product) => ({
  ...product,
  variants: (product.variants || []).filter((v) => !v.hidden),
  reviews: (product.reviews || [])
    .filter((r) => !r.isDeleted)
    .map(({ userId, orderId, ...review }) => review),
});
