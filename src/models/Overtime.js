const mongoose = require('mongoose');

const OvertimeSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    employeeName: {
      type: String,
      default: '',
      trim: true,
    },
    employeeIdCode: {
      type: String,
      default: '',
      trim: true,
    },
    date: {
      type: String,
      required: true, // YYYY-MM-DD
      index: true,
    },
    attendanceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Attendance',
    },
    shiftEndTime: {
      type: String,
      default: '18:00',
    },
    actualCheckOutTime: {
      type: String,
      default: '',
    },
    hours: {
      type: Number,
      required: true,
      min: [0, 'Overtime hours cannot be negative'],
    },
    hourlyRate: {
      type: Number,
      default: 0,
      min: 0,
    },
    multiplier: {
      type: Number,
      enum: [1, 1.5, 2],
      default: 1.5,
    },
    amount: {
      type: Number,
      default: 0,
      min: 0,
    },
    status: {
      type: String,
      enum: ['PENDING', 'APPROVED', 'REJECTED'],
      default: 'PENDING',
      index: true,
    },
    reason: {
      type: String,
      default: '',
      trim: true,
    },
    isManualAdjustment: {
      type: Boolean,
      default: false,
    },
    approvedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
    approvedByName: {
      type: String,
      default: '',
    },
    approvedAt: {
      type: Date,
    },
    rejectionReason: {
      type: String,
      default: '',
    },
  },
  { timestamps: true }
);

OvertimeSchema.index({ userId: 1, date: 1 }, { unique: true });

module.exports = mongoose.model('Overtime', OvertimeSchema);
