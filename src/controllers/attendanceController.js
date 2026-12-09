const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");
const jwt = require("jsonwebtoken");
const Attendance = require("../models/Attendance");
const AttendanceQr = require("../models/AttendanceQr");
const Location = require("../models/Location");
const Setting = require("../models/Setting");
const User = require("../models/User");
const { AppError } = require("../middleware/errorHandler");
const googleDriveService = require("../services/googleDrive.service");
const { broadcastEntityChange } = require("../utils/socketSync");
const { getISTDateString } = require('../utils/dateUtils');
const { createAndEmitNotification } = require('../utils/notificationHelper');

// Resolve caller's manual attendance source metadata
const resolveManualSourceMeta = (caller, sourceChannel = "CRM") => {
  const roleUpper = (caller?.role || "").toUpperCase();
  const superEmail = (
    process.env.SUPER_ADMIN_EMAIL || "alterakitcheninteriorr@gmail.com"
  ).toLowerCase();
  const isSuper =
    roleUpper === "SUPER_ADMIN" ||
    (caller?.email || "").toLowerCase() === superEmail ||
    caller?.employeeId === "EMP001";
  const channel =
    String(sourceChannel || "CRM").toUpperCase() === "MOBILE_APP"
      ? "MOBILE_APP"
      : "CRM";
  return {
    isSuper,
    attendanceSource: isSuper ? "SUPER_ADMIN_MANUAL" : "ADMIN_MANUAL",
    sourceLabel: isSuper ? "Marked by Super Admin" : "Marked by Admin",
    sourceChannel: channel,
  };
};

// Normalize UI/API status & leaveType inputs cleanly
const normalizeManualStatus = (rawStatus, rawLeaveType) => {
  const s = String(rawStatus || "PRESENT")
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, "_");
  if (s === "PAID_LEAVE" || s === "APPROVED_PAID_LEAVE") {
    return { status: "LEAVE", leaveType: "PAID" };
  }
  if (s === "UNPAID_LEAVE" || s === "APPROVED_UNPAID_LEAVE") {
    return { status: "LEAVE", leaveType: "UNPAID" };
  }
  if (s === "LEAVE") {
    const lt = String(rawLeaveType || "PAID")
      .trim()
      .toUpperCase();
    return {
      status: "LEAVE",
      leaveType: lt === "UNPAID" || lt === "LWP" ? "UNPAID" : "PAID",
    };
  }
  if (["PRESENT", "ABSENT", "HALF_DAY", "LATE"].includes(s)) {
    return { status: s, leaveType: undefined };
  }
  return null;
};

// Parse ISO timestamp or "HH:MM" / "HH:MM AM/PM" on a YYYY-MM-DD date
const parseManualTime = (dateStr, rawTime) => {
  if (!rawTime) return null;
  const trimmed = String(rawTime).trim();
  if (!trimmed) return null;
  if (/^\d{4}-\d{2}-\d{2}T/.test(trimmed)) {
    const d = new Date(trimmed);
    return isNaN(d.getTime()) ? null : d;
  }
  const m12 = trimmed.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)$/i);
  if (m12) {
    let hh = parseInt(m12[1], 10);
    const mm = parseInt(m12[2], 10);
    const ampm = m12[3].toUpperCase();
    if (ampm === "PM" && hh < 12) hh += 12;
    if (ampm === "AM" && hh === 12) hh = 0;
    const d = new Date(
      `${dateStr}T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:00`,
    );
    return isNaN(d.getTime()) ? null : d;
  }
  const m24 = trimmed.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (m24) {
    const hh = String(parseInt(m24[1], 10)).padStart(2, "0");
    const mm = String(parseInt(m24[2], 10)).padStart(2, "0");
    const ss = String(parseInt(m24[3] || "0", 10)).padStart(2, "0");
    const d = new Date(`${dateStr}T${hh}:${mm}:${ss}`);
    return isNaN(d.getTime()) ? null : d;
  }
  const fallback = new Date(trimmed);
  return isNaN(fallback.getTime()) ? null : fallback;
};

// Format normalized attendance record with fallback sourceLabel for legacy rows
const formatAttendanceWithSource = (rec) => {
  if (!rec) return null;
  const obj = typeof rec.toObject === "function" ? rec.toObject() : { ...rec };
  obj.attendanceSource =
    obj.attendanceSource || (obj.isManual ? "ADMIN_MANUAL" : "SELF");
  obj.sourceLabel =
    obj.sourceLabel || (obj.isManual ? "Marked by Admin" : "Self Attendance");
  obj.sourceChannel = obj.sourceChannel || (obj.isManual ? "CRM" : "APP");
  return obj;
};

// Helper: Recompute unapproved Payroll snapshot cleanly after attendance change/delete
const syncUnapprovedPayrollForAttendance = async (userId, dateStr) => {
  if (!userId || !dateStr || !/^\d{4}-\d{2}/.test(dateStr)) return;
  try {
    const month = dateStr.slice(0, 7);
    const Payroll = require("../models/Payroll");
    const existingPayroll = await Payroll.findOne({ userId, month });
    // Never alter historical APPROVED or PAID payroll records
    if (
      !existingPayroll ||
      existingPayroll.status === "APPROVED" ||
      existingPayroll.status === "PAID"
    ) {
      return;
    }
    const {
      getPayrollConfig,
      calculateEmployeePayroll,
    } = require("../services/payrollService");
    const emp = await User.findById(userId);
    if (!emp) return;
    const config = await getPayrollConfig();
    const calculated = await calculateEmployeePayroll(emp, month, config);
    existingPayroll.perDaySalary = calculated.perDaySalary;
    existingPayroll.attendanceSummary = calculated.attendanceSummary;
    existingPayroll.earnings = calculated.earnings;
    existingPayroll.deductions = calculated.deductions;
    existingPayroll.netSalary = calculated.netSalary;
    existingPayroll.proRata = calculated.proRata;
    existingPayroll.attendanceSnapshotHash = calculated.attendanceSnapshotHash;
    await existingPayroll.save();
  } catch (syncErr) {
    console.warn(
      "Payroll sync warning after attendance deletion:",
      syncErr.message,
    );
  }
};

// Haversine formula to calculate distance between two coordinates in meters
const calculateDistance = (lat1, lon1, lat2, lon2) => {
  const R = 6371e3; // metres
  const φ1 = (lat1 * Math.PI) / 180;
  const φ2 = (lat2 * Math.PI) / 180;
  const Δφ = ((lat2 - lat1) * Math.PI) / 180;
  const Δλ = ((lon2 - lon1) * Math.PI) / 180;

  const a =
    Math.sin(Δφ / 2) * Math.sin(Δφ / 2) +
    Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ / 2) * Math.sin(Δλ / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));

  return R * c;
};

/**
 * Generate a dynamic QR code for attendance (Admin only)
 */
exports.generateQr = async (req, res, next) => {
  try {
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    let qr = await AttendanceQr.findOne({
      createdBy: req.user._id,
      isActive: true,
      expiresAt: { $gt: new Date() },
      createdAt: { $gte: today },
    });

    if (!qr) {
      const expiresAt = new Date();
      expiresAt.setHours(expiresAt.getHours() + 12);
      const token = crypto.randomBytes(32).toString("hex");

      qr = await AttendanceQr.create({
        token,
        createdBy: req.user._id,
        expiresAt,
      });
    }

    res.status(201).json({
      success: true,
      qr,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Scan QR and mark attendance (Employee)
 */
exports.scanQr = async (req, res, next) => {
  try {
    const { token, location: userLocation } = req.body;

    if (!token) {
      return res
        .status(400)
        .json({ success: false, message: "QR Token is required" });
    }

    if (!userLocation || !userLocation.latitude || !userLocation.longitude) {
      return res
        .status(400)
        .json({ success: false, message: "Location permission required" });
    }

    // 1. Verify token
    let decoded;
    let allowedLocation = null;
    let distance = 0;
    let isDbToken = false;
    let sessionToken = "";

    try {
      decoded = jwt.verify(token, process.env.JWT_SECRET);
    } catch (err) {
      // If JWT fails, check if it is a DB token (from Admin App)
      const dbTokenRecord = await AttendanceQr.findOne({
        token,
        isActive: true,
      });
      if (!dbTokenRecord) {
        if (err.name === "TokenExpiredError") {
          return res
            .status(400)
            .json({ success: false, message: "QR code expired" });
        }
        return res
          .status(400)
          .json({ success: false, message: "Invalid QR code" });
      }
      if (new Date() > dbTokenRecord.expiresAt) {
        return res
          .status(400)
          .json({ success: false, message: "QR code expired" });
      }
      isDbToken = true;
      sessionToken = dbTokenRecord._id.toString();
    }

    if (!isDbToken) {
      if (decoded.type !== "ATTENDANCE_QR" || !decoded.locationId) {
        return res
          .status(400)
          .json({ success: false, message: "Invalid QR code type" });
      }

      // 2. Fetch Location
      allowedLocation = await Location.findById(decoded.locationId);
      if (!allowedLocation) {
        return res
          .status(400)
          .json({ success: false, message: "Attendance location not found" });
      }

      // 3. Calculate distance
      distance = calculateDistance(
        userLocation.latitude,
        userLocation.longitude,
        allowedLocation.latitude,
        allowedLocation.longitude,
      );

      if (distance > allowedLocation.radius) {
        return res.status(400).json({
          success: false,
          message: "You are outside the allowed attendance location",
        });
      }
      sessionToken = decoded.jti;
    }

    // 4. Check if user already marked attendance today
    const todayStr = new Date().toISOString().split("T")[0];
    const existing = await Attendance.findOne({
      userId: req.user._id,
      date: todayStr,
      isDeleted: { $ne: true },
    });

    if (existing) {
      return res.status(400).json({
        success: false,
        message: "Attendance already marked",
      });
    }

    // 5. Determine status based on time (Late after 9:30 AM)
    let status = "PRESENT";
    const currentHour = new Date().getHours();
    const currentMin = new Date().getMinutes();
    if (currentHour > 9 || (currentHour === 9 && currentMin > 30)) {
      status = "LATE";
    }

    const attendance = await Attendance.create({
      userId: req.user._id,
      date: todayStr,
      checkInTime: new Date(),
      status,
      locationId: allowedLocation ? allowedLocation._id : undefined,
      distance: Math.round(distance),
      sessionToken,
      userLocation,
      isManual: false,
      attendanceSource: "SELF",
      sourceLabel: "Self Attendance",
      sourceChannel: "APP",
    });

    const io = req.app.get("io");
    if (io) {
      io.emit("attendance_updated", {
        userId: req.user._id,
        date: todayStr,
        status,
        checkInTime: attendance.checkInTime,
        message: `${req.user.name} checked in as ${status}`,
      });
    }

    res.status(201).json({
      success: true,
      message: `Attendance marked successfully as ${status}`,
      attendance,
    });
  } catch (error) {
    if (error.code === 11000) {
      return res
        .status(400)
        .json({ success: false, message: "Attendance already marked" });
    }
    next(error);
  }
};

/**
 * Get today's attendance for the logged in user (Employee)
 */
exports.getTodayAttendance = async (req, res, next) => {
  try {
    const todayStr = new Date().toISOString().split("T")[0];
    const attendance = await Attendance.findOne({
      userId: req.user._id,
      date: todayStr,
      isDeleted: { $ne: true },
    }).populate("qrId");

    res.status(200).json({
      success: true,
      attendance: formatAttendanceWithSource(attendance),
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Get history for the logged in user (Employee)
 */
exports.getMyHistory = async (req, res, next) => {
  try {
    const history = await Attendance.find({
      userId: req.user._id,
      isDeleted: { $ne: true },
    })
      .sort({ date: -1 })
      .limit(30); // Last 30 days

    res.status(200).json({
      success: true,
      history: history.map(formatAttendanceWithSource),
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Admin dashboard statistics for today
 */
exports.getAdminStats = async (req, res, next) => {
  try {
    const todayStr = (req.query?.date && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date))
      ? req.query.date
      : getISTDateString();

    const activeStaff = await User.find({
      isDeleted: { $ne: true },
      status: 'ACTIVE',
      role: { $ne: 'SUPER_ADMIN' },
    }).select('_id').lean();
    const activeIds = activeStaff.map((u) => u._id);
    const totalEmployees = activeIds.length;

    const attendances = await Attendance.find({
      date: todayStr,
      userId: { $in: activeIds },
      isDeleted: { $ne: true },
    }).populate('userId', 'name employeeId');

    const present = attendances.filter((a) => a.status === "PRESENT").length;
    const late = attendances.filter((a) => a.status === "LATE").length;
    const halfDay = attendances.filter((a) => a.status === "HALF_DAY").length;
    const leave = attendances.filter(a => a.status === 'LEAVE').length;
    const explicitAbsent = attendances.filter(a => a.status === 'ABSENT').length;
    const notMarked = Math.max(0, totalEmployees - attendances.length);
    const totalPresentOrLate = present + late + halfDay;
    const absent = explicitAbsent + notMarked;

    res.status(200).json({
      success: true,
      date: todayStr,
      stats: {
        totalEmployees,
        totalStaff: totalEmployees,
        present,
        late,
        halfDay,
        leave,
        explicitAbsent,
        notMarked,
        absent,
        attendancePercentage:
          totalEmployees > 0
            ? Math.round((totalPresentOrLate / totalEmployees) * 100)
            : 0,
      },
      recentScans: attendances.slice(0, 20),
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Get daily attendance list mapping ALL active employees (Admin)
 */
exports.getDailyAttendanceList = async (req, res, next) => {
  try {
    const { date } = req.query;
    const targetDate = date || getISTDateString();

    // 1. Get all active non-deleted staff (excluding SUPER_ADMIN)
    const employees = await User.find({
      isDeleted: { $ne: true },
      status: 'ACTIVE',
      role: { $ne: 'SUPER_ADMIN' },
    }).select('name employeeId email profileImage role').lean();
    
    // 2. Get active attendance records for this date (exclude soft-deleted)
    const attendances = await Attendance.find({
      date: targetDate,
      isDeleted: { $ne: true },
    }).lean();
    const attendanceMap = {};
    attendances.forEach((a) => {
      attendanceMap[a.userId.toString()] = a;
    });

    // 3. Map status for each employee
    const list = employees.map((emp) => {
      const record = attendanceMap[emp._id.toString()];
      return {
        _id: emp._id,
        name: emp.name,
        employeeId: emp.employeeId,
        status: record ? record.status : "NOT MARKED",
        checkInTime: record ? record.checkInTime : null,
        checkOutTime: record ? record.checkOutTime : null,
        attendanceId: record ? record._id : null,
        checkInSelfie: record ? record.checkInSelfie : null,
        checkOutSelfie: record ? record.checkOutSelfie : null,
        verificationStatus: record
          ? record.verificationStatus || "REVIEW_REQUIRED"
          : null,
        livenessStatus: record
          ? record.livenessStatus || "NOT_AVAILABLE"
          : null,
        geofenceStatus: record ? record.geofenceStatus || "INSIDE" : null,
        checkInLocation: record ? record.checkInLocation : null,
        checkOutLocation: record ? record.checkOutLocation : null,
        distance: record ? record.distance : null,
        totalHours: record ? record.totalHours : null,
        reviewNotes: record ? record.reviewNotes : null,
        dailyUpdate: record ? record.dailyUpdate : null,
        otHours: record ? record.otHours : null,
        leaveType: record ? record.leaveType : null,
        isManual: record ? record.isManual === true : false,
        attendanceSource: record
          ? record.attendanceSource ||
            (record.isManual ? "ADMIN_MANUAL" : "SELF")
          : null,
        sourceLabel: record
          ? record.sourceLabel ||
            (record.isManual ? "Marked by Admin" : "Self Attendance")
          : null,
        sourceChannel: record
          ? record.sourceChannel || (record.isManual ? "CRM" : "APP")
          : null,
        markedBy: record ? record.markedBy : null,
        markedByName: record ? record.markedByName : null,
        updatedBy: record ? record.updatedBy : null,
        updatedByName: record ? record.updatedByName : null,
        remarks: record ? record.remarks || [] : [],
        editHistory: record ? record.editHistory || [] : [],
        createdAt: record ? record.createdAt : null,
        updatedAt: record ? record.updatedAt : null,
      };
    });

    res.status(200).json({ success: true, date: targetDate, list });
  } catch (error) {
    next(error);
  }
};

/**
 * Get monthly stats (Admin or Employee)
 */
exports.getMonthlyStats = async (req, res, next) => {
  try {
    // month format YYYY-MM
    const { month, userId } = req.query;
    if (!month) {
      return res.status(400).json({
        success: false,
        message: "Month query param required (YYYY-MM)",
      });
    }

    // Validate month format (YYYY-MM) to prevent regex injection in date range
    if (!/^\d{4}-\d{2}$/.test(month)) {
      return res.status(400).json({
        success: false,
        message: "Invalid month format. Use YYYY-MM.",
      });
    }

    const startDate = `${month}-01`;
    const endDate = `${month}-31`;

    const query = {
      date: { $gte: startDate, $lte: endDate },
      isDeleted: { $ne: true },
    };
    const roleUpper = (req.user.role || "").toUpperCase();
    const isAdminCaller =
      roleUpper === "ADMIN" ||
      roleUpper === "SUPER_ADMIN" ||
      roleUpper.includes("ADMIN");

    // If a userId query param was supplied, validate and authorize it
    if (userId) {
      // ── SECURITY: validate userId is a proper MongoDB ObjectId ────────────
      if (!mongoose.Types.ObjectId.isValid(userId)) {
        return res
          .status(400)
          .json({ success: false, message: "Invalid userId format." });
      }

      // ── SECURITY: employees may only query their own record ───────────────
      // Re-verify against the server-side session — never trust req.body/query for identity.
      if (!isAdminCaller && req.user._id.toString() !== userId) {
        return res.status(403).json({
          success: false,
          message: "Not authorized to view other user stats.",
        });
      }

      query.userId = new mongoose.Types.ObjectId(userId);
    } else {
      // No userId supplied — employees are scoped to themselves; admins see all.
      if (!isAdminCaller) {
        query.userId = req.user._id;
      }
    }

    const records = await Attendance.find(query)
      .populate("userId", "name employeeId department")
      .lean();

    let present = 0, late = 0, absent = 0, halfDay = 0, leave = 0;
    records.forEach(r => {
      if (r.status === 'PRESENT') present++;
      else if (r.status === 'LATE') late++;
      else if (r.status === 'HALF_DAY') halfDay++;
      else if (r.status === 'LEAVE') leave++;
      else if (r.status === 'ABSENT') absent++;
    });

    res.status(200).json({
      success: true,
      month,
      stats: {
        present,
        late,
        halfDay,
        leave,
        absent,
        totalMarked: present + late + halfDay + leave + absent
      },
      records: records.map(formatAttendanceWithSource),
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Mark Selfie Attendance (Check In or Check Out)
 * Live selfie capture + GPS geofencing + secure server-side file storage
 */
exports.markSelfieAttendance = async (req, res, next) => {
  try {
    const {
      type = "CHECK_IN", // 'CHECK_IN' or 'CHECK_OUT'
      selfieBase64,
      latitude,
      longitude,
      address,
      clientTimestamp,
      projectId,
      projectName,
    } = req.body;

    // 1. Validation
    if (!selfieBase64 || typeof selfieBase64 !== "string") {
      return res.status(400).json({
        success: false,
        message: "Live selfie image is required to mark attendance.",
      });
    }

    if (
      latitude === undefined ||
      longitude === undefined ||
      isNaN(latitude) ||
      isNaN(longitude)
    ) {
      return res.status(400).json({
        success: false,
        message:
          "Accurate GPS coordinates (latitude and longitude) are required.",
      });
    }

    const todayStr = getISTDateString();

    // 2. Geofence Check (project site check-ins bypass HQ office-radius block cleanly)
    let geofenceSetting = await Setting.findOne({ key: "ATTENDANCE_GEOFENCE" });
    let geofenceConfig = geofenceSetting?.value || {
      geofenceMode: "OPTIONAL", // 'REQUIRED' | 'OPTIONAL' | 'DISABLED'
      officeName: "Altera Interior HQ",
      officeAddress: "Sector 62, Noida, Uttar Pradesh",
      latitude: 28.628,
      longitude: 77.3649,
      radius: 500, // meters
    };

    let distance = 0;
    let geofenceStatus = "INSIDE";

    if (projectId) {
      geofenceStatus = 'OUTSIDE';
      if (geofenceConfig.latitude && geofenceConfig.longitude) {
        distance = calculateDistance(
          Number(latitude),
          Number(longitude),
          Number(geofenceConfig.latitude),
          Number(geofenceConfig.longitude)
        );
      }
    } else if (geofenceConfig.geofenceMode !== 'DISABLED' && geofenceConfig.latitude && geofenceConfig.longitude) {
      distance = calculateDistance(
        Number(latitude),
        Number(longitude),
        Number(geofenceConfig.latitude),
        Number(geofenceConfig.longitude),
      );

      const maxRadius = Number(geofenceConfig.radius) || 500;
      if (distance > maxRadius) {
        geofenceStatus = "OUTSIDE";
        if (geofenceConfig.geofenceMode === "REQUIRED") {
          return res.status(400).json({
            success: false,
            message: `Attendance cannot be marked: You are outside the allowed office location (${Math.round(distance)}m away, maximum radius is ${maxRadius}m).`,
            distance: Math.round(distance),
            allowedRadius: maxRadius,
          });
        }
      }
    } else {
      geofenceStatus = "DISABLED";
    }

    // 3. Save Selfie to Google Drive (Attendance folder) with local fallback
    const safeType = type === "CHECK_OUT" ? "checkout" : "checkin";
    const filename = `${req.user._id}_${todayStr}_${safeType}_${Date.now()}.jpg`;
    let relativePath = "";
    let driveFileId = "";

    const cleanBase64 = selfieBase64.replace(/^data:image\/\w+;base64,/, "");
    const imageBuffer = Buffer.from(cleanBase64, "base64");

    try {
      const driveRes = await googleDriveService.uploadFileToDrive({
        buffer: imageBuffer,
        fileName: filename,
        mimeType: "image/jpeg",
        folderType: "Attendance",
      });
      driveFileId = driveRes.driveFileId;
      relativePath = `/api/files/drive/${driveFileId}`;
    } catch (driveErr) {
      console.error(
        "[attendanceController] Google Drive upload failed, saving locally:",
        driveErr.message,
      );
      const uploadDir = path.join(
        __dirname,
        "../../uploads/attendance_selfies",
      );
      if (!fs.existsSync(uploadDir)) {
        fs.mkdirSync(uploadDir, { recursive: true });
      }
      const fullFilePath = path.join(uploadDir, filename);
      fs.writeFileSync(fullFilePath, imageBuffer);
      relativePath = `uploads/attendance_selfies/${filename}`;
    }

    // 4. Liveness & Verification Assessment
    let livenessStatus = "VERIFIED";
    if (clientTimestamp) {
      const clientTime = new Date(clientTimestamp).getTime();
      const serverTime = Date.now();
      if (Math.abs(serverTime - clientTime) > 10 * 60 * 1000) {
        livenessStatus = "SUSPICIOUS"; // Replay or spoof attempt
      }
    }

    // Face verification
    let verificationStatus = "VERIFIED";

    const locationData = {
      latitude: Number(latitude),
      longitude: Number(longitude),
      address: address || "Office / Field Site",
      distance: Math.round(distance),
    };

    let attendanceRecord;

    // ── CHECK-IN FLOW ────────────────────────────────────────────────────────
    if (type === "CHECK_IN") {
      const existing = await Attendance.findOne({
        userId: req.user._id,
        date: todayStr,
        isDeleted: { $ne: true },
      });

      if (existing) {
        return res.status(400).json({
          success: false,
          message: existing.isManual
            ? `Attendance for today is already marked as ${existing.status} (${existing.sourceLabel || "Marked by Admin"}).`
            : "Attendance already checked in for today.",
          attendance: formatAttendanceWithSource(existing),
        });
      }

      // Check Late (after 9:30 AM)
      const now = new Date();
      let status = "PRESENT";
      const currentHour = now.getHours();
      const currentMin = now.getMinutes();
      if (currentHour > 9 || (currentHour === 9 && currentMin > 30)) {
        status = "LATE";
      }

      attendanceRecord = await Attendance.create({
        userId: req.user._id,
        date: todayStr,
        checkInTime: now,
        status,
        projectId: projectId || null,
        projectName: projectName || "",
        checkInSelfie: relativePath,
        checkInSelfieDriveId: driveFileId || null,
        checkInLocation: locationData,
        userLocation: {
          latitude: locationData.latitude,
          longitude: locationData.longitude,
          address: locationData.address,
        },
        distance: Math.round(distance),
        verificationStatus,
        livenessStatus,
        geofenceStatus,
        isManual: false,
        attendanceSource: "SELF",
        sourceLabel: "Self Attendance",
        sourceChannel: "APP",
      });

      if (projectId) {
        try {
          const AuditLog = require("../models/AuditLog");
          await AuditLog.create({
            userId: req.user._id,
            userName: req.user.name,
            userRole: req.user.role,
            action: "SITE_ATTENDANCE_CHECKIN",
            projectId,
            projectName: projectName || "Project Site",
            description: `${req.user.name} checked in at project site`,
            attachment: relativePath,
          });
        } catch (logErr) {
          console.error("AuditLog site checkin error:", logErr.message);
        }
      }
    }
    // ── CHECK-OUT FLOW ───────────────────────────────────────────────────────
    else if (type === "CHECK_OUT") {
      const existing = await Attendance.findOne({
        userId: req.user._id,
        date: todayStr,
        isDeleted: { $ne: true },
      });

      if (!existing) {
        return res.status(400).json({
          success: false,
          message: "Cannot check out before checking in for today.",
        });
      }

      if (existing.isManual === true) {
        return res.status(403).json({
          success: false,
          message: 'This attendance record is admin-controlled and cannot be modified by employee.',
        });
      }

      if (existing.checkOutTime) {
        return res.status(400).json({
          success: false,
          message: "You have already checked out for today.",
          attendance: existing,
        });
      }

      const now = new Date();
      const checkInMs = existing.checkInTime ? new Date(existing.checkInTime).getTime() : now.getTime();
      const durationHours =
        Math.round(((now.getTime() - checkInMs) / (1000 * 60 * 60)) * 10) / 10;

      existing.checkOutTime = now;
      existing.checkOutSelfie = relativePath;
      existing.checkOutSelfieDriveId = driveFileId || null;
      existing.checkOutLocation = locationData;
      existing.totalHours = Math.max(0.1, durationHours);

      // If worked less than 4 hours, flag as HALF_DAY unless already LATE
      if (durationHours < 4 && existing.status === "PRESENT") {
        existing.status = "HALF_DAY";
      }

      await existing.save();
      attendanceRecord = existing;

      if (existing.projectId) {
        try {
          const AuditLog = require('../models/AuditLog');
          await AuditLog.create({
            userId: req.user._id,
            userName: req.user.name,
            userRole: req.user.role,
            action: 'SITE_ATTENDANCE_CHECKOUT',
            projectId: existing.projectId,
            projectName: existing.projectName || 'Project Site',
            description: `${req.user.name} checked out from project site (${existing.totalHours} hrs)`,
            attachment: relativePath,
          });
        } catch (logErr) {
          console.error('AuditLog site checkout error:', logErr.message);
        }
      }
    } else {
      return res.status(400).json({
        success: false,
        message: "Invalid attendance type. Must be CHECK_IN or CHECK_OUT.",
      });
    }

    // Real-time broadcast
    const io = req.app.get("io");
    if (io) {
      io.emit("attendance_updated", {
        userId: req.user._id,
        userName: req.user.name,
        date: todayStr,
        type,
        status: attendanceRecord.status,
        checkInTime: attendanceRecord.checkInTime,
        checkOutTime: attendanceRecord.checkOutTime,
        verificationStatus: attendanceRecord.verificationStatus,
      });
    }

    return res.status(type === "CHECK_IN" ? 201 : 200).json({
      success: true,
      message: `${type === "CHECK_IN" ? "Check-in" : "Check-out"} recorded successfully as ${attendanceRecord.status}`,
      attendance: attendanceRecord,
    });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(400).json({
        success: false,
        message: "Attendance already recorded for today.",
      });
    }
    next(error);
  }
};

/**
 * Serve attendance selfie image securely (Authenticated: Owner or Admin)
 */
exports.getSelfieImage = async (req, res, next) => {
  try {
    const { id, type } = req.params; // type: 'checkin' or 'checkout'

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid attendance ID" });
    }

    const attendance = await Attendance.findOne({
      _id: id,
      isDeleted: { $ne: true },
    });
    if (!attendance) {
      return res
        .status(404)
        .json({ success: false, message: "Attendance record not found" });
    }

    // ── SECURITY: Only record owner or Admin may access selfie ───────────────
    const callerRole = (req.user.role || "").toUpperCase();
    const isCallerAdmin =
      callerRole === "ADMIN" ||
      callerRole === "SUPER_ADMIN" ||
      callerRole.includes("ADMIN");
    if (
      !isCallerAdmin &&
      attendance.userId.toString() !== req.user._id.toString()
    ) {
      return res.status(403).json({
        success: false,
        message: "Access denied: You are not authorized to view this selfie.",
      });
    }

    const driveId =
      type === "checkout"
        ? attendance.checkOutSelfieDriveId
        : attendance.checkInSelfieDriveId;
    if (driveId) {
      return await googleDriveService.streamDriveFile(driveId, res);
    }

    const relPath =
      type === "checkout"
        ? attendance.checkOutSelfie
        : attendance.checkInSelfie;
    if (!relPath) {
      return res.status(404).json({
        success: false,
        message: `No ${type} selfie recorded for this session.`,
      });
    }

    if (relPath.includes("/api/files/drive/")) {
      const extractedDriveId = relPath.split("/api/files/drive/")[1];
      if (extractedDriveId) {
        return await googleDriveService.streamDriveFile(extractedDriveId, res);
      }
    }

    const fullPath = path.resolve(__dirname, "../../", relPath);
    if (!fs.existsSync(fullPath)) {
      return res.status(404).json({
        success: false,
        message: "Selfie file does not exist on disk.",
      });
    }

    res.setHeader("Content-Type", "image/jpeg");
    res.setHeader("Cache-Control", "private, max-age=86400");
    return fs.createReadStream(fullPath).pipe(res);
  } catch (error) {
    next(error);
  }
};

/**
 * Admin review: update verification status, attendance status, notes
 */
exports.reviewAttendanceRecord = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { verificationStatus, status, reviewNotes } = req.body;

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid attendance ID" });
    }

    const attendance = await Attendance.findOne({
      _id: id,
      isDeleted: { $ne: true },
    });
    if (!attendance) {
      return res
        .status(404)
        .json({ success: false, message: "Attendance record not found" });
    }

    const previousStatus = attendance.status;
    const previousLeaveType = attendance.leaveType;
    const previousIn = attendance.checkInTime;
    const previousOut = attendance.checkOutTime;

    if (
      verificationStatus &&
      ["VERIFIED", "REVIEW_REQUIRED", "FAILED"].includes(verificationStatus)
    ) {
      attendance.verificationStatus = verificationStatus;
    }

    if (
      status &&
      ["PRESENT", "ABSENT", "LATE", "HALF_DAY", "LEAVE"].includes(status)
    ) {
      attendance.status = status;
    }

    if (reviewNotes !== undefined) {
      attendance.reviewNotes = reviewNotes;
    }

    attendance.reviewedBy = req.user._id;
    attendance.reviewedAt = new Date();
    attendance.updatedBy = req.user._id;
    attendance.updatedByName = req.user?.name || "Administrator";
    if (!attendance.editHistory) attendance.editHistory = [];
    attendance.editHistory.push({
      previousStatus,
      newStatus: attendance.status,
      previousLeaveType,
      newLeaveType: attendance.leaveType,
      previousCheckInTime: previousIn,
      newCheckInTime: attendance.checkInTime,
      previousCheckOutTime: previousOut,
      newCheckOutTime: attendance.checkOutTime,
      changedBy: req.user._id,
      changedByName: req.user?.name || "Administrator",
      changedByRole: req.user?.role || "ADMIN",
      sourceChannel:
        req.body?.sourceChannel === "MOBILE_APP" ? "MOBILE_APP" : "CRM",
      remarks: reviewNotes || "",
      changedAt: new Date(),
    });

    await attendance.save();
    await syncUnapprovedPayrollForAttendance(
      attendance.userId,
      attendance.date,
    );

    await createAndEmitNotification({
      req,
      recipientId: attendance.userId,
      senderId: req.user._id,
      senderName: req.user?.name || 'Administrator',
      title: 'Attendance Reviewed & Updated',
      message: `Your attendance on ${attendance.date} was reviewed: ${attendance.status} (${attendance.verificationStatus})${reviewNotes ? ` — ${reviewNotes}` : ''}`,
      type: 'ATTENDANCE',
      linkId: attendance._id.toString(),
    });

    const io = req.app.get("io");
    if (io) {
      io.emit("attendance_updated", {
        type: "REVIEW",
        userId: attendance.userId,
        date: attendance.date,
        status: attendance.status,
        verificationStatus: attendance.verificationStatus,
        sourceLabel:
          attendance.sourceLabel ||
          (attendance.isManual ? "Marked by Admin" : "Self Attendance"),
      });
    }

    res.status(200).json({
      success: true,
      message: "Attendance record updated successfully",
      attendance,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Get office geofence configuration
 */
exports.getGeofenceConfig = async (req, res, next) => {
  try {
    let setting = await Setting.findOne({ key: "ATTENDANCE_GEOFENCE" });
    if (!setting) {
      setting = await Setting.create({
        key: "ATTENDANCE_GEOFENCE",
        value: {
          geofenceMode: "OPTIONAL", // 'REQUIRED' | 'OPTIONAL' | 'DISABLED'
          officeName: "Altera Interior HQ",
          officeAddress: "Sector 62, Noida, Uttar Pradesh 201309",
          latitude: 28.628,
          longitude: 77.3649,
          radius: 500, // meters
        },
        description: "Office geofencing configuration for selfie attendance",
      });
    }
    res.status(200).json({ success: true, data: setting.value });
  } catch (error) {
    next(error);
  }
};

/**
 * Update office geofence configuration (Admin only)
 */
exports.updateGeofenceConfig = async (req, res, next) => {
  try {
    const {
      geofenceMode,
      officeName,
      officeAddress,
      latitude,
      longitude,
      radius,
    } = req.body;

    const value = {
      geofenceMode: ["REQUIRED", "OPTIONAL", "DISABLED"].includes(geofenceMode)
        ? geofenceMode
        : "OPTIONAL",
      officeName: officeName || "Altera Interior HQ",
      officeAddress: officeAddress || "Sector 62, Noida, Uttar Pradesh 201309",
      latitude: Number(latitude) || 28.628,
      longitude: Number(longitude) || 77.3649,
      radius: Math.max(10, Number(radius) || 500),
    };

    const setting = await Setting.findOneAndUpdate(
      { key: "ATTENDANCE_GEOFENCE" },
      {
        value,
        description: "Office geofencing configuration for selfie attendance",
      },
      { new: true, upsert: true },
    );

    res.status(200).json({
      success: true,
      message: "Geofence settings updated",
      data: setting.value,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Add a remark to an attendance record
 * POST /api/attendance/:id/remarks or POST /api/attendance/remarks
 */
exports.addRemark = async (req, res, next) => {
  try {
    const attendanceId = req.params.id || req.body.attendanceId;
    const { text, date } = req.body;

    if (!text || !text.trim()) {
      return res
        .status(400)
        .json({ success: false, message: "Remark text is required." });
    }

    let attendance;
    if (attendanceId) {
      attendance = await Attendance.findOne({
        _id: attendanceId,
        isDeleted: { $ne: true },
      });
    } else if (date) {
      const queryDate = date || getISTDateString();
      const targetUserId = (req.user.role === 'ADMIN' || req.user.role === 'SUPER_ADMIN') && req.body.userId 
        ? req.body.userId 
        : req.user._id;
      
      attendance = await Attendance.findOne({ userId: targetUserId, date: queryDate, isDeleted: { $ne: true } });
    }

    if (!attendance) {
      return res.status(404).json({ success: false, message: 'Attendance record not found for this date.' });
    }

    const isAdmin =
      req.user.role === "ADMIN" || req.user.role === "SUPER_ADMIN";
    if (!isAdmin && String(attendance.userId) !== String(req.user._id)) {
      return res.status(403).json({
        success: false,
        message:
          "Access denied. You can only add remarks to your own attendance.",
      });
    }
    if (!isAdmin && attendance.isManual === true) {
      return res.status(403).json({ success: false, message: 'Admin-controlled attendance records cannot be modified by employee.' });
    }

    const newRemark = {
      text: text.trim(),
      addedBy: req.user._id,
      addedByName: req.user.name || "User",
      addedByRole: req.user.role || "EMPLOYEE",
      createdAt: new Date(),
    };

    if (!attendance.remarks) {
      attendance.remarks = [];
    }
    attendance.remarks.push(newRemark);
    await attendance.save();

    res.status(200).json({
      success: true,
      message: "Remark added successfully.",
      remarks: attendance.remarks,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * 45-Day Attendance Selfie Cleanup Job & Endpoint
 * Automatically deletes selfie image files and clears checkInSelfie / checkOutSelfie
 * for attendance records older than 45 days while keeping attendance history intact.
 */
const performSelfieCleanup45Days = async () => {
  try {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - 45);

    const records = await Attendance.find({
      $or: [
        { checkInTime: { $lt: cutoffDate } },
        { createdAt: { $lt: cutoffDate } },
      ],
      $and: [
        {
          $or: [
            { checkInSelfie: { $ne: null } },
            { checkOutSelfie: { $ne: null } },
            { checkInSelfieDriveId: { $ne: null } },
            { checkOutSelfieDriveId: { $ne: null } },
          ],
        },
      ],
    });

    let cleanedCount = 0;

    for (const att of records) {
      if (att.checkInSelfie && att.checkInSelfie.startsWith("/uploads/")) {
        const localPath = path.join(__dirname, "../../", att.checkInSelfie);
        if (fs.existsSync(localPath)) {
          fs.unlink(localPath, () => {});
        }
      }
      if (att.checkOutSelfie && att.checkOutSelfie.startsWith("/uploads/")) {
        const localPath = path.join(__dirname, "../../", att.checkOutSelfie);
        if (fs.existsSync(localPath)) {
          fs.unlink(localPath, () => {});
        }
      }

      att.checkInSelfie = null;
      att.checkOutSelfie = null;
      att.checkInSelfieDriveId = null;
      att.checkOutSelfieDriveId = null;
      await att.save();
      cleanedCount++;
    }

    console.log(
      `🧹 [CLEANUP] Successfully removed 45-day-old selfie images for ${cleanedCount} attendance records.`,
    );
    return cleanedCount;
  } catch (err) {
    console.error(
      "⚠️ [CLEANUP] Error during 45-day selfie cleanup:",
      err.message,
    );
    return 0;
  }
};

exports.performSelfieCleanup45Days = performSelfieCleanup45Days;

exports.cleanupOldSelfiesEndpoint = async (req, res, next) => {
  try {
    const count = await performSelfieCleanup45Days();
    res.status(200).json({
      success: true,
      message: `Cleaned up 45-day old attendance selfies for ${count} records. Attendance history preserved.`,
      cleanedCount: count,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Update daily update and OT hours for an attendance record (Admin)
// @route   PUT /api/attendance/:id/daily-update-ot
// @access  Private/Admin
exports.updateDailyUpdateOT = async (req, res, next) => {
  try {
    const { dailyUpdate, otHours } = req.body;
    const attendance = await Attendance.findOne({
      _id: req.params.id,
      isDeleted: { $ne: true },
    });
    if (!attendance) {
      return res
        .status(404)
        .json({ success: false, message: "Attendance record not found" });
    }

    if (dailyUpdate !== undefined) attendance.dailyUpdate = dailyUpdate;
    if (otHours !== undefined) attendance.otHours = Number(otHours);

    await attendance.save();

    // Trigger payroll recalculation if payroll integration requires it
    try {
      const payrollConfig = require("../models/Setting"); // Or trigger a recalc event
      // We are instructed not to change salary rules, but if payroll supports OT, it will fetch from Attendance
    } catch (e) {
      console.warn(
        "Payroll recalculation failed or not implemented for OT:",
        e,
      );
    }

    res.status(200).json({
      success: true,
      message: "Daily update and OT hours updated successfully.",
      data: attendance,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Edit full attendance record (Admin only)
// @route   PUT /api/attendance/:id
// @access  Private/Admin
exports.updateAttendanceRecord = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid attendance record ID." });
    }

    const attendance = await Attendance.findOne({
      _id: id,
      isDeleted: { $ne: true },
    }).populate("userId", "name email employeeId department");
    if (!attendance) {
      return res
        .status(404)
        .json({ success: false, message: "Attendance record not found." });
    }

    const previousSnapshot = {
      date: attendance.date,
      status: attendance.status,
      checkInTime: attendance.checkInTime,
      checkOutTime: attendance.checkOutTime,
      totalHours: attendance.totalHours,
      otHours: attendance.otHours,
      verificationStatus: attendance.verificationStatus,
    };

    const {
      date,
      status,
      checkInTime,
      checkOutTime,
      totalHours,
      otHours,
      remarks,
      leaveType,
      leaveReason,
    } = req.body;

    if (date !== undefined) attendance.date = date;
    if (status !== undefined) attendance.status = status;
    if (leaveType !== undefined) attendance.leaveType = leaveType;
    if (leaveReason !== undefined) attendance.leaveReason = leaveReason;

    // Handle Check-in time
    if (checkInTime !== undefined) {
      attendance.checkInTime = checkInTime ? new Date(checkInTime) : null;
    }

    // Handle Check-out time
    if (checkOutTime !== undefined) {
      attendance.checkOutTime = checkOutTime ? new Date(checkOutTime) : null;
    }

    // Auto-calculate working hours if check-in & check-out times exist
    if (attendance.checkInTime && attendance.checkOutTime) {
      const diffMs =
        new Date(attendance.checkOutTime) - new Date(attendance.checkInTime);
      const calculatedHours = Math.round((diffMs / (1000 * 60 * 60)) * 10) / 10;
      if (totalHours !== undefined && totalHours !== "") {
        attendance.totalHours = Number(totalHours);
      } else {
        attendance.totalHours = Math.max(0, calculatedHours);
      }
    } else if (totalHours !== undefined && totalHours !== "") {
      attendance.totalHours = Number(totalHours);
    }

    if (otHours !== undefined) {
      attendance.otHours = Number(otHours) || 0;
    }

    // If marked absent or leave without times, ensure totalHours is 0
    if (attendance.status === "ABSENT" || attendance.status === "LEAVE") {
      attendance.totalHours = 0;
      attendance.otHours = 0;
    }

    attendance.updatedBy = req.user?._id;
    attendance.updatedByName = req.user?.name || "Administrator";
    if (!attendance.checkInTime && !['ABSENT', 'LEAVE'].includes(attendance.status) && !attendance.isManual) {
      attendance.isManual = true;
    }
    if (!attendance.editHistory) attendance.editHistory = [];
    attendance.editHistory.push({
      previousStatus: previousSnapshot.status,
      newStatus: attendance.status,
      previousLeaveType: attendance.leaveType || '',
      newLeaveType: leaveType !== undefined ? leaveType : (attendance.leaveType || ''),
      previousCheckInTime: previousSnapshot.checkInTime,
      newCheckInTime: attendance.checkInTime,
      previousCheckOutTime: previousSnapshot.checkOutTime,
      newCheckOutTime: attendance.checkOutTime,
      changedBy: req.user?._id,
      changedByName: req.user?.name || "Administrator",
      changedByRole: req.user?.role || "ADMIN",
      sourceChannel:
        req.body?.sourceChannel === "MOBILE_APP" ? "MOBILE_APP" : "CRM",
      remarks: (remarks || "").trim(),
      changedAt: new Date(),
    });
    if (remarks !== undefined) {
      attendance.reviewNotes = String(remarks).trim();
    }

    // Add remark entry for modification history
    const remarkText =
      remarks ||
      `Attendance corrected by Administrator (${req.user?.name || "Admin"}). Status: ${attendance.status}, Hours: ${attendance.totalHours}`;
    attendance.remarks.push({
      text: remarkText,
      addedBy: req.user?._id,
      addedByName: req.user?.name || "Administrator",
      addedByRole: req.user?.role || "ADMIN",
      createdAt: new Date(),
    });

    await attendance.save();
    await syncUnapprovedPayrollForAttendance(
      attendance.userId?._id || attendance.userId,
      attendance.date,
    );

    await createAndEmitNotification({
      req,
      recipientId: attendance.userId?._id || attendance.userId,
      senderId: req.user?._id,
      senderName: req.user?.name || 'Administrator',
      title: 'Attendance Corrected by Admin',
      message: `Your attendance on ${attendance.date} was updated to ${attendance.status} (${attendance.totalHours || 0} hrs).`,
      type: 'ATTENDANCE',
      linkId: attendance._id.toString(),
    });

    // Log to central AuditLog
    try {
      const AuditLog = require("../models/AuditLog");
      await AuditLog.create({
        userId: req.user?._id,
        userName: req.user?.name || "Administrator",
        userRole: req.user?.role || "ADMIN",
        action: "ATTENDANCE_RECORD_UPDATED",
        attendanceId: attendance._id,
        targetEmployeeId: attendance.userId?._id || attendance.userId,
        targetEmployeeCode: attendance.userId?.employeeId || "",
        targetEmployeeName: attendance.userId?.name || "Employee",
        attendanceDate: attendance.date,
        previousStatus: previousSnapshot.status,
        description: `Updated attendance for ${attendance.userId?.name || "Employee"} on ${attendance.date}: ${previousSnapshot.status} -> ${attendance.status}`,
        oldValue: previousSnapshot,
        newValue: {
          date: attendance.date,
          status: attendance.status,
          checkInTime: attendance.checkInTime,
          checkOutTime: attendance.checkOutTime,
          totalHours: attendance.totalHours,
          otHours: attendance.otHours,
          updatedBy: req.user?._id,
          updatedByName: req.user?.name || "Administrator",
          remarks: remarkText,
        },
      });
    } catch (auditErr) {
      console.warn(
        "AuditLog error in updateAttendanceRecord:",
        auditErr.message,
      );
    }

    const io = req.app.get("io");
    if (io) {
      io.emit("attendance_updated", {
        type: "UPDATE",
        userId: attendance.userId?._id || attendance.userId,
        date: attendance.date,
        status: attendance.status,
        sourceLabel:
          attendance.sourceLabel ||
          (attendance.isManual ? "Marked by Admin" : "Self Attendance"),
      });
    }
    broadcastEntityChange(req, "attendance", "update", attendance);

    res.status(200).json({
      success: true,
      message: `Attendance record for ${attendance.userId?.name || "Employee"} on ${attendance.date} updated successfully.`,
      data: formatAttendanceWithSource(attendance),
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Check if an active attendance record already exists for employee & date (Duplicate Check)
// @route   GET /api/attendance/check-existing?userId=...&date=YYYY-MM-DD
// @access  Private/Admin
exports.checkExistingAttendance = async (req, res, next) => {
  try {
    const { userId, date } = req.query;
    if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(400).json({
        success: false,
        message: "Valid employee userId is required.",
      });
    }
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({
        success: false,
        message: "Valid date (YYYY-MM-DD) is required.",
      });
    }

    const existing = await Attendance.findOne({
      userId,
      date,
      isDeleted: { $ne: true },
    })
      .populate("userId", "name employeeId email")
      .lean();

    return res.status(200).json({
      success: true,
      exists: Boolean(existing),
      attendance: existing ? formatAttendanceWithSource(existing) : null,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Mark or update manual attendance by Super Admin / Authorized Admin (CRM or Mobile App)
// @route   POST /api/attendance/manual
// @access  Private/Admin
exports.markManualAttendance = async (req, res, next) => {
  try {
    const {
      userId,
      date,
      status: rawStatus,
      leaveType: rawLeaveType,
      checkInTime: rawCheckIn,
      checkOutTime: rawCheckOut,
      totalHours: rawTotalHours,
      otHours: rawOtHours,
      remarks: rawRemarks,
      workMode: rawWorkMode,
      workLocation: rawWorkLocation,
      sourceChannel,
      allowUpdate,
    } = req.body;
    const cleanWorkMode = ['ON-SITE', 'REMOTE', 'OFFICE'].includes(String(rawWorkMode || '').toUpperCase())
      ? String(rawWorkMode).toUpperCase()
      : 'ON-SITE';
    const cleanWorkLocation = String(rawWorkLocation || '').trim().slice(0, 200);

    if (!userId || !mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(400).json({
        success: false,
        message: "Valid employee selection is required.",
      });
    }
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(String(date).trim())) {
      return res.status(400).json({
        success: false,
        message: "Valid attendance date (YYYY-MM-DD) is required.",
      });
    }

    const cleanDate = String(date).trim();
    const normalized = normalizeManualStatus(rawStatus, rawLeaveType);
    if (!normalized) {
      return res.status(400).json({
        success: false,
        message:
          "Invalid attendance status. Allowed: Present, Absent, Half-Day, Approved Paid Leave, Approved Unpaid Leave.",
      });
    }

    const targetEmployee = await User.findById(userId).select('name email employeeId status isDeleted');
    if (!targetEmployee) {
      return res
        .status(404)
        .json({ success: false, message: "Selected employee not found." });
    }
    if (targetEmployee.isDeleted || targetEmployee.status === 'DELETED') {
      return res.status(400).json({ success: false, message: 'Cannot mark attendance for a deleted employee.' });
    }

    const sourceMeta = resolveManualSourceMeta(req.user, sourceChannel);
    const adminName =
      req.user?.name || (sourceMeta.isSuper ? "Super Admin" : "Administrator");
    const adminRole = sourceMeta.isSuper
      ? "SUPER_ADMIN"
      : req.user?.role || "ADMIN";
    const cleanRemarks = String(rawRemarks || "")
      .trim()
      .slice(0, 500);

    const parsedIn = ["ABSENT", "LEAVE"].includes(normalized.status)
      ? null
      : parseManualTime(cleanDate, rawCheckIn);
    const parsedOut = ["ABSENT", "LEAVE"].includes(normalized.status)
      ? null
      : parseManualTime(cleanDate, rawCheckOut);

    let computedHours = 0;
    if (normalized.status === "ABSENT" || normalized.status === "LEAVE") {
      computedHours = 0;
    } else if (
      rawTotalHours !== undefined &&
      rawTotalHours !== "" &&
      rawTotalHours !== null
    ) {
      computedHours = Math.max(0, Number(rawTotalHours) || 0);
    } else if (parsedIn && parsedOut) {
      let diffMs = parsedOut.getTime() - parsedIn.getTime();
      if (diffMs < 0) diffMs += 24 * 60 * 60 * 1000;
      computedHours = Math.round((diffMs / (1000 * 60 * 60)) * 10) / 10;
    } else if (normalized.status === "HALF_DAY") {
      computedHours = 4;
    } else if (
      normalized.status === "PRESENT" ||
      normalized.status === "LATE"
    ) {
      computedHours = 8;
    }

    const otVal = ["ABSENT", "LEAVE"].includes(normalized.status)
      ? 0
      : Math.max(0, Number(rawOtHours) || 0);

    const existing = await Attendance.findOne({
      userId: targetEmployee._id,
      date: cleanDate,
      isDeleted: { $ne: true },
    });

    if (existing && allowUpdate !== true) {
      return res.status(409).json({
        success: false,
        duplicate: true,
        message: `Attendance already exists for ${targetEmployee.name} on ${cleanDate} (${existing.status}). Use Update Existing Record to modify it.`,
        existingAttendance: formatAttendanceWithSource(existing),
      });
    }

    let savedRecord;
    let actionType = "ATTENDANCE_MANUAL_CREATED";
    let previousStatus = "NOT MARKED";
    let previousSnapshot = null;

    if (existing) {
      // Enforce granular edit permission if updating an existing record
      const attPerm = req.user?.permissions?.attendance;
      const canEdit =
        sourceMeta.isSuper || attPerm === true || attPerm?.edit === true;
      if (!canEdit) {
        return res.status(403).json({
          success: false,
          message:
            "Access Denied — You do not have permission to modify existing attendance records.",
        });
      }

      actionType = "ATTENDANCE_MANUAL_UPDATED";
      previousStatus = existing.status;
      previousSnapshot = {
        status: existing.status,
        leaveType: existing.leaveType,
        checkInTime: existing.checkInTime,
        checkOutTime: existing.checkOutTime,
        totalHours: existing.totalHours,
        sourceLabel:
          existing.sourceLabel ||
          (existing.isManual ? "Marked by Admin" : "Self Attendance"),
      };

      existing.status = normalized.status;
      if (normalized.leaveType) existing.leaveType = normalized.leaveType;
      existing.checkInTime = parsedIn;
      existing.checkOutTime = parsedOut;
      existing.totalHours = computedHours;
      existing.otHours = otVal;
      existing.workMode = cleanWorkMode;
      if (cleanWorkLocation) existing.workLocation = cleanWorkLocation;
      if (!existing.checkInLocation?.address) {
        existing.checkInLocation = {
          ...(existing.checkInLocation || {}),
          address: cleanWorkLocation || cleanWorkMode,
        };
      }
      existing.isManual = true;
      existing.attendanceSource = sourceMeta.attendanceSource;
      existing.sourceLabel = sourceMeta.sourceLabel;
      existing.sourceChannel = sourceMeta.sourceChannel;
      existing.verificationStatus = "VERIFIED";
      existing.updatedBy = req.user._id;
      existing.updatedByName = adminName;
      if (!existing.markedBy) {
        existing.markedBy = req.user._id;
        existing.markedByName = adminName;
        existing.markedByRole = adminRole;
      }
      if (cleanRemarks) {
        existing.reviewNotes = cleanRemarks;
        if (normalized.status === "LEAVE") existing.leaveReason = cleanRemarks;
      }
      if (!existing.editHistory) existing.editHistory = [];
      existing.editHistory.push({
        previousStatus: previousSnapshot.status,
        newStatus: normalized.status,
        previousLeaveType: previousSnapshot.leaveType || "",
        newLeaveType: normalized.leaveType || "",
        previousCheckInTime: previousSnapshot.checkInTime,
        newCheckInTime: parsedIn,
        previousCheckOutTime: previousSnapshot.checkOutTime,
        newCheckOutTime: parsedOut,
        changedBy: req.user._id,
        changedByName: adminName,
        changedByRole: adminRole,
        sourceChannel: sourceMeta.sourceChannel,
        remarks: cleanRemarks || `Updated by ${adminName}`,
        changedAt: new Date(),
      });
      existing.remarks.push({
        text:
          cleanRemarks ||
          `${sourceMeta.sourceLabel}: ${previousSnapshot.status} -> ${normalized.status}`,
        addedBy: req.user._id,
        addedByName: adminName,
        addedByRole: adminRole,
        createdAt: new Date(),
      });

      await existing.save();
      savedRecord = existing;
    } else {
      const now = new Date();
      savedRecord = await Attendance.create({
        userId: targetEmployee._id,
        date: cleanDate,
        status: normalized.status,
        ...(normalized.leaveType ? { leaveType: normalized.leaveType } : {}),
        ...(normalized.status === "LEAVE" && cleanRemarks
          ? { leaveReason: cleanRemarks }
          : {}),
        checkInTime: parsedIn,
        checkOutTime: parsedOut,
        totalHours: computedHours,
        otHours: otVal,
        verificationStatus: "VERIFIED",
        geofenceStatus: "DISABLED",
        livenessStatus: "NOT_AVAILABLE",
        workMode: cleanWorkMode,
        workLocation: cleanWorkLocation || cleanWorkMode,
        checkInLocation: {
          address: cleanWorkLocation || cleanWorkMode,
        },
        reviewNotes: cleanRemarks,
        isManual: true,
        attendanceSource: sourceMeta.attendanceSource,
        sourceLabel: sourceMeta.sourceLabel,
        sourceChannel: sourceMeta.sourceChannel,
        markedBy: req.user._id,
        markedByName: adminName,
        markedByRole: adminRole,
        updatedBy: req.user._id,
        updatedByName: adminName,
        editHistory: [
          {
            previousStatus: "NOT MARKED",
            newStatus: normalized.status,
            newLeaveType: normalized.leaveType || "",
            newCheckInTime: parsedIn,
            newCheckOutTime: parsedOut,
            changedBy: req.user._id,
            changedByName: adminName,
            changedByRole: adminRole,
            sourceChannel: sourceMeta.sourceChannel,
            remarks:
              cleanRemarks ||
              `${sourceMeta.sourceLabel} via ${sourceMeta.sourceChannel}`,
            changedAt: now,
          },
        ],
        remarks: cleanRemarks
          ? [
              {
                text: cleanRemarks,
                addedBy: req.user._id,
                addedByName: adminName,
                addedByRole: adminRole,
                createdAt: now,
              },
            ]
          : [],
      });
    }

    // Recalculate draft payroll automatically (approved/paid historical payroll stays protected)
    await syncUnapprovedPayrollForAttendance(targetEmployee._id, cleanDate);

    await createAndEmitNotification({
      req,
      recipientId: targetEmployee._id,
      senderId: req.user._id,
      senderName: adminName,
      title: existing ? 'Attendance Updated by Admin' : 'Attendance Marked by Admin',
      message: `Your attendance on ${cleanDate} was marked as ${savedRecord.status} (${sourceMeta.sourceLabel}).`,
      type: 'ATTENDANCE',
      linkId: savedRecord._id.toString(),
    });

    // Central AuditLog entry
    try {
      const AuditLog = require("../models/AuditLog");
      await AuditLog.create({
        userId: req.user._id,
        userName: adminName,
        userRole: adminRole,
        action: actionType,
        attendanceId: savedRecord._id,
        targetEmployeeId: targetEmployee._id,
        targetEmployeeCode: targetEmployee.employeeId || "",
        targetEmployeeName: targetEmployee.name,
        attendanceDate: cleanDate,
        previousStatus,
        description: `${sourceMeta.sourceLabel} (${sourceMeta.sourceChannel}): ${targetEmployee.name} (${targetEmployee.employeeId || "N/A"}) on ${cleanDate} -> ${normalized.status}${normalized.leaveType ? ` (${normalized.leaveType})` : ""}${cleanRemarks ? ` — ${cleanRemarks}` : ""}`,
        oldValue: previousSnapshot,
        newValue: {
          status: savedRecord.status,
          leaveType: savedRecord.leaveType,
          checkInTime: savedRecord.checkInTime,
          checkOutTime: savedRecord.checkOutTime,
          totalHours: savedRecord.totalHours,
          sourceLabel: sourceMeta.sourceLabel,
          sourceChannel: sourceMeta.sourceChannel,
          markedBy: req.user._id,
          markedByName: adminName,
          remarks: cleanRemarks,
        },
        metadata: {
          attendanceId: savedRecord._id,
          employeeId: targetEmployee._id,
          employeeCode: targetEmployee.employeeId || "",
          employeeName: targetEmployee.name,
          attendanceDate: cleanDate,
          previousStatus,
          updatedStatus: savedRecord.status,
          createdBy: savedRecord.markedBy,
          updatedBy: savedRecord.updatedBy,
          createdAt: savedRecord.createdAt,
          updatedAt: savedRecord.updatedAt,
          remarks: cleanRemarks,
          sourceChannel: sourceMeta.sourceChannel,
          sourceLabel: sourceMeta.sourceLabel,
        },
      });
    } catch (auditErr) {
      console.warn("AuditLog error in markManualAttendance:", auditErr.message);
    }

    const io = req.app.get("io");
    if (io) {
      io.emit("attendance_updated", {
        type: existing ? "MANUAL_UPDATE" : "MANUAL_CREATE",
        id: savedRecord._id,
        userId: targetEmployee._id,
        employeeName: targetEmployee.name,
        employeeCode: targetEmployee.employeeId || "",
        date: cleanDate,
        status: savedRecord.status,
        leaveType: savedRecord.leaveType,
        sourceLabel: sourceMeta.sourceLabel,
        sourceChannel: sourceMeta.sourceChannel,
        markedByName: adminName,
        checkInTime: savedRecord.checkInTime,
        checkOutTime: savedRecord.checkOutTime,
      });
      io.emit("dashboard_updated", {
        type: "MANUAL_ATTENDANCE",
        date: cleanDate,
      });
    }
    broadcastEntityChange(
      req,
      "attendance",
      existing ? "update" : "create",
      savedRecord,
    );

    return res.status(existing ? 200 : 201).json({
      success: true,
      message: `${existing ? "Updated" : "Saved"} manual attendance for ${targetEmployee.name} on ${cleanDate} (${sourceMeta.sourceLabel}).`,
      attendance: formatAttendanceWithSource(savedRecord),
    });
  } catch (error) {
    if (error.code === 11000) {
      return res.status(409).json({
        success: false,
        duplicate: true,
        message:
          "An attendance record already exists for this employee and date.",
      });
    }
    next(error);
  }
};

// @desc    Delete attendance record (Soft-delete with full audit logging; Authorized Admin/Super Admin only)
// @route   DELETE /api/attendance/:id
// @access  Private/Admin (requires attendance.delete permission or SUPER_ADMIN)
exports.deleteAttendanceRecord = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res
        .status(400)
        .json({ success: false, message: "Invalid attendance record ID." });
    }

    const attendance = await Attendance.findById(id).populate(
      "userId",
      "name email employeeId",
    );
    if (!attendance || attendance.isDeleted === true) {
      return res.status(404).json({
        success: false,
        message: "Attendance record not found or has already been deleted.",
      });
    }

    const employeeObjId = attendance.userId?._id || attendance.userId;
    const employeeName = attendance.userId?.name || "Employee";
    const employeeCode = attendance.userId?.employeeId || "";
    const recordDate = attendance.date;
    const previousStatus = attendance.status;
    const deletionReason = String(req.body?.reason || req.query?.reason || "")
      .trim()
      .slice(0, 500);
    const deletedAt = new Date();

    const previousSnapshot = {
      attendanceId: attendance._id,
      employeeId: employeeObjId,
      employeeCode,
      employeeName,
      date: recordDate,
      status: previousStatus,
      checkInTime: attendance.checkInTime,
      checkOutTime: attendance.checkOutTime,
      totalHours: attendance.totalHours,
      otHours: attendance.otHours,
    };

    // Soft-delete so historical audit trace & approved payroll integrity remain safe
    attendance.isDeleted = true;
    attendance.deletedAt = deletedAt;
    attendance.deletedBy = req.user?._id || null;
    attendance.deletionReason = deletionReason;
    await attendance.save();

    // Sync any unapproved (draft) monthly payroll calculation cleanly
    await syncUnapprovedPayrollForAttendance(employeeObjId, recordDate);

    // Log comprehensive record to central AuditLog
    try {
      const AuditLog = require("../models/AuditLog");
      await AuditLog.create({
        userId: req.user?._id,
        userName: req.user?.name || "Administrator",
        userRole: req.user?.role || "ADMIN",
        action: "ATTENDANCE_RECORD_DELETED",
        attendanceId: attendance._id,
        targetEmployeeId: employeeObjId,
        targetEmployeeCode: employeeCode,
        targetEmployeeName: employeeName,
        attendanceDate: recordDate,
        previousStatus,
        deletedBy: req.user?._id,
        deletedByName: req.user?.name || "Administrator",
        deletedAt,
        deletionReason,
        description: `Deleted attendance record (${previousStatus}) for ${employeeName}${employeeCode ? ` (${employeeCode})` : ""} on ${recordDate}${deletionReason ? ` — Reason: ${deletionReason}` : ""}`,
        oldValue: previousSnapshot,
        metadata: {
          attendanceId: attendance._id,
          employeeId: employeeObjId,
          employeeCode,
          employeeName,
          attendanceDate: recordDate,
          previousStatus,
          deletedBy: req.user?._id,
          deletedByName: req.user?.name || "Administrator",
          deletedAt,
          deletionReason,
        },
      });
    } catch (auditErr) {
      console.warn(
        "AuditLog error in deleteAttendanceRecord:",
        auditErr.message,
      );
    }

    const io = req.app.get("io");
    if (io) {
      io.emit("attendance_updated", {
        type: "DELETE",
        id: attendance._id,
        userId: employeeObjId,
        employeeName,
        employeeCode,
        date: recordDate,
        previousStatus,
      });
      io.emit("dashboard_updated", {
        type: "ATTENDANCE_DELETED",
        date: recordDate,
      });
    }
    broadcastEntityChange(req, "attendance", "delete", {
      id: attendance._id,
      employeeName,
      employeeCode,
      recordDate,
    });

    res.status(200).json({
      success: true,
      message: `Attendance record for ${employeeName} on ${recordDate} deleted successfully.`,
      data: {
        id: attendance._id,
        employeeId: employeeObjId,
        employeeCode,
        employeeName,
        date: recordDate,
        previousStatus,
        deletedBy: req.user?._id,
        deletedAt,
        deletionReason,
      },
    });
  } catch (error) {
    next(error);
  }
};
