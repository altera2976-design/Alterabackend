const express = require('express');
const router = express.Router();
const { protect, checkPermission } = require('../middleware/auth');
const { handleUpload, handleUploadFields, uploadConfig } = require('../middleware/upload');
const projectController = require('../controllers/projectController');

router.use(protect); // All project routes require auth

// Projects list & create (supports optional cover image + multiple project images -> Google Drive CRM Files)
router.route('/')
  .get(projectController.getProjects)
  .post(
    checkPermission('projects', 'create'),
    handleUploadFields(
      [
        { name: 'image', maxCount: 1 },
        { name: 'photos', maxCount: 10 },
        { name: 'images', maxCount: 10 },
      ],
      15
    ),
    projectController.createProject
  );

// Convert Quotation to Project
router.post('/convert-quotation/:quotationId', checkPermission('projects', 'create'), projectController.convertQuotationToProject);

// Single project operations
router.route('/:id')
  .get(checkPermission('projects', 'view'), projectController.getProject)
  .put(checkPermission('projects', 'edit'), handleUpload('image', 1), projectController.updateProject)
  .delete(checkPermission('projects', 'delete'), projectController.deleteProject);

// Team assignments
router.post('/:id/team', checkPermission('projects', 'assign'), projectController.assignTeamMember);
router.delete('/:id/team/:userId', checkPermission('projects', 'edit'), projectController.removeTeamMember);

// Project files & attachments (uploaded to Google Drive -> CRM Files)
router.post(
  '/:id/files',
  checkPermission('projects', 'edit'),
  handleUploadFields(
    [
      { name: 'files', maxCount: uploadConfig.MAX_UPLOAD_FILES },
      { name: 'file', maxCount: 1 },
    ],
    uploadConfig.MAX_UPLOAD_FILES + 1
  ),
  projectController.uploadProjectFile
);
router.delete('/:id/files/:fileId', checkPermission('projects', 'delete'), projectController.deleteProjectFile);

// Progress & site photos (uploaded to Google Drive -> CRM Files)
router.post(
  '/:id/photos',
  checkPermission('projects', 'edit'),
  handleUploadFields(
    [
      { name: 'photo', maxCount: 1 },
      { name: 'photos', maxCount: 10 },
    ],
    10
  ),
  projectController.uploadProgressPhoto
);
router.get('/:id/photos', checkPermission('projects', 'view'), projectController.getProjectPhotos);
router.delete('/:id/photos/:photoId', checkPermission('projects', 'edit'), projectController.deleteProjectPhoto);

// Activity timeline & attendance
router.get('/:id/timeline', checkPermission('projects', 'view'), projectController.getProjectTimeline);
router.get('/:id/attendance', checkPermission('projects', 'view'), projectController.getProjectAttendance);

module.exports = router;
