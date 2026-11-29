const { getPaymentMethods } = require("../services/platformSettings.service");

const LABEL = { paystack: "Card payment (Paystack)", bank_transfer: "Bank transfer" };

/**
 * Refuses a payment when the admin has switched that method off.
 * Use after authMiddleware. Admins are not blocked (they can test or pay on a parent's behalf).
 */
const requirePaymentMethod = (method) => async (req, res, next) => {
  try {
    const role = req.user?.role;
    if (role === "admin" || role === "superadmin") return next();
    const methods = await getPaymentMethods();
    const on = method === "paystack" ? methods.paystack : methods.bankTransfer;
    if (!on) {
      return res.status(403).json({
        success: false,
        paymentMethodDisabled: method,
        message: `${LABEL[method]} is not available right now. Please use another payment method.`,
      });
    }
    next();
  } catch (e) {
    next(e);
  }
};

module.exports = { requirePaymentMethod };
