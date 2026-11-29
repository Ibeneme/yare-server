const router = require("express").Router();
const auth = require("../middlewares/auth.middleware");
const wrap = require("../middlewares/asyncHandler");
const { uploadReceipts } = require("../middlewares/upload.middleware");
const c = require("../controllers/manualPayment.controller");
const { requirePaymentMethod } = require("../middlewares/paymentMethod.middleware");

// ── Parent ──
// auth + role run BEFORE multer, so unauthorised uploads are refused without being read.
router.post("/", auth, auth.requireRoles("parent"), requirePaymentMethod("bank_transfer"), uploadReceipts, wrap(c.submit));
router.get("/mine", auth, auth.requireRoles("parent"), wrap(c.mine));

// ── Admin ──
router.get("/", auth, auth.requireRoles("admin"), wrap(c.list));
router.patch("/:id/approve", auth, auth.requireRoles("admin"), wrap(c.approve));
router.patch("/:id/reject", auth, auth.requireRoles("admin"), wrap(c.reject));

// Either: the controller limits parents to their own payments.
router.get("/:id", auth, auth.requireRoles("admin", "parent"), wrap(c.getOne));

module.exports = router;
