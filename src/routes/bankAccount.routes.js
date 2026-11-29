const router = require("express").Router();
const auth = require("../middlewares/auth.middleware");
const wrap = require("../middlewares/asyncHandler");
const c = require("../controllers/bankAccount.controller");

// Parents need these to know where to transfer; admins see the same list.
router.get("/active", auth, auth.requireRoles("parent", "admin"), wrap(c.listActive));

// Everything else is admin-only (Super Admins pass requireRoles("admin")).
router.get("/", auth, auth.requireRoles("admin"), wrap(c.listAll));
router.post("/", auth, auth.requireRoles("admin"), wrap(c.create));
router.put("/:id", auth, auth.requireRoles("admin"), wrap(c.update));
router.delete("/:id", auth, auth.requireRoles("admin"), wrap(c.remove));

module.exports = router;
