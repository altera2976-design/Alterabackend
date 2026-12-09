const mongoose = require('mongoose');

const AttendanceSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    date: {
      // YYYY-MM-DD format for easy querying
      type: String,
      required: true,
    },
    checkInTime: {
      type: Date,
      required: function () {
        return !this.isManual && this.status !== 'LEAVE' && this.status !== 'ABSENT';
      },
    },
    checkOutTime: {
      type: Date,
    },
    status: {
      type: String,
      enum: ['PRESENT', 'ABSENT', 'LATE', 'HALF_DAY', 'LEAVE'],
      default: 'PRESENT',
    },
    locationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Location',
    },
    distance: {
      type: Number, // Distance from the location in meters
    },
    sessionToken: {
      type: String, // Store the JTI or QR token to prevent reuse or track it
    },
    // Keeping this for backwards compatibility with old records
    qrId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'AttendanceQr',
    },
    userLocation: {
      latitude: Number,
      longitude: Number,
      address: String,
    },
    // ── Project Site Attendance Link ─────────────────────────────────────────
    projectId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Project',
    },
    projectName: {
      type: String,
      default: '',
    },
    // ── Geofence Data ──────────────────────────────────────────────────────────
    checkInSelfie: {
      type: String, // Drive proxy URL or relative storage path
    },
    checkInSelfieDriveId: {
      type: String,
    },
    checkOutSelfie: {
      type: String,
    },
    checkOutSelfieDriveId: {
      type: String,
    },
    checkInLocation: {
      latitude: Number,
      longitude: Number,
      address: String,
      distance: Number, // Distance from office in meters
    },
    checkOutLocation: {
      latitude: Number,
      longitude: Number,
      address: String,
      distance: Number,
    },
    verificationStatus: {
      type: String,
      enum: ['VERIFIED', 'REVIEW_REQUIRED', 'FAILED'],
      default: 'REVIEW_REQUIRED',
    },
    livenessStatus: {
      type: String,
      enum: ['VERIFIED', 'NOT_AVAILABLE', 'SUSPICIOUS'],
      default: 'NOT_AVAILABLE',
    },
    geofenceStatus: {
      type: String,
      enum: ['INSIDE', 'OUTSIDE', 'DISABLED'],
      default: 'INSIDE',
    },
    workMode: {
      type: String,
      enum: ['ON-SITE', 'REMOTE', 'OFFICE'],
      default: 'ON-SITE',
    },
    workLocation: {
      type: String,
      default: '',
    },
    totalHours: {
      type: Number,
      default: 0,
    },
    leaveType: {
      type: String,
      enum: [
        'PAID', 'UNPAID', 'CASUAL', 'SICK', 'ANNUAL', 'MATERNITY', 'PATERNITY',
        'Casual Leave (CL)', 'Sick Leave (SL)', 'Privilege / Earned Leave (PL)', 'Unpaid Leave (LWP)', 'Compensatory Off (CO)'
      ],
      default: 'PAID',
    },
    leaveReason: {
      type: String,
      default: '',
    },
    reviewNotes: {
      type: String,
      default: '',
    },
    reviewedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
    reviewedAt: {
      type: Date,
    },
    remarks: [
      {
        text: { type: String, required: true },
        addedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
        addedByName: { type: String, default: '' },
        addedByRole: { type: String, default: 'EMPLOYEE' },
        createdAt: { type: Date, default: Date.now },
      },
    ],
    dailyUpdate: {
      type: String,
      default: '',
    },
    otHours: {
      type: Number,
      default: 0,
    },
    // ── Manual Attendance & Source Tracking ──────────────────────────────────
    isManual: {
      type: Boolean,
      default: false,
      index: true,
    },
    attendanceSource: {
      type: String,
      enum: ['SELF', 'ADMIN_MANUAL', 'SUPER_ADMIN_MANUAL'],
      default: 'SELF',
    },
    sourceLabel: {
      type: String,
      enum: ['Self Attendance', 'Marked by Admin', 'Marked by Super Admin'],
      default: 'Self Attendance',
    },
    sourceChannel: {
      type: String,
      enum: ['APP', 'CRM', 'MOBILE_APP'],
      default: 'APP',
    },
    markedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    markedByName: {
      type: String,
      default: '',
    },
    markedByRole: {
      type: String,
      default: '',
    },
    updatedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    updatedByName: {
      type: String,
      default: '',
    },
    editHistory: [
      {
        previousStatus: { type: String, default: '' },
        newStatus: { type: String, default: '' },
        previousLeaveType: { type: String, default: '' },
        newLeaveType: { type: String, default: '' },
        previousCheckInTime: { type: Date, default: null },
        newCheckInTime: { type: Date, default: null },
        previousCheckOutTime: { type: Date, default: null },
        newCheckOutTime: { type: Date, default: null },
        changedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
        changedByName: { type: String, default: '' },
        changedByRole: { type: String, default: '' },
        sourceChannel: { type: String, default: 'CRM' },
        remarks: { type: String, default: '' },
        changedAt: { type: Date, default: Date.now },
      },
    ],
    // ── Soft-Delete Audit Metadata ────────────────────────────────────────────
    isDeleted: {
      type: Boolean,
      default: false,
      index: true,
    },
    deletedAt: {
      type: Date,
      default: null,
    },
    deletedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    deletionReason: {
      type: String,
      default: '',
    },
  },
  {
    timestamps: true,
  }
);

// Normalize leaveType before validation
AttendanceSchema.pre('validate', function (next) {
  if (this.leaveType && typeof this.leaveType === 'string') {
    const raw = this.leaveType.trim();
    if (raw.includes('Casual') || raw.toUpperCase() === 'CASUAL') this.leaveType = 'CASUAL';
    else if (raw.includes('Sick') || raw.toUpperCase() === 'SICK') this.leaveType = 'SICK';
    else if (raw.includes('Privilege') || raw.includes('Earned') || raw.toUpperCase() === 'ANNUAL') this.leaveType = 'ANNUAL';
    else if (raw.includes('Unpaid') || raw.includes('LWP') || raw.toUpperCase() === 'UNPAID') this.leaveType = 'UNPAID';
    else if (raw.includes('Compensatory') || raw.toUpperCase() === 'PAID') this.leaveType = 'PAID';
  }
  if (typeof next === 'function') next();
});

// A user can only have one active (non-deleted) attendance record per day
AttendanceSchema.index(
  { userId: 1, date: 1 },
  { unique: true, partialFilterExpression: { isDeleted: false } }
);
AttendanceSchema.index({ date: 1, isDeleted: 1 });
AttendanceSchema.index({ status: 1, date: 1, isDeleted: 1 });

module.exports = mongoose.model('Attendance', AttendanceSchema);
