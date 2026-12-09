const mongoose = require('mongoose');

const TransactionTimelineSchema = new mongoose.Schema(
  {
    previousStatus: {
      type: String,
      default: '',
    },
    newStatus: {
      type: String,
      required: true,
    },
    changedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
    changedByName: {
      type: String,
      default: 'System',
    },
    changedAt: {
      type: Date,
      default: Date.now,
    },
    reason: {
      type: String,
      default: '',
    },
  },
  { _id: true }
);

const TransactionSchema = new mongoose.Schema(
  {
    transactionId: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    referenceId: {
      type: String,
      trim: true,
      default: '',
      index: true,
    },
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      index: true,
    },
    employeeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      index: true,
    },
    employeeName: {
      type: String,
      default: '',
      trim: true,
    },
    adminId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      index: true,
    },
    adminName: {
      type: String,
      default: '',
      trim: true,
    },
    customerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Client',
      index: true,
    },
    customerName: {
      type: String,
      default: '',
      trim: true,
    },
    mobileNumber: {
      type: String,
      default: '',
      trim: true,
    },
    projectId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Project',
      index: true,
    },
    projectName: {
      type: String,
      default: '',
      trim: true,
    },
    advanceCategory: {
      type: String,
      enum: ['EMPLOYEE', 'CLIENT', ''],
      default: '',
      index: true,
    },
    agreedAmount: {
      type: Number,
      default: 0,
      min: 0,
    },
    partialPayments: [
      {
        amount: { type: Number, required: true, min: 0 },
        paymentMethod: { type: String, default: 'UPI' },
        referenceId: { type: String, default: '' },
        paymentDate: { type: Date, default: Date.now },
        remarks: { type: String, default: '' },
        recordedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
        recordedByName: { type: String, default: '' },
      },
    ],
    quotationId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Quotation',
      index: true,
    },
    quotationRef: {
      type: String,
      default: '',
      trim: true,
      index: true,
    },
    invoiceId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Invoice',
      index: true,
    },
    invoiceRef: {
      type: String,
      default: '',
      trim: true,
      index: true,
    },
    transactionType: {
      type: String,
      enum: [
        'Payment Received',
        'Payment Sent',
        'Refund',
        'Advance Payment',
        'Salary Payment',
        'Quotation Payment',
        'Invoice Payment',
        'Other',
      ],
      default: 'Payment Received',
      index: true,
    },
    paymentMethod: {
      type: String,
      enum: [
        'UPI', 'upi',
        'CASH', 'Cash', 'cash', 'Petty Cash',
        'BANK_TRANSFER', 'Bank Transfer', 'bank_transfer', 'Bank_Transfer', 'BANK TRANSFER', 'NEFT', 'RTGS', 'IMPS',
        'CHEQUE', 'Cheque', 'cheque',
        'ONLINE', 'Online', 'online', 'ONLINE_PAYMENT', 'Net Banking', 'NET_BANKING',
        'CARD', 'Card', 'card', 'Company Card', 'Credit Card', 'Debit Card',
        'RAZORPAY', 'Razorpay', 'razorpay',
        'OTHER', 'Other', 'other',
        'Pending', 'PENDING', 'pending',
      ],
      default: 'UPI',
      index: true,
    },
    amount: {
      type: Number,
      required: [true, 'Transaction amount is required'],
      min: [0, 'Amount cannot be negative'],
    },
    currency: {
      type: String,
      default: 'INR',
    },
    status: {
      type: String,
      enum: [
        'Pending', 'Completed', 'Partially Paid', 'Failed', 'Cancelled', 'Refunded',
        'PENDING', 'COMPLETED', 'PARTIALLY_PAID', 'FAILED', 'CANCELLED', 'REFUNDED',
        'pending', 'completed', 'partially_paid', 'failed', 'cancelled', 'refunded',
        'PAID', 'paid', 'Success', 'SUCCESS', 'success',
      ],
      default: 'Completed',
      index: true,
    },
    description: {
      type: String,
      default: '',
      trim: true,
    },
    notes: {
      type: String,
      default: '',
      trim: true,
    },
    transactionDate: {
      type: Date,
      default: Date.now,
      index: true,
    },
    // Employee Advance & Salary Recovery Ledger
    advanceRecoveryType: {
      type: String,
      enum: ['RECOVERABLE', 'NON_RECOVERABLE', null],
      default: null,
    },
    recoveryMode: {
      type: String,
      enum: ['CURRENT_PAYROLL', 'NEXT_SALARY', 'PARTIAL', 'CUSTOM', 'NONE'],
      default: 'NONE',
    },
    targetPayrollMonth: {
      type: String,
      default: '',
      trim: true,
    },
    customRecoveryAmount: {
      type: Number,
      default: null,
      min: 0,
    },
    recoveredAmount: {
      type: Number,
      default: 0,
      min: 0,
    },
    remainingBalance: {
      type: Number,
      default: 0,
      min: 0,
    },
    recoveryStatus: {
      type: String,
      enum: ['PENDING', 'PARTIAL', 'RECOVERED', 'NON_RECOVERABLE', 'NONE'],
      default: 'NONE',
    },
    recoveryHistory: [
      {
        payrollId: { type: mongoose.Schema.Types.ObjectId, ref: 'Payroll' },
        month: { type: String, default: '' },
        payrollReference: { type: String, default: '' },
        recoveredAmount: { type: Number, required: true, min: 0 },
        remainingBalanceAfter: { type: Number, required: true, min: 0 },
        recoveryMode: { type: String, default: '' },
        recoveredAt: { type: Date, default: Date.now },
        recoveredBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
        recoveredByName: { type: String, default: '' },
        notes: { type: String, default: '' },
      },
    ],
    idempotencyKey: {
      type: String,
      sparse: true,
      unique: true,
      trim: true,
    },
    timeline: [TransactionTimelineSchema],
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
    createdByName: {
      type: String,
      default: '',
    },
  },
  {
    timestamps: true,
  }
);

// Auto-normalize paymentMethod, status, and advance recovery balances
TransactionSchema.pre('validate', function (next) {
  if (this.paymentMethod && typeof this.paymentMethod === 'string') {
    const raw = this.paymentMethod.trim();
    const upper = raw.toUpperCase().replace(/[\s\-_]+/g, '');
    if (upper === 'ONLINE' || upper === 'ONLINEPAYMENT' || upper === 'NETBANKING' || upper === 'NETBANK' || upper === 'INTERNETBANKING') {
      this.paymentMethod = 'ONLINE';
    } else if (upper === 'UPI') {
      this.paymentMethod = 'UPI';
    } else if (upper === 'CASH' || upper === 'PETTYCASH') {
      this.paymentMethod = 'CASH';
    } else if (upper === 'BANKTRANSFER' || upper === 'NEFT' || upper === 'RTGS' || upper === 'IMPS') {
      this.paymentMethod = 'BANK_TRANSFER';
    } else if (upper === 'CHEQUE' || upper === 'CHECK') {
      this.paymentMethod = 'CHEQUE';
    } else if (upper === 'CARD' || upper === 'CREDITCARD' || upper === 'DEBITCARD') {
      this.paymentMethod = 'CARD';
    } else if (upper === 'RAZORPAY') {
      this.paymentMethod = 'RAZORPAY';
    } else {
      const allowed = [
        'UPI', 'upi',
        'CASH', 'Cash', 'cash', 'Petty Cash',
        'BANK_TRANSFER', 'Bank Transfer', 'bank_transfer', 'Bank_Transfer', 'BANK TRANSFER', 'NEFT', 'RTGS', 'IMPS',
        'CHEQUE', 'Cheque', 'cheque',
        'ONLINE', 'Online', 'online', 'ONLINE_PAYMENT', 'Net Banking', 'NET_BANKING',
        'CARD', 'Card', 'card', 'Company Card', 'Credit Card', 'Debit Card',
        'RAZORPAY', 'Razorpay', 'razorpay',
        'OTHER', 'Other', 'other',
        'Pending', 'PENDING', 'pending',
      ];
      this.paymentMethod = allowed.includes(raw) ? raw : 'ONLINE';
    }
  } else {
    this.paymentMethod = 'UPI';
  }

  if (this.status && typeof this.status === 'string') {
    const s = this.status.trim().toUpperCase();
    if (['COMPLETED', 'PAID', 'SUCCESS', 'SUCCESSFUL'].includes(s)) {
      this.status = 'Completed';
    } else if (['PARTIALLY_PAID', 'PARTIALLYPAID', 'PARTIAL'].includes(s)) {
      this.status = 'Partially Paid';
    } else if (['PENDING', 'UNPAID', 'PROCESSING', 'INITIATED'].includes(s)) {
      this.status = 'Pending';
    } else if (['FAILED', 'FAILURE', 'DECLINED', 'REJECTED'].includes(s)) {
      this.status = 'Failed';
    } else if (['CANCELLED', 'CANCELED', 'VOID'].includes(s)) {
      this.status = 'Cancelled';
    } else if (['REFUNDED', 'REFUND'].includes(s)) {
      this.status = 'Refunded';
    } else if (['Completed', 'Pending', 'Failed', 'Cancelled', 'Refunded'].includes(this.status.trim())) {
      this.status = this.status.trim();
    } else {
      this.status = 'Completed';
    }
  } else {
    this.status = 'Completed';
  }

  // Advance Payment recovery ledger normalization
  if (this.transactionType === 'Advance Payment') {
    if (this.advanceCategory === 'CLIENT') {
      const agreed = Math.max(0, Number(this.agreedAmount) || 0);
      const paid = Math.max(0, Number(this.amount) || 0);
      if (agreed > 0) {
        this.remainingBalance = Math.max(0, agreed - paid);
        if (this.status !== 'Refunded' && this.status !== 'Cancelled' && this.status !== 'Failed') {
          this.status = this.remainingBalance <= 0 ? 'Completed' : 'Partially Paid';
        }
      }
      this.advanceRecoveryType = null;
      this.recoveryMode = 'NONE';
      this.recoveryStatus = 'NONE';
      return next();
    }
    const rawType = String(this.advanceRecoveryType || '').toUpperCase().trim();
    if (rawType === 'NON_RECOVERABLE' || rawType === 'NON-RECOVERABLE') {
      this.advanceRecoveryType = 'NON_RECOVERABLE';
      this.recoveryMode = 'NONE';
      this.customRecoveryAmount = null;
      this.recoveredAmount = 0;
      this.remainingBalance = 0;
      this.recoveryStatus = 'NON_RECOVERABLE';
    } else {
      this.advanceRecoveryType = 'RECOVERABLE';
      const totalAmt = Math.max(0, Number(this.amount) || 0);
      const recAmt = Math.min(totalAmt, Math.max(0, Number(this.recoveredAmount) || 0));
      this.recoveredAmount = recAmt;
      this.remainingBalance = Math.max(0, totalAmt - recAmt);
      if (this.remainingBalance <= 0 && totalAmt > 0) {
        this.recoveryStatus = 'RECOVERED';
      } else if (recAmt > 0) {
        this.recoveryStatus = 'PARTIAL';
      } else {
        this.recoveryStatus = 'PENDING';
      }
      if (!['CURRENT_PAYROLL', 'NEXT_SALARY', 'PARTIAL', 'CUSTOM'].includes(this.recoveryMode)) {
        this.recoveryMode = 'CURRENT_PAYROLL';
      }
      if (this.customRecoveryAmount !== null && this.customRecoveryAmount !== undefined) {
        this.customRecoveryAmount = Math.min(this.remainingBalance || totalAmt, Math.max(0, Number(this.customRecoveryAmount) || 0));
      }
    }
  }

  next();
});

// Compound indexes for optimization
TransactionSchema.index({ status: 1, transactionDate: -1 });
TransactionSchema.index({ employeeId: 1, transactionDate: -1 });
TransactionSchema.index({ employeeId: 1, transactionType: 1, advanceRecoveryType: 1, recoveryStatus: 1 });
TransactionSchema.index({ adminId: 1, transactionDate: -1 });
TransactionSchema.index({ customerId: 1, transactionDate: -1 });
TransactionSchema.index({ transactionType: 1, status: 1 });

module.exports = mongoose.model('Transaction', TransactionSchema);
