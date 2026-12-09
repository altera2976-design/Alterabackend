const mongoose = require("mongoose");
const bcrypt = require("bcryptjs");

const UserSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: [true, "Name is required"],
      trim: true,
    },
    email: {
      type: String,
      required: [true, "Email is required"],
      unique: true,
      lowercase: true,
      trim: true,
      match: [/^\S+@\S+\.\S+$/, "Please provide a valid email"],
    },
    phone: {
      type: String,
      trim: true,
      default: "",
    },
    password: {
      type: String,
      required: [true, "Password is required"],
      minlength: [6, "Password must be at least 6 characters"],
      select: false,
    },
    role: {
      type: String,
      enum: [
        "SUPER_ADMIN",
        "ADMIN",
        "SALES",
        "MANAGER",
        "DESIGNER",
        "PROJECT_MANAGER",
        "EMPLOYEE",
      ],
      default: "EMPLOYEE",
    },
    employeeId: {
      type: String,
      unique: true,
      sparse: true, // allows multiple nulls
    },
    googleId: {
      type: String,
      sparse: true,
      unique: true,
    },
    authProvider: {
      type: String,
      enum: ["LOCAL", "GOOGLE"],
      default: "LOCAL",
    },
    avatar: {
      type: String,
      default: "",
    },
    department: {
      type: String,
      trim: true,
      default: "",
    },
    designation: {
      type: String,
      trim: true,
      default: "",
    },
    joiningDate: {
      type: Date,
      default: Date.now,
    },
    salary: {
      type: Number,
      default: 0,
      min: [0, "Salary cannot be negative"],
    },
    salaryType: {
      type: String,
      enum: ["MONTHLY", "DAILY", "HOURLY"],
      default: "MONTHLY",
    },
    salaryStructure: {
      basic: { type: Number, default: 0 },
      hra: { type: Number, default: 0 },
      allowances: { type: Number, default: 0 },
      bonus: { type: Number, default: 0 },
      overtimeRate: { type: Number, default: 200 },
      monthlyWorkingDays: { type: Number, default: 30 },
      dailyRate: { type: Number, default: 0 },
      hourlyRate: { type: Number, default: 0 },
      shiftStartTime: { type: String, default: "09:00" },
      shiftEndTime: { type: String, default: "18:00" },
      overtimeEligible: { type: Boolean, default: true },
      overtimeMultiplier: { type: Number, default: 1.5 },
      otherEarnings: { type: Number, default: 0 },
      pfDeduction: { type: Number, default: 0 },
      esiDeduction: { type: Number, default: 0 },
      profTax: { type: Number, default: 0 },
      tds: { type: Number, default: 0 },
      advance: { type: Number, default: 0 },
      otherDeductions: { type: Number, default: 0 },
      effectiveDate: { type: Date, default: Date.now },
    },
    salaryHistory: [
      {
        salary: { type: Number, default: 0 },
        salaryType: { type: String, default: "MONTHLY" },
        monthlyWorkingDays: { type: Number, default: 30 },
        dailyRate: { type: Number, default: 0 },
        hourlyRate: { type: Number, default: 0 },
        overtimeMultiplier: { type: Number, default: 1.5 },
        effectiveDate: { type: Date, default: Date.now },
        updatedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        updatedByName: { type: String, default: "" },
        updatedAt: { type: Date, default: Date.now },
        notes: { type: String, default: "" },
      },
    ],
    workingHours: {
      type: Number,
      default: 8,
      min: [0, "Working hours cannot be negative"],
    },
    status: {
      type: String,
      enum: ["ACTIVE", "INACTIVE", "SUSPENDED", "DELETED"],
      default: "ACTIVE",
    },
    isDeleted: {
      type: Boolean,
      default: false,
      index: true,
    },
    deletedAt: {
      type: Date,
    },
    deletedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
    },
    deletedByName: {
      type: String,
      default: "",
    },
    deletionReason: {
      type: String,
      default: "",
    },
    restoredAt: {
      type: Date,
    },
    restoredBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
    },
    restoredByName: {
      type: String,
      default: "",
    },
    accessStatus: {
      type: String,
      enum: ["PENDING", "APPROVED", "ACTIVE", "SUSPENDED", "REJECTED"],
      default: "PENDING",
    },
    salaryStatus: {
      type: String,
      enum: ["NOT_SET", "ACTIVE", "UPDATED", "INACTIVE"],
      default: "NOT_SET",
    },
    isAdminPanelEnabled: {
      type: Boolean,
      default: false,
    },
    permissions: {
      type: mongoose.Schema.Types.Mixed,
      default: {},
    },
    employeeAppPermissions: {
      dashboard: { type: Boolean, default: true },
      crm: { type: Boolean, default: false },
      employees: { type: Boolean, default: false },
      attendance: { type: Boolean, default: true },
      projects: { type: Boolean, default: false },
      tasks: { type: Boolean, default: false },
      reports: { type: Boolean, default: false },
      bikeTracking: { type: Boolean, default: false },
      settings: { type: Boolean, default: true },
      salary: { type: Boolean, default: false },
      quotation: { type: Boolean, default: false },
    },
    resetPasswordOtp: {
      type: String,
      select: false,
    },
    resetPasswordOtpExpire: {
      type: Date,
      select: false,
    },
    resetPasswordAttempts: {
      type: Number,
      default: 0,
      select: false,
    },
    resetPasswordOtpLastSent: {
      type: Date,
      select: false,
    },
    resetPasswordToken: {
      type: String,
      select: false,
    },
    resetPasswordTokenExpire: {
      type: Date,
      select: false,
    },
    passwordChangedAt: {
      type: Date,
      select: false,
    },
    refreshTokens: {
      type: [
        {
          tokenHash: { type: String, required: true },
          expiresAt: { type: Date, required: true },
          createdAt: { type: Date, default: Date.now },
        },
      ],
      default: [],
      select: false,
    },
    documents: [
      {
        documentType: { type: String, default: "General Document" },
        fileName: { type: String },
        originalName: { type: String },
        driveFileId: { type: String },
        driveUrl: { type: String },
        fileUrl: { type: String },
        fileType: { type: String },
        fileSize: { type: Number },
        folderType: { type: String, default: "Employee Documents" },
        uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
        uploadedAt: { type: Date, default: Date.now },
      },
    ],
  },
  {
    timestamps: true,
  },
);

// Hash password before saving
UserSchema.pre("save", async function (next) {
  if (!this.isModified("password")) return next();
  try {
    const salt = await bcrypt.genSalt(10);
    this.password = await bcrypt.hash(this.password, salt);
    next();
  } catch (error) {
    next(error);
  }
});

// Compare password method
UserSchema.methods.comparePassword = async function (candidatePassword) {
  return bcrypt.compare(candidatePassword, this.password);
};

// Transform: remove sensitive fields from JSON output
UserSchema.set("toJSON", {
  transform: function (doc, ret) {
    delete ret.password;
    delete ret.__v;
    return ret;
  },
});

UserSchema.index({ role: 1, status: 1 });
UserSchema.index({ status: 1 });
UserSchema.index({ createdAt: -1 });

if (mongoose.models && mongoose.models.User) {
  delete mongoose.models.User;
}

module.exports = mongoose.model("User", UserSchema);
