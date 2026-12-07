const fs = require('fs');
const path = require('path');
const googleDriveService = require('../services/googleDrive.service');
const {
  MAX_FILE_SIZE_MB,
  MAX_FILE_SIZE_BYTES,
  MAX_UPLOAD_FILES,
  MAX_TOTAL_UPLOAD_MB,
  MAX_TOTAL_UPLOAD_BYTES,
} = require('../config/uploadConfig');

/**
 * GET /api/files/storage-info
 * Returns active upload limits & real storage capacity across providers
 */
exports.getStorageInfo = async (req, res, next) => {
  try {
    const capacity = await googleDriveService.getStorageCapacityInfo();
    res.status(200).json({
      success: true,
      limits: {
        maxFileSizeMB: MAX_FILE_SIZE_MB,
        maxFileSizeBytes: MAX_FILE_SIZE_BYTES,
        maxUploadFiles: MAX_UPLOAD_FILES,
        maxTotalUploadMB: MAX_TOTAL_UPLOAD_MB,
        maxTotalUploadBytes: MAX_TOTAL_UPLOAD_BYTES,
      },
      storage: capacity,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Proxy stream Google Drive file safely to authorized users
 * GET /api/files/drive/:fileId
 */
exports.getDriveFile = async (req, res, next) => {
  try {
    const { fileId } = req.params;
    if (!fileId) {
      return res.status(400).json({ success: false, message: 'Drive file ID is required' });
    }

    await googleDriveService.streamDriveFile(fileId, res);
  } catch (error) {
    next(error);
  }
};

/**
 * Upload single or multiple files (streaming to Google Drive with local fallback)
 * POST /api/files/upload
 */
exports.uploadFiles = async (req, res, next) => {
  try {
    const folderType = req.body.folderType || req.query.folderType || 'Tasks';
    const filesToUpload = [];

    // 1. Files uploaded via Multer (multipart/form-data, streamed to disk or buffer)
    if (req.files && Array.isArray(req.files) && req.files.length > 0) {
      for (const file of req.files) {
        filesToUpload.push({
          filePath: file.path,
          buffer: file.buffer,
          fileSize: file.size,
          fileName: file.originalname,
          mimeType: file.mimetype,
        });
      }
    } else if (req.file) {
      filesToUpload.push({
        filePath: req.file.path,
        buffer: req.file.buffer,
        fileSize: req.file.size,
        fileName: req.file.originalname,
        mimeType: req.file.mimetype,
      });
    }

    // 2. Base64 payload support (legacy compatibility)
    if (req.body.attachments && Array.isArray(req.body.attachments)) {
      for (const att of req.body.attachments) {
        if (att.base64Data || att.base64 || att.buffer) {
          let buffer;
          if (att.buffer) {
            buffer = Buffer.from(att.buffer);
          } else {
            const rawData = att.base64Data || att.base64;
            const cleanBase64 = rawData.replace(/^data:[^;]+;base64,/, '');
            buffer = Buffer.from(cleanBase64, 'base64');
          }
          filesToUpload.push({
            buffer,
            fileSize: buffer.length,
            fileName: att.fileName || att.name || `file_${Date.now()}`,
            mimeType: att.mimeType || att.fileType || 'application/octet-stream',
          });
        }
      }
    }

    if (filesToUpload.length === 0) {
      return res.status(400).json({ success: false, message: 'No valid files provided for upload.' });
    }

    const uploadedResults = [];
    for (const item of filesToUpload) {
      try {
        const driveMeta = await googleDriveService.uploadFileToDrive({
          filePath: item.filePath,
          buffer: item.buffer,
          fileSize: item.fileSize,
          fileName: item.fileName,
          mimeType: item.mimeType,
          folderType,
        });

        uploadedResults.push({
          fileName: driveMeta.fileName,
          originalName: item.fileName,
          driveFileId: driveMeta.driveFileId,
          driveUrl: driveMeta.driveUrl,
          fileUrl: `/api/files/drive/${driveMeta.driveFileId}`,
          mimeType: driveMeta.mimeType,
          fileSize: driveMeta.fileSize,
          folderType,
          storageProvider: 'google_drive',
          uploadedBy: req.user._id,
          uploadedByName: req.user.name,
          uploadedAt: new Date(),
        });
      } catch (driveErr) {
        console.warn(`[FileController] Drive upload fallback to local disk (${driveErr.message})`);
        const subFolder = folderType === 'Quotations' ? 'quotations' : folderType === 'Tasks' ? 'tasks' : 'general';
        const uploadsDir = path.join(__dirname, `../../uploads/${subFolder}`);
        if (!fs.existsSync(uploadsDir)) {
          fs.mkdirSync(uploadsDir, { recursive: true });
        }
        const ext = path.extname(item.fileName || '') || '';
        const safeName = `${subFolder}_${Date.now()}_${Math.random().toString(36).substring(2, 8)}${ext}`;
        const destPath = path.join(uploadsDir, safeName);
        if (item.filePath && fs.existsSync(item.filePath)) {
          fs.copyFileSync(item.filePath, destPath);
        } else if (item.buffer) {
          fs.writeFileSync(destPath, item.buffer);
        }
        const finalSize = fs.existsSync(destPath) ? fs.statSync(destPath).size : (item.fileSize || 0);
        uploadedResults.push({
          fileName: safeName,
          originalName: item.fileName,
          driveFileId: '',
          driveUrl: '',
          fileUrl: `/uploads/${subFolder}/${safeName}`,
          mimeType: item.mimeType,
          fileSize: finalSize,
          folderType,
          storageProvider: 'local_disk',
          uploadedBy: req.user._id,
          uploadedByName: req.user.name,
          uploadedAt: new Date(),
        });
      }
    }

    res.status(201).json({
      success: true,
      count: uploadedResults.length,
      data: uploadedResults,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * Delete file from Google Drive
 * DELETE /api/files/drive/:fileId
 */
exports.deleteDriveFile = async (req, res, next) => {
  try {
    const { fileId } = req.params;
    if (!fileId) {
      return res.status(400).json({ success: false, message: 'Drive file ID is required' });
    }

    const success = await googleDriveService.deleteFileFromDrive(fileId);
    res.status(200).json({
      success: true,
      message: success ? 'File deleted successfully from Drive' : 'File deletion completed with notice',
    });
  } catch (error) {
    next(error);
  }
};
