const crypto = require('crypto');
const Setting = require('../models/Setting');
const Attendance = require('../models/Attendance');
const LeaveRequest = require('../models/LeaveRequest');
const Overtime = require('../models/Overtime');
const Transaction = require('../models/Transaction');
const User = require('../models/User');

const DEFAULT_CONFIG = {
  standardWorkingHours: 8,
  workingDaysPerWeek: 6, // Mon-Sat
  weekOffDays: [0], // Sunday is 0
  holidays: [
    { date: '2026-01-26', name: 'Republic Day' },
    { date: '2026-08-15', name: 'Independence Day' },
    { date: '2026-10-02', name: 'Gandhi Jayanti' },
    { date: '2026-11-08', name: 'Diwali' },
    { date: '2026-12-25', name: 'Christmas' },
  ],
  calculationMethod: 'CALENDAR_DAYS', // 'CALENDAR_DAYS' or 'WORKING_DAYS'
  defaultOvertimeRatePerHour: 200,
  halfDaySalaryRatio: 0.5,
  deductionRules: {
    pfPercentage: 12, // 12% of basic
    esiPercentage: 0.75, // 0.75% of gross
    profTaxFixed: 200, // Monthly PT
    tdsDefaultPercentage: 0,
  },
};

/**
 * Fetch or initialize payroll configuration
 */
async function getPayrollConfig() {
  let setting = await Setting.findOne({ key: 'PAYROLL_CONFIG' });
  if (!setting) {
    setting = await Setting.create({
      key: 'PAYROLL_CONFIG',
      value: DEFAULT_CONFIG,
      description: 'Payroll calculation rules, holidays, and statutory deductions',
    });
  }
  return { ...DEFAULT_CONFIG, ...(setting.value || {}) };
}

/**
 * Analyze calendar month for days, week-offs, and holidays
 */
function analyzeMonthCalendar(year, monthNum, config) {
  const totalCalendarDays = new Date(year, monthNum, 0).getDate();
  const weekOffDays = config.weekOffDays || [0];
  const configuredHolidays = config.holidays || [];

  let weekOffCount = 0;
  let holidayCount = 0;

  for (let day = 1; day <= totalCalendarDays; day++) {
    const d = new Date(year, monthNum - 1, day);
    const dayOfWeek = d.getDay();
    const dateStr = `${year}-${String(monthNum).padStart(2, '0')}-${String(day).padStart(2, '0')}`;

    const isHoliday = configuredHolidays.some(h => h.date === dateStr);
    const isWeekOff = weekOffDays.includes(dayOfWeek);

    if (isWeekOff) {
      weekOffCount++;
    } else if (isHoliday) {
      holidayCount++;
    }
  }

  const workingDays = Math.max(1, totalCalendarDays - weekOffCount - holidayCount);

  return {
    totalCalendarDays,
    workingDays,
    weekOffs: weekOffCount,
    holidays: holidayCount,
  };
}

/**
 * Generate attendance snapshot signature to detect modifications post-approval
 */
function generateAttendanceSignature(attendances) {
  const sorted = [...attendances].sort((a, b) => (a.date > b.date ? 1 : -1));
  const summaryStr = sorted
    .map(a => `${a.date}:${a.status}:${a.totalHours || 0}:${a.checkInTime ? 1 : 0}`)
    .join('|');
  return crypto.createHash('sha1').update(summaryStr).digest('hex');
}

function getMonthFromDate(dateVal) {
  if (!dateVal) return '';
  const d = new Date(dateVal);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function getNextMonthString(monthStr) {
  if (!monthStr || !/^\d{4}-\d{2}$/.test(monthStr)) return '';
  const [y, m] = monthStr.split('-').map(Number);
  const next = new Date(Date.UTC(y, m, 1));
  return `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}`;
}

/**
 * Aggregate all Advance Payments & recovery balances for an employee
 */
async function getEmployeeAdvanceSummary(employeeId) {
  const advances = await Transaction.find({
    employeeId,
    transactionType: 'Advance Payment',
    status: { $nin: ['Cancelled', 'Failed', 'Refunded'] },
  })
    .sort({ transactionDate: 1, createdAt: 1 })
    .lean();

  let totalAdvanceReceived = 0;
  let totalRecoverableAdvance = 0;
  let totalNonRecoverablePayment = 0;
  let totalRecovered = 0;
  let outstandingBalance = 0;

  const normalizedTransactions = advances.map((tx) => {
    const amount = Math.max(0, Number(tx.amount) || 0);
    const isNonRecoverable = tx.advanceRecoveryType === 'NON_RECOVERABLE';
    const recoveredAmount = isNonRecoverable
      ? 0
      : Math.min(amount, Math.max(0, Number(tx.recoveredAmount) || 0));
    const remainingBalance = isNonRecoverable ? 0 : Math.max(0, amount - recoveredAmount);

    totalAdvanceReceived += amount;
    if (isNonRecoverable) {
      totalNonRecoverablePayment += amount;
    } else {
      totalRecoverableAdvance += amount;
      totalRecovered += recoveredAmount;
      outstandingBalance += remainingBalance;
    }

    return {
      ...tx,
      advanceRecoveryType: isNonRecoverable ? 'NON_RECOVERABLE' : 'RECOVERABLE',
      recoveryMode: isNonRecoverable ? 'NONE' : (tx.recoveryMode || 'CURRENT_PAYROLL'),
      recoveredAmount,
      remainingBalance,
      recoveryStatus: isNonRecoverable
        ? 'NON_RECOVERABLE'
        : remainingBalance <= 0 && amount > 0
        ? 'RECOVERED'
        : recoveredAmount > 0
        ? 'PARTIAL'
        : 'PENDING',
    };
  });

  return {
    totalAdvanceReceived,
    totalRecoverableAdvance,
    totalNonRecoverablePayment,
    totalRecovered,
    outstandingBalance,
    transactions: normalizedTransactions,
  };
}

/**
 * Compute recoverable advance deduction for an employee in YYYY-MM without mutating ledger
 */
async function computeAdvanceRecoveryForMonth(emp, month, existingPayroll = null) {
  const summary = await getEmployeeAdvanceSummary(emp._id);

  // If payroll already finalized and committed to the recovery ledger, never recalculate or double-deduct
  if (
    existingPayroll &&
    existingPayroll.recoveryFinalized &&
    ['APPROVED', 'PAID'].includes(existingPayroll.status)
  ) {
    const existingAdvance = Number(existingPayroll.deductions?.advance || 0);
    const existingSummary =
      existingPayroll.advanceSummary?.toObject?.() || existingPayroll.advanceSummary || {};
    return {
      advanceDeduction: existingAdvance,
      advanceSummary: {
        totalAdvanceReceived: summary.totalAdvanceReceived,
        totalRecoverableAdvance: summary.totalRecoverableAdvance,
        totalNonRecoverablePayment: summary.totalNonRecoverablePayment,
        totalRecoveredPreviously: Math.max(0, summary.totalRecovered - existingAdvance),
        advanceRecoveredThisMonth: existingAdvance,
        outstandingAdvanceBalanceBefore:
          existingSummary.outstandingAdvanceBalanceBefore !== undefined
            ? existingSummary.outstandingAdvanceBalanceBefore
            : summary.outstandingBalance + existingAdvance,
        outstandingAdvanceBalanceAfter: summary.outstandingBalance,
        recoveries: existingSummary.recoveries || [],
      },
    };
  }

  const payrollReference = existingPayroll?._id ? `${existingPayroll._id.toString()}_${month}` : '';

  // Legacy compatibility: if employee has zero advance transactions but static salaryStructure.advance > 0
  const structAdvance = Number(emp.salaryStructure?.advance || 0);
  if (
    summary.totalRecoverableAdvance === 0 &&
    structAdvance > 0 &&
    (existingPayroll?.advanceOverrideAmount === null || existingPayroll?.advanceOverrideAmount === undefined)
  ) {
    return {
      advanceDeduction: structAdvance,
      advanceSummary: {
        totalAdvanceReceived: summary.totalAdvanceReceived,
        totalRecoverableAdvance: 0,
        totalNonRecoverablePayment: summary.totalNonRecoverablePayment,
        totalRecoveredPreviously: 0,
        advanceRecoveredThisMonth: structAdvance,
        outstandingAdvanceBalanceBefore: 0,
        outstandingAdvanceBalanceAfter: 0,
        recoveries: [],
      },
    };
  }

  const recoverableTxs = summary.transactions.filter((tx) => {
    if (tx.advanceRecoveryType === 'NON_RECOVERABLE') return false;
    if ((tx.remainingBalance || 0) <= 0) return false;
    // Duplicate deduction protection: skip any transaction already credited for this month
    const alreadyRecoveredThisMonth = (tx.recoveryHistory || []).some(
      (h) => h.month === month || (payrollReference && h.payrollReference === payrollReference)
    );
    return !alreadyRecoveredThisMonth;
  });

  const hasOverride =
    existingPayroll &&
    existingPayroll.advanceOverrideAmount !== null &&
    existingPayroll.advanceOverrideAmount !== undefined;

  const recoveries = [];
  let totalToRecover = 0;

  if (hasOverride) {
    // Admin set explicit override: never exceed outstanding recoverable balance
    let remainingToAllocate = Math.min(
      summary.outstandingBalance,
      Math.max(0, Number(existingPayroll.advanceOverrideAmount) || 0)
    );

    for (const tx of recoverableTxs) {
      if (remainingToAllocate <= 0) break;
      const take = Math.min(tx.remainingBalance, remainingToAllocate);
      if (take > 0) {
        recoveries.push({
          transactionObjectId: tx._id,
          transactionId: tx.transactionId,
          payrollReference: payrollReference || `${emp._id}_${month}`,
          advanceAmount: tx.amount,
          recoveredAmount: take,
          remainingBalanceAfter: Math.max(0, tx.remainingBalance - take),
          recoveryMode: tx.recoveryMode,
          transactionDate: tx.transactionDate,
          remarks: tx.notes || tx.description || '',
        });
        totalToRecover += take;
        remainingToAllocate -= take;
      }
    }
  } else {
    for (const tx of recoverableTxs) {
      const txMonth = getMonthFromDate(tx.transactionDate || tx.createdAt) || month;
      const earliestMonth =
        tx.recoveryMode === 'NEXT_SALARY'
          ? tx.targetPayrollMonth || getNextMonthString(txMonth)
          : tx.targetPayrollMonth || txMonth;

      if (tx.recoveryMode === 'NEXT_SALARY') {
        if (month < earliestMonth) continue;
      } else {
        if (tx.targetPayrollMonth ? month < tx.targetPayrollMonth : txMonth > month) continue;
      }

      let desired = tx.remainingBalance;
      if (
        (tx.recoveryMode === 'PARTIAL' || tx.recoveryMode === 'CUSTOM') &&
        tx.customRecoveryAmount !== null &&
        tx.customRecoveryAmount !== undefined
      ) {
        desired = Math.min(tx.remainingBalance, Math.max(0, Number(tx.customRecoveryAmount) || 0));
      }

      if (desired > 0) {
        recoveries.push({
          transactionObjectId: tx._id,
          transactionId: tx.transactionId,
          payrollReference: payrollReference || `${emp._id}_${month}`,
          advanceAmount: tx.amount,
          recoveredAmount: desired,
          remainingBalanceAfter: Math.max(0, tx.remainingBalance - desired),
          recoveryMode: tx.recoveryMode,
          transactionDate: tx.transactionDate,
          remarks: tx.notes || tx.description || '',
        });
        totalToRecover += desired;
      }
    }
  }

  // Strictly cap recovery so total never exceeds outstanding recoverable balance
  totalToRecover = Math.min(summary.outstandingBalance, totalToRecover);

  return {
    advanceDeduction: totalToRecover,
    advanceSummary: {
      totalAdvanceReceived: summary.totalAdvanceReceived,
      totalRecoverableAdvance: summary.totalRecoverableAdvance,
      totalNonRecoverablePayment: summary.totalNonRecoverablePayment,
      totalRecoveredPreviously: summary.totalRecovered,
      advanceRecoveredThisMonth: totalToRecover,
      outstandingAdvanceBalanceBefore: summary.outstandingBalance,
      outstandingAdvanceBalanceAfter: Math.max(0, summary.outstandingBalance - totalToRecover),
      recoveries,
    },
  };
}

/**
 * Idempotently commit advance recoveries from a Payroll record to Transaction ledger.
 * Safe against repeated calls on approve/pay/recalculate (prevents duplicate deductions).
 */
async function commitAdvanceRecoveriesForPayroll(payroll, performedBy = null) {
  if (!payroll) return { alreadyFinalized: false, payroll: null };
  if (payroll.recoveryFinalized) {
    return { alreadyFinalized: true, payroll };
  }

  const userId = payroll.userId?._id || payroll.userId;
  const month = payroll.month;
  const payrollReference = `${payroll._id.toString()}_${month}`;
  const plannedRecoveries = Array.isArray(payroll.advanceSummary?.recoveries)
    ? payroll.advanceSummary.recoveries
    : [];

  let itemsToCommit = plannedRecoveries.map((r) => ({
    transactionObjectId: r.transactionObjectId,
    recoveredAmount: Number(r.recoveredAmount) || 0,
  }));

  const declaredAdvance = Math.max(0, Number(payroll.deductions?.advance) || 0);
  if (itemsToCommit.length === 0 && declaredAdvance > 0) {
    const summary = await getEmployeeAdvanceSummary(userId);
    let rem = Math.min(summary.outstandingBalance, declaredAdvance);
    for (const tx of summary.transactions) {
      if (rem <= 0) break;
      if (tx.advanceRecoveryType === 'NON_RECOVERABLE' || tx.remainingBalance <= 0) continue;
      const take = Math.min(tx.remainingBalance, rem);
      if (take > 0) {
        itemsToCommit.push({ transactionObjectId: tx._id, recoveredAmount: take });
        rem -= take;
      }
    }
  }

  const finalizedRecoveries = [];
  let committedTotal = 0;

  for (const item of itemsToCommit) {
    if (!item.transactionObjectId || item.recoveredAmount <= 0) continue;
    const tx = await Transaction.findById(item.transactionObjectId);
    if (!tx || tx.advanceRecoveryType === 'NON_RECOVERABLE') continue;

    // Duplicate check across recoveryHistory
    const existingEntry = (tx.recoveryHistory || []).find(
      (h) =>
        h.payrollReference === payrollReference ||
        String(h.payrollId || '') === payroll._id.toString() ||
        h.month === month
    );
    if (existingEntry) {
      finalizedRecoveries.push({
        transactionObjectId: tx._id,
        transactionId: tx.transactionId,
        payrollReference,
        advanceAmount: tx.amount,
        recoveredAmount: existingEntry.recoveredAmount,
        remainingBalanceAfter: existingEntry.remainingBalanceAfter,
        recoveryMode: tx.recoveryMode,
        transactionDate: tx.transactionDate,
        remarks: tx.notes || tx.description || '',
      });
      committedTotal += Number(existingEntry.recoveredAmount || 0);
      continue;
    }

    const available = Math.max(0, Number(tx.amount || 0) - Number(tx.recoveredAmount || 0));
    const applyAmt = Math.min(available, item.recoveredAmount);
    if (applyAmt <= 0) continue;

    tx.recoveredAmount = Number(tx.recoveredAmount || 0) + applyAmt;
    tx.remainingBalance = Math.max(0, Number(tx.amount || 0) - tx.recoveredAmount);
    tx.recoveryStatus = tx.remainingBalance <= 0 ? 'RECOVERED' : 'PARTIAL';

    tx.recoveryHistory.push({
      payrollId: payroll._id,
      month,
      payrollReference,
      recoveredAmount: applyAmt,
      remainingBalanceAfter: tx.remainingBalance,
      recoveryMode: tx.recoveryMode,
      recoveredAt: new Date(),
      recoveredBy: performedBy?._id || null,
      recoveredByName: performedBy?.name || 'System',
      notes: `Recovered in ${month} payroll (${payrollReference})`,
    });

    tx.timeline.push({
      previousStatus: tx.status,
      newStatus: tx.status,
      changedBy: performedBy?._id || null,
      changedByName: performedBy?.name || 'Payroll System',
      changedAt: new Date(),
      reason: `Advance recovery of ₹${applyAmt} applied in ${month} payroll. Remaining balance: ₹${tx.remainingBalance}.`,
    });

    await tx.save();

    finalizedRecoveries.push({
      transactionObjectId: tx._id,
      transactionId: tx.transactionId,
      payrollReference,
      advanceAmount: tx.amount,
      recoveredAmount: applyAmt,
      remainingBalanceAfter: tx.remainingBalance,
      recoveryMode: tx.recoveryMode,
      transactionDate: tx.transactionDate,
      remarks: tx.notes || tx.description || '',
    });
    committedTotal += applyAmt;
  }

  const postSummary = await getEmployeeAdvanceSummary(userId);
  payroll.recoveryFinalized = true;
  payroll.advanceSummary = {
    totalAdvanceReceived: postSummary.totalAdvanceReceived,
    totalRecoverableAdvance: postSummary.totalRecoverableAdvance,
    totalNonRecoverablePayment: postSummary.totalNonRecoverablePayment,
    totalRecoveredPreviously: Math.max(0, postSummary.totalRecovered - committedTotal),
    advanceRecoveredThisMonth: committedTotal,
    outstandingAdvanceBalanceBefore: postSummary.outstandingBalance + committedTotal,
    outstandingAdvanceBalanceAfter: postSummary.outstandingBalance,
    recoveries: finalizedRecoveries,
  };

  if (committedTotal > 0 && payroll.deductions) {
    const prevAdvance = Number(payroll.deductions.advance || 0);
    if (prevAdvance !== committedTotal && plannedRecoveries.length > 0) {
      payroll.deductions.advance = committedTotal;
      payroll.deductions.totalDeductions =
        Number(payroll.deductions.unpaidLeaveDeduction || 0) +
        Number(payroll.deductions.halfDayDeduction || 0) +
        Number(payroll.deductions.pf || 0) +
        Number(payroll.deductions.esi || 0) +
        Number(payroll.deductions.profTax || 0) +
        Number(payroll.deductions.tds || 0) +
        committedTotal +
        Number(payroll.deductions.otherDeductions || 0);
      payroll.netSalary = Math.max(
        0,
        Number(payroll.earnings?.grossSalary || 0) - payroll.deductions.totalDeductions
      );
    }
  }

  await payroll.save();
  return { alreadyFinalized: false, payroll, committedTotal };
}

/**
 * Calculate full payroll breakdown for an individual employee
 */
async function calculateEmployeePayroll(emp, month, configOverride = null, existingPayroll = null) {
  const config = configOverride || (await getPayrollConfig());
  const [yearStr, monthStr] = month.split('-');
  const year = parseInt(yearStr, 10);
  const monthNum = parseInt(monthStr, 10);

  const calendar = analyzeMonthCalendar(year, monthNum, config);
  const totalCalendarDays = calendar.totalCalendarDays;
  const standardWorkingHours = emp.workingHours || config.standardWorkingHours || 8;

  // ── Pro-Rata Handling (Mid-month Joining) ──────────────────────────────────
  let isProRata = false;
  let eligibleDays = totalCalendarDays;
  let proRataNotes = '';

  if (emp.joiningDate) {
    const jDate = new Date(emp.joiningDate);
    const jYear = jDate.getFullYear();
    const jMonth = jDate.getMonth() + 1;
    const jDay = jDate.getDate();

    if (jYear === year && jMonth === monthNum && jDay > 1) {
      isProRata = true;
      eligibleDays = totalCalendarDays - jDay + 1;
      proRataNotes = `Joined on ${jDay}/${monthNum}/${year} (eligible for ${eligibleDays} of ${totalCalendarDays} days)`;
    } else if (jYear > year || (jYear === year && jMonth > monthNum)) {
      // Not yet joined in this month
      eligibleDays = 0;
      isProRata = true;
      proRataNotes = `Not yet joined in ${month}`;
    }
  }

  const proRataFactor = totalCalendarDays > 0 ? eligibleDays / totalCalendarDays : 1;

  // ── Attendance Records Fetching ───────────────────────────────────────────
  const startDate = `${month}-01`;
  const endDate = `${month}-${String(totalCalendarDays).padStart(2, '0')}`;

  const attendances = await Attendance.find({
    userId: emp._id,
    date: { $gte: startDate, $lte: endDate },
    isDeleted: { $ne: true },
    $or: [
      { verificationStatus: 'VERIFIED' },
      { isManual: true },
    ],
  }).lean();

  const approvedOvertimes = await Overtime.find({
    userId: emp._id,
    date: { $gte: startDate, $lte: endDate },
    status: 'APPROVED',
  }).lean();

  const approvedLeaves = await LeaveRequest.find({
    userId: emp._id,
    status: 'Approved',
    startDate: { $lte: new Date(`${endDate}T23:59:59.999Z`) },
    endDate: { $gte: new Date(`${startDate}T00:00:00.000Z`) },
  }).lean();

  const snapshotHash = generateAttendanceSignature(attendances);

  // ── Attendance Metrics Aggregation ────────────────────────────────────────
  let presentDays = 0;
  let lateDays = 0;
  let halfDays = 0;
  let paidLeave = 0;
  let unpaidLeave = 0;
  let absentDays = 0;
  let totalActualWorkingHours = 0;
  let totalOvertimeHours = 0;

  const markedDates = new Set();

  attendances.forEach(att => {
    if (att.date) markedDates.add(att.date);
    // Overtime from check-in/out
    let workedHours = att.totalHours || 0;
    if (!workedHours && att.checkInTime && att.checkOutTime) {
      const ms = new Date(att.checkOutTime).getTime() - new Date(att.checkInTime).getTime();
      workedHours = Math.round((ms / (1000 * 60 * 60)) * 10) / 10;
    }
    totalActualWorkingHours += workedHours;

    if (workedHours > standardWorkingHours) {
      totalOvertimeHours += Math.round((workedHours - standardWorkingHours) * 10) / 10;
    }

    switch (att.status) {
      case 'PRESENT':
        presentDays++;
        break;
      case 'LATE':
        lateDays++;
        presentDays++; // Count late arrival as present
        break;
      case 'HALF_DAY':
        halfDays++;
        break;
      case 'LEAVE':
        if (att.leaveType === 'UNPAID') {
          unpaidLeave++;
        } else {
          paidLeave++;
        }
        break;
      case 'ABSENT':
        absentDays++;
        unpaidLeave++; // Unapproved absence counts as unpaid
        break;
      default:
        break;
    }
  });

  // Reconcile approved LeaveRequests for dates without an Attendance record (prevents double deduction)
  approvedLeaves.forEach(lr => {
    const cur = new Date(lr.startDate);
    const end = new Date(lr.endDate);
    while (cur <= end) {
      const y = cur.getUTCFullYear();
      const m = cur.getUTCMonth() + 1;
      if (y === year && m === monthNum) {
        const dStr = `${y}-${String(m).padStart(2, '0')}-${String(cur.getUTCDate()).padStart(2, '0')}`;
        if (!markedDates.has(dStr)) {
          markedDates.add(dStr);
          const isUnpaid = String(lr.leaveType || '').toLowerCase().includes('unpaid') || String(lr.leaveType || '').toLowerCase().includes('lwp');
          if (isUnpaid) {
            unpaidLeave++;
          } else {
            paidLeave++;
          }
        }
      }
      cur.setUTCDate(cur.getUTCDate() + 1);
    }
  });

  // ── Salary Components Resolution ──────────────────────────────────────────
  const monthlySalary = emp.salary || 0;
  const struct = emp.salaryStructure || {};

  let basic = struct.basic || Math.round(monthlySalary * 0.5);
  let hra = struct.hra || Math.round(monthlySalary * 0.25);
  let allowances = struct.allowances || Math.round(monthlySalary * 0.25);
  let bonus = struct.bonus || 0;
  let otherEarnings = struct.otherEarnings || 0;
  let overtimeRate = struct.overtimeRate || config.defaultOvertimeRatePerHour || 200;

  // Apply pro-rata scaling to fixed monthly base earnings if mid-month joining
  if (isProRata && eligibleDays < totalCalendarDays) {
    basic = Math.round(basic * proRataFactor);
    hra = Math.round(hra * proRataFactor);
    allowances = Math.round(allowances * proRataFactor);
  }

  // ── Per-Day Salary & Attendance Deductions ─────────────────────────────────
  const baseMonthlyPay = basic + hra + allowances;
  const configuredWorkingDays = Number(struct.monthlyWorkingDays) || 0;
  const divisor =
    configuredWorkingDays > 0
      ? configuredWorkingDays
      : config.calculationMethod === 'WORKING_DAYS'
        ? calendar.workingDays
        : calendar.totalCalendarDays;
  const perDaySalary = divisor > 0 ? baseMonthlyPay / divisor : 0;
  const hourlySalary = standardWorkingHours > 0 ? perDaySalary / standardWorkingHours : 0;

  const unpaidLeaveDeduction = Math.round(unpaidLeave * perDaySalary);
  const halfDayDeduction = Math.round(halfDays * (config.halfDaySalaryRatio || 0.5) * perDaySalary);

  // ── Overtime Earnings (Prefer Approved Overtime Records; avoid double counting) ───
  let effectiveOvertimeHours = totalOvertimeHours;
  let overtimeAmount = 0;
  if (approvedOvertimes.length > 0) {
    effectiveOvertimeHours = approvedOvertimes.reduce((s, o) => s + Number(o.hours || 0), 0);
    overtimeAmount = Math.round(
      approvedOvertimes.reduce((s, o) => {
        const amt = Number(o.amount || 0);
        if (amt > 0) return s + amt;
        const rate = Number(o.hourlyRate || hourlySalary);
        const mult = Number(o.multiplier || struct.overtimeMultiplier || 1.5);
        return s + Number(o.hours || 0) * rate * mult;
      }, 0)
    );
  } else if (struct.overtimeEligible !== false && totalOvertimeHours > 0) {
    const mult = Number(struct.overtimeMultiplier || 1.5);
    const rate = hourlySalary > 0 ? hourlySalary * mult : overtimeRate;
    overtimeAmount = Math.round(totalOvertimeHours * rate);
  }
  totalOvertimeHours = Math.round(effectiveOvertimeHours * 10) / 10;

  // ── Gross Salary ──────────────────────────────────────────────────────────
  const grossSalary = Math.max(
    0,
    basic + hra + allowances + bonus + overtimeAmount + otherEarnings
  );

  // ── Statutory Deductions ──────────────────────────────────────────────────
  const deductionRules = config.deductionRules || DEFAULT_CONFIG.deductionRules;
  const pf = struct.pfDeduction
    ? struct.pfDeduction
    : Math.round(basic * ((deductionRules.pfPercentage || 0) / 100));

  // ESI standard threshold check (applicable if gross <= ₹21,000 in India)
  const esi = struct.esiDeduction
    ? struct.esiDeduction
    : grossSalary <= 21000
    ? Math.round(grossSalary * ((deductionRules.esiPercentage || 0) / 100))
    : 0;

  const profTax = struct.profTax !== undefined ? struct.profTax : (deductionRules.profTaxFixed || 0);
  const tds = struct.tds || 0;
  const { advanceDeduction: advance, advanceSummary } = await computeAdvanceRecoveryForMonth(
    emp,
    month,
    existingPayroll
  );
  const otherDeductions = struct.otherDeductions || 0;

  const totalDeductions =
    unpaidLeaveDeduction +
    halfDayDeduction +
    pf +
    esi +
    profTax +
    tds +
    advance +
    otherDeductions;

  // ── Net Salary ────────────────────────────────────────────────────────────
  const netSalary = Math.max(0, grossSalary - totalDeductions);

  return {
    userId: emp._id,
    month,
    salaryType: emp.salaryType || 'MONTHLY',
    perDaySalary: Math.round(perDaySalary),
    attendanceSummary: {
      totalCalendarDays,
      workingDays: calendar.workingDays,
      presentDays,
      absentDays,
      halfDays,
      paidLeave,
      unpaidLeave,
      holidays: calendar.holidays,
      weekOffs: calendar.weekOffs,
      lateDays,
      regularWorkingHours: standardWorkingHours,
      actualWorkingHours: Math.round(totalActualWorkingHours * 10) / 10,
      overtimeHours: Math.round(totalOvertimeHours * 10) / 10,
    },
    earnings: {
      basic,
      hra,
      allowances,
      bonus,
      overtimeRate,
      overtimeAmount,
      otherEarnings,
      grossSalary,
    },
    deductions: {
      unpaidLeaveDeduction,
      halfDayDeduction,
      pf,
      esi,
      profTax,
      tds,
      advance,
      otherDeductions,
      totalDeductions,
    },
    netSalary,
    advanceOverrideAmount: existingPayroll?.advanceOverrideAmount ?? null,
    recoveryFinalized: Boolean(existingPayroll?.recoveryFinalized),
    advanceSummary,
    proRata: {
      isProRata,
      joiningDate: emp.joiningDate,
      eligibleDays,
      notes: proRataNotes,
    },
    attendanceSnapshotHash: snapshotHash,
  };
}

module.exports = {
  getPayrollConfig,
  analyzeMonthCalendar,
  calculateEmployeePayroll,
  generateAttendanceSignature,
  getEmployeeAdvanceSummary,
  computeAdvanceRecoveryForMonth,
  commitAdvanceRecoveriesForPayroll,
  DEFAULT_CONFIG,
};
