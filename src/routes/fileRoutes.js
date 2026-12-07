const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/auth');
const { handleUpload, uploadConfig } = require('../middleware/upload');
const fileController = require('../controllers/fileController');

// GET configured upload limits & real storage quota info
router.get('/storage-info', protect, fileController.getStorageInfo);

// GET file stream from Google Drive (authenticated user)
router.get('/drive/:fileId', protect, fileController.getDriveFile);

// POST upload files to Google Drive (with local fallback, up to MAX_FILE_SIZE_MB per file)
router.post('/upload', protect, handleUpload('files', uploadConfig.MAX_UPLOAD_FILES), fileController.uploadFiles);

// DELETE file from Google Drive
router.delete('/drive/:fileId', protect, fileController.deleteDriveFile);

module.exports = router;
