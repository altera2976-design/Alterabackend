const express = require("express");
const { protect, authorize, checkPermission } = require("../middleware/auth");
const {
  generateQr,
  scanQr,
  getTodayAttendance,
  getMyHistory,
  getAdminStats,
  getDailyAttendanceList,
  getMonthlyStats,
  markSelfieAttendance,
  getSelfieImage,
  reviewAttendanceRecord,
  getGeofenceConfig,
  updateGeofenceConfig,
  addRemark,
  cleanupOldSelfiesEndpoint,
  updateDailyUpdateOT,
  updateAttendanceRecord,
  deleteAttendanceRecord,
  markManualAttendance,
  checkExistingAttendance,
} = require("../controllers/attendanceController");

const router = express.Router();

// ── MANUAL ATTENDANCE ROUTES ───────────────────────────────────────────────
router.get("/check-existing", protect, authorize("ADMIN"), checkPermission("attendance", "view"), checkExistingAttendance);
router.post("/manual", protect, authorize("ADMIN"), checkPermission("attendance", "create"), markManualAttendance);

// ── REMARKS & CLEANUP ROUTES ───────────────────────────────────────────────
router.post("/remarks", protect, addRemark);
router.post("/:id/remarks", protect, addRemark);
router.post(
  "/cleanup-selfies",
  protect,
  authorize("ADMIN"),
  cleanupOldSelfiesEndpoint,
);
router.put(
  "/:id/daily-update-ot",
  protect,
  authorize("ADMIN"),
  updateDailyUpdateOT,
);
router.put("/:id", protect, authorize("ADMIN"), checkPermission("attendance", "edit"), updateAttendanceRecord);
router.delete("/:id", protect, authorize("ADMIN"), checkPermission("attendance", "delete"), deleteAttendanceRecord);

// ── SELFIE ATTENDANCE ROUTES ───────────────────────────────────────────────
router.post(
  "/selfie-mark",
  protect,
  authorize(
    "EMPLOYEE",
    "MANAGER",
    "SALES",
    "DESIGNER",
    "PROJECT_MANAGER",
    "ADMIN",
  ),
  markSelfieAttendance,
);
router.get("/selfie/:id/:type", protect, getSelfieImage);
router.get("/geofence-config", protect, getGeofenceConfig);
router.put(
  "/geofence-config",
  protect,
  authorize("ADMIN"),
  updateGeofenceConfig,
);
router.patch(
  "/review/:id",
  protect,
  authorize("ADMIN"),
  checkPermission("attendance", "edit"),
  reviewAttendanceRecord,
);

// ── EMPLOYEE ROUTES ────────────────────────────────────────────────────────
// protect ensures a valid JWT; employees only see their own data (enforced in controller)
router.post(
  "/scan",
  protect,
  authorize(
    "EMPLOYEE",
    "MANAGER",
    "SALES",
    "DESIGNER",
    "PROJECT_MANAGER",
    "ADMIN",
  ),
  scanQr,
);
router.get(
  "/today",
  protect,
  authorize(
    "EMPLOYEE",
    "MANAGER",
    "SALES",
    "DESIGNER",
    "PROJECT_MANAGER",
    "ADMIN",
  ),
  getTodayAttendance,
);
router.get(
  "/history",
  protect,
  authorize(
    "EMPLOYEE",
    "MANAGER",
    "SALES",
    "DESIGNER",
    "PROJECT_MANAGER",
    "ADMIN",
  ),
  getMyHistory,
);

// ── SHARED ROUTE (Employee sees self, Admin can pass ?userId) ─────────────
// ⚠️  FIXED: was missing authorize — any authenticated user could theoretically
// enumerate other users' monthly stats by guessing ObjectIds.
// Now: employees are scoped to self server-side; admins can query any userId.
router.get(
  "/monthly",
  protect,
  authorize(
    "EMPLOYEE",
    "MANAGER",
    "SALES",
    "DESIGNER",
    "PROJECT_MANAGER",
    "ADMIN",
  ),
  getMonthlyStats,
);

// ── ADMIN-ONLY ROUTES ──────────────────────────────────────────────────────
router.post("/generate-qr", protect, authorize("ADMIN"), generateQr);
router.get("/admin/stats", protect, authorize("ADMIN"), getAdminStats);
router.get(
  "/admin/daily-list",
  protect,
  authorize("ADMIN"),
  getDailyAttendanceList,
);

module.exports = router;
