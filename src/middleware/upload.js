const multer = require('multer');
const path = require('path');
const os = require('os');
const fs = require('fs');
const {
  MAX_FILE_SIZE_MB,
  MAX_FILE_SIZE_BYTES,
  MAX_UPLOAD_FILES,
  MAX_TOTAL_UPLOAD_MB,
  MAX_TOTAL_UPLOAD_BYTES,
  ALLOWED_MIME_TYPES,
  ALLOWED_EXTENSIONS,
} = require('../config/uploadConfig');

const TEMP_UPLOAD_DIR = path.join(os.tmpdir(), 'altera-crm-uploads');
if (!fs.existsSync(TEMP_UPLOAD_DIR)) {
  fs.mkdirSync(TEMP_UPLOAD_DIR, { recursive: true });
}

const fileFilter = (req, file, cb) => {
  const ext = path.extname(file.originalname || '').toLowerCase();
  const mimeType = String(file.mimetype || '').toLowerCase();

  if (ALLOWED_MIME_TYPES.has(mimeType) || ALLOWED_EXTENSIONS.has(ext)) {
    cb(null, true);
  } else {
    const err = new Error(
      `Unsupported file type (${ext || mimeType}). Allowed: JPG, JPEG, PNG, WEBP, PDF, DOC, DOCX, XLS, XLSX, CSV, TXT.`
    );
    err.statusCode = 400;
    cb(err, false);
  }
};

// Stream large uploads (up to 100MB per file) to OS temp disk rather than buffering in Node RAM
const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    try {
      if (!fs.existsSync(TEMP_UPLOAD_DIR)) {
        fs.mkdirSync(TEMP_UPLOAD_DIR, { recursive: true });
      }
      cb(null, TEMP_UPLOAD_DIR);
    } catch (err) {
      cb(err);
    }
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const uniqueSuffix = `${Date.now()}-${Math.round(Math.random() * 1e9)}`;
    cb(null, `upload-${uniqueSuffix}${ext}`);
  },
});

const upload = multer({
  storage,
  fileFilter,
  limits: {
    fileSize: MAX_FILE_SIZE_BYTES,
    files: MAX_UPLOAD_FILES,
  },
});

/**
 * Safely collect all Multer file objects whether req.files is an Array or Field Map
 */
function flattenReqFiles(files) {
  if (!files) return [];
  if (Array.isArray(files)) return files;
  return Object.values(files).flat().filter(Boolean);
}

/**
 * Safely remove temporary files created by Multer diskStorage
 */
function cleanupTempFiles(reqOrFiles) {
  const raw = reqOrFiles && (reqOrFiles.files || reqOrFiles.file)
    ? [...flattenReqFiles(reqOrFiles.files), ...(reqOrFiles.file ? [reqOrFiles.file] : [])]
    : flattenReqFiles(reqOrFiles);

  for (const f of raw) {
    if (f && f.path && fs.existsSync(f.path)) {
      fs.unlink(f.path, () => {});
    }
  }
}

/**
 * Validate total combined payload size across multiple attachments & auto-cleanup temp files on response finish
 */
function finalizeUploadValidation(req, res, next) {
  res.on('finish', () => cleanupTempFiles(req));
  res.on('close', () => cleanupTempFiles(req));

  const allFiles = [
    ...flattenReqFiles(req.files),
    ...(req.file ? [req.file] : []),
  ];

  const totalBytes = allFiles.reduce((sum, f) => sum + Number(f.size || 0), 0);
  if (totalBytes > MAX_TOTAL_UPLOAD_BYTES) {
    cleanupTempFiles(allFiles);
    return res.status(413).json({
      success: false,
      message: `Total upload size exceeds maximum request limit of ${MAX_TOTAL_UPLOAD_MB}MB.`,
    });
  }
  return next();
}

function handleMulterError(err, maxCount, res) {
  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({
        success: false,
        message: `Payload too large. Maximum file upload size is ${MAX_FILE_SIZE_MB}MB per file.`,
      });
    }
    if (err.code === 'LIMIT_FILE_COUNT') {
      return res.status(413).json({
        success: false,
        message: `Maximum ${maxCount} files allowed per upload request.`,
      });
    }
    return res.status(413).json({
      success: false,
      message: `Upload error: ${err.message}`,
    });
  }
  if (err.statusCode) {
    return res.status(err.statusCode).json({
      success: false,
      message: err.message,
    });
  }
  return res.status(400).json({
    success: false,
    message: err.message || 'File upload failed.',
  });
}

/**
 * Middleware wrapper for a single field array (e.g. 'attachments', 'files', 'images')
 */
const handleUpload = (fieldname = 'attachments', maxCount = MAX_UPLOAD_FILES) => {
  return (req, res, next) => {
    const uploadMiddleware = upload.array(fieldname, maxCount);
    uploadMiddleware(req, res, (err) => {
      if (err) {
        cleanupTempFiles(req);
        return handleMulterError(err, maxCount, res);
      }
      return finalizeUploadValidation(req, res, next);
    });
  };
};

/**
 * Middleware wrapper for multiple named file fields (e.g. quotations 'images' + 'attachments')
 */
const handleUploadFields = (fields = [], maxTotalCount = MAX_UPLOAD_FILES) => {
  return (req, res, next) => {
    const uploadMiddleware = upload.fields(fields);
    uploadMiddleware(req, res, (err) => {
      if (err) {
        cleanupTempFiles(req);
        return handleMulterError(err, maxTotalCount, res);
      }
      return finalizeUploadValidation(req, res, next);
    });
  };
};

module.exports = upload;
module.exports.upload = upload;
module.exports.handleUpload = handleUpload;
module.exports.handleUploadFields = handleUploadFields;
module.exports.cleanupTempFiles = cleanupTempFiles;
module.exports.flattenReqFiles = flattenReqFiles;
module.exports.TEMP_UPLOAD_DIR = TEMP_UPLOAD_DIR;
module.exports.uploadConfig = {
  MAX_FILE_SIZE_MB,
  MAX_FILE_SIZE_BYTES,
  MAX_UPLOAD_FILES,
  MAX_TOTAL_UPLOAD_MB,
  MAX_TOTAL_UPLOAD_BYTES,
};
