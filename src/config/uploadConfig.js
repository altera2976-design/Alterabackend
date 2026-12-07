/**
 * Centralized Upload & Storage Limit Configuration
 * Configurable via environment variables for uniform enforcement across routes.
 */
const MAX_FILE_SIZE_MB = Math.max(1, Number(process.env.MAX_FILE_SIZE_MB) || 100);
const MAX_FILE_SIZE_BYTES = MAX_FILE_SIZE_MB * 1024 * 1024;

const MAX_UPLOAD_FILES = Math.max(1, Number(process.env.MAX_UPLOAD_FILES) || 20);

const MAX_TOTAL_UPLOAD_MB = Math.max(
  MAX_FILE_SIZE_MB,
  Number(process.env.MAX_TOTAL_UPLOAD_MB) || 500
);
const MAX_TOTAL_UPLOAD_BYTES = MAX_TOTAL_UPLOAD_MB * 1024 * 1024;

const ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
  'application/pdf',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/plain',
  'text/csv',
  'application/octet-stream',
]);

const ALLOWED_EXTENSIONS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.pdf',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
  '.csv',
  '.txt',
]);

module.exports = {
  MAX_FILE_SIZE_MB,
  MAX_FILE_SIZE_BYTES,
  MAX_UPLOAD_FILES,
  MAX_TOTAL_UPLOAD_MB,
  MAX_TOTAL_UPLOAD_BYTES,
  ALLOWED_MIME_TYPES,
  ALLOWED_EXTENSIONS,
};
