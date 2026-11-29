const router = require("express").Router();
const auth = require("../middlewares/auth.middleware");
const wrap = require("../middlewares/asyncHandler");
const c = require("../controllers/platformSettings.controller");

// Parents need this to know which payment buttons to show; registered before the admin-only gate.
router.get("/payment-methods", auth, auth.requireRoles("parent", "admin"), wrap(c.getPaymentMethods));

router.use(auth, auth.requireRoles("admin"));
router.get("/", wrap(c.getAll));
router.put("/payment-methods", wrap(c.updatePaymentMethods)); // { mode: "paystack" | "bank_transfer" | "both" }
router.put("/trial", wrap(c.updateTrial)); // { enabled: true, days: 7 | 14 | 28 | 42 | any }

module.exports = router;
