const express = require('express');
const router = express.Router();
const { protect, authorize, checkPermission } = require('../middleware/auth');
const payrollController = require('../controllers/payrollController');

// ── CALCULATION & QUERY ROUTES ─────────────────────────────────────────────
router.get('/my-summary', protect, payrollController.getMySalarySummary);
router.get('/calculate', protect, authorize('ADMIN'), checkPermission('payroll', 'view'), payrollController.calculatePayroll);
router.get('/', protect, authorize('ADMIN'), checkPermission('payroll', 'view'), payrollController.calculatePayroll);
router.get('/salaries', protect, authorize('ADMIN'), checkPermission('payroll', 'view'), payrollController.getAllSalaries);
router.get('/employee/:id', protect, checkPermission('payroll', 'view'), payrollController.getEmployeeSalaryDetail);

// ── ADMIN PAYROLL ACTIONS ──────────────────────────────────────────────────
router.post('/approve', protect, authorize('ADMIN'), checkPermission('payroll', 'edit'), payrollController.approvePayroll);
router.post('/pay', protect, authorize('ADMIN'), checkPermission('payroll', 'edit'), payrollController.markPayrollPaid);
router.put('/employee-salary/:id', protect, authorize('ADMIN'), checkPermission('payroll', 'edit'), payrollController.updateEmployeeSalaryStructure);
router.delete('/employee-salary/:id', protect, authorize('ADMIN'), checkPermission('payroll', 'edit'), payrollController.deleteEmployeeSalaryStructure);

// ── EDIT & DELETE PAYROLL RECORDS ───────────────────────────────────────────
router.put('/:id', protect, authorize('ADMIN'), checkPermission('payroll', 'edit'), payrollController.updatePayrollRecord);
router.delete('/:id', protect, authorize('ADMIN'), checkPermission('payroll', 'edit'), payrollController.deletePayrollRecord);

// ── PAYSLIP DISPATCH ───────────────────────────────────────────────────────
router.post('/send-payslip', protect, authorize('ADMIN'), checkPermission('payroll', 'edit'), payrollController.sendPayslip);

// ── PAYROLL CONFIGURATION (WORKING DAYS, HOLIDAYS, RULES) ──────────────────
router.get('/config', protect, checkPermission('payroll', 'view'), payrollController.getPayrollConfigHandler);
router.put('/config', protect, authorize('ADMIN'), checkPermission('payroll', 'edit'), payrollController.updatePayrollConfigHandler);

// ── OVERTIME MANAGEMENT & APPROVAL ──────────────────────────────────────────
router.get('/overtime', protect, payrollController.getOvertimeRecords);
router.post('/overtime', protect, payrollController.submitOvertimeRequest);
router.post('/overtime/sync-attendance', protect, authorize('ADMIN'), payrollController.syncOvertimeFromAttendance);
router.patch('/overtime/:id/review', protect, authorize('ADMIN'), payrollController.reviewOvertimeRequest);

module.exports = router;
