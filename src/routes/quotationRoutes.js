const express = require('express');
const router = express.Router();
const { protect, checkPermission } = require('../middleware/auth');
const quotationController = require('../controllers/quotationController');

// ── PUBLIC CLIENT ACCESS (NO JWT REQUIRED) ──────────────────────────────────
// Allows prospective clients to securely review and approve their quotation
router.get('/public/:token', quotationController.getPublicQuotation);
router.post('/public/:token/approve', quotationController.clientApproveQuotation);
router.post('/public/:token/reject', quotationController.clientRejectQuotation);

// ── PROTECTED AUTHENTICATED ROUTES ──────────────────────────────────────────
router.use(protect);

// Global settings & templates
router.get('/config', checkPermission('quotation', 'view'), quotationController.getConfig);
router.put('/config', checkPermission('quotation', 'edit'), quotationController.updateConfig);
router.post('/config/options', checkPermission('quotation', 'edit'), quotationController.addConfigOption);

// Quotation summary KPIs
router.get('/summary', checkPermission('quotation', 'view'), quotationController.getQuotationSummary);

const { handleUpload, handleUploadFields, uploadConfig } = require('../middleware/upload');

// Quotation CRUD (supports both accessory 'images' and general 'attachments' up to MAX_FILE_SIZE_MB each)
router.get('/', checkPermission('quotation', 'view'), quotationController.getQuotations);
router.post(
  '/',
  checkPermission('quotation', 'create'),
  handleUploadFields(
    [
      { name: 'images', maxCount: uploadConfig.MAX_UPLOAD_FILES },
      { name: 'attachments', maxCount: uploadConfig.MAX_UPLOAD_FILES },
    ],
    uploadConfig.MAX_UPLOAD_FILES * 2
  ),
  quotationController.createQuotation
);
router.get('/:id', checkPermission('quotation', 'view'), quotationController.getQuotationById);
router.put(
  '/:id',
  checkPermission('quotation', 'edit'),
  handleUploadFields(
    [
      { name: 'images', maxCount: uploadConfig.MAX_UPLOAD_FILES },
      { name: 'attachments', maxCount: uploadConfig.MAX_UPLOAD_FILES },
    ],
    uploadConfig.MAX_UPLOAD_FILES * 2
  ),
  quotationController.updateQuotation
);
router.delete('/:id', checkPermission('quotation', 'delete'), quotationController.deleteQuotation);

// Quotation specific actions & transactions
router.post('/:id/sync-pdf', checkPermission('quotation', 'view'), handleUpload('pdf', 1), quotationController.syncQuotationPdfToDrive);
router.get('/:id/transactions', checkPermission('quotation', 'view'), quotationController.getQuotationTransactions);
router.post('/:id/transactions', checkPermission('quotation', 'edit'), quotationController.addQuotationTransaction);
router.post('/:id/send', checkPermission('quotation', 'edit'), quotationController.sendQuotation);
router.post('/:id/convert-to-project', checkPermission('quotation', 'edit'), quotationController.convertToProject);

module.exports = router;
