const { google } = require('googleapis');
const { Readable } = require('stream');

let driveClient = null;
let activeAuthMode = 'none';
let initializedFolders = {};

const fs = require('fs');
const path = require('path');

const PINNED_FOLDER_IDS = {
  root: '19KR65gPhmxXN5uv-AYhoZwljcyXv44Rw',
  Attendance: '10vaR9dY9XYrhfGoyQ0nz9QN4JrepeB7A',
  'CRM Files': '1kEvwJ0FlB56GMvZaDCsMD224eXgU_8na',
  CRM: '1kEvwJ0FlB56GMvZaDCsMD224eXgU_8na',
  'Employee Documents': '1SN8qGB0v1Lpz3HiJyrl_naTTigEScSkd',
  EmployeeDocuments: '1SN8qGB0v1Lpz3HiJyrl_naTTigEScSkd',
  'Offer Letters': '1yoG1t6zJHn8qiCUuqSgWE4j2kigA3rKd',
  OfferLetters: '1yoG1t6zJHn8qiCUuqSgWE4j2kigA3rKd',
  Quotations: '13ul_HAH1cdnzol8hcChiEWZ8hqgSvK1A',
  Tasks: '1pZ8gRW1X5J3VO5pJvK1owZ-GumoGz60B',
};

const resetDriveClient = () => {
  driveClient = null;
  activeAuthMode = 'none';
};

/**
 * Initialize Google Drive API Client.
 * Priority 1: OAuth2 User Refresh Token (uses real Google account 15GB+ Drive storage quota)
 * Priority 2: Service Account KeyFile / Env (for reading shared files or Google Workspace Shared Drives)
 */
const getDriveClient = () => {
  if (driveClient) return driveClient;

  // 1. OAuth2 User Credentials (Recommended — avoids Service Account 0-byte quota restriction)
  const oauthClientId = (process.env.GOOGLE_OAUTH_CLIENT_ID || '').trim();
  const oauthClientSecret = (process.env.GOOGLE_OAUTH_CLIENT_SECRET || '').trim();
  const oauthRefreshToken = (process.env.GOOGLE_OAUTH_REFRESH_TOKEN || '').trim();
  const oauthRedirectUri = (
    process.env.GOOGLE_OAUTH_REDIRECT_URI || 'http://localhost:53682/oauth2callback'
  ).trim();

  if (oauthClientId && oauthClientSecret && oauthRefreshToken) {
    try {
      const oauth2Client = new google.auth.OAuth2(
        oauthClientId,
        oauthClientSecret,
        oauthRedirectUri
      );
      oauth2Client.setCredentials({
        refresh_token: oauthRefreshToken,
      });
      driveClient = google.drive({ version: 'v3', auth: oauth2Client });
      activeAuthMode = 'oauth2';
      console.log('[GoogleDriveService] Authenticated using OAuth2 user refresh token.');
      return driveClient;
    } catch (oauthErr) {
      console.error('[GoogleDriveService] Error initializing OAuth2 Drive client:', oauthErr.message);
    }
  }

  // 2. Service Account JSON keyFile in backend root or config folder
  const possibleJsonPaths = [
    path.join(__dirname, '../../service-account.json'),
    path.join(__dirname, '../../google-service-account.json'),
    path.join(__dirname, '../config/service-account.json'),
  ];

  for (const jsonPath of possibleJsonPaths) {
    if (fs.existsSync(jsonPath)) {
      try {
        const rawContent = fs.readFileSync(jsonPath, 'utf8');
        const keyData = JSON.parse(rawContent);
        if (keyData.private_key) {
          keyData.private_key = keyData.private_key.replace(/\\n/g, '\n');
        }

        const auth = new google.auth.GoogleAuth({
          credentials: keyData,
          scopes: ['https://www.googleapis.com/auth/drive'],
        });
        driveClient = google.drive({ version: 'v3', auth });
        activeAuthMode = 'service_account';
        console.log(`[GoogleDriveService] Authenticated using keyFile: ${path.basename(jsonPath)}`);
        return driveClient;
      } catch (err) {
        console.error(`[GoogleDriveService] Error loading keyFile ${jsonPath}:`, err.message);
      }
    }
  }

  // 3. Fallback to Service Account Environment Variables (GOOGLE_CLIENT_EMAIL, GOOGLE_PRIVATE_KEY)
  const clientEmail = process.env.GOOGLE_CLIENT_EMAIL;
  let privateKey = process.env.GOOGLE_PRIVATE_KEY;

  if (!clientEmail || !privateKey) {
    console.warn(
      '[GoogleDriveService] Warning: Neither OAuth2 (GOOGLE_OAUTH_*) nor Service Account credentials configured.'
    );
    return null;
  }

  try {
    let cleanKey = privateKey.trim();
    cleanKey = cleanKey.replace(/\r/g, '');
    cleanKey = cleanKey.replace(/^["'\s]+|["'\s]+$/g, '');
    cleanKey = cleanKey.replace(/\\n/g, '\n');

    const auth = new google.auth.JWT(
      clientEmail,
      null,
      cleanKey,
      ['https://www.googleapis.com/auth/drive']
    );

    driveClient = google.drive({ version: 'v3', auth });
    activeAuthMode = 'service_account';
    return driveClient;
  } catch (error) {
    console.error('[GoogleDriveService] Failed to initialize Google Drive JWT Client:', error.message);
    return null;
  }
};

/**
 * Create or reuse a folder in Google Drive
 */
const createDriveFolderIfNeeded = async (folderName, parentFolderId = null) => {
  const drive = getDriveClient();
  if (!drive) return null;

  try {
    let query = `name = '${folderName}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`;
    if (parentFolderId) {
      query += ` and '${parentFolderId}' in parents`;
    }

    const res = await drive.files.list({
      q: query,
      fields: 'files(id, name, owners(emailAddress,me))',
      spaces: 'drive',
      supportsAllDrives: true,
      includeItemsFromAllDrives: true,
    });

    if (res.data.files && res.data.files.length > 0) {
      // In OAuth2 mode, prefer folder owned directly by the authenticated user (me === true).
      // In Service Account mode, prefer folder shared from a real Google user (me === false).
      const preferred = res.data.files.find((f) =>
        Array.isArray(f.owners) &&
        f.owners.some((o) =>
          activeAuthMode === 'oauth2' ? o && o.me === true : o && o.me === false
        )
      );
      return (preferred || res.data.files[0]).id;
    }

    // Folder does not exist; create it
    const fileMetadata = {
      name: folderName,
      mimeType: 'application/vnd.google-apps.folder',
    };
    if (parentFolderId) {
      fileMetadata.parents = [parentFolderId];
    }

    const folder = await drive.files.create({
      requestBody: fileMetadata,
      fields: 'id, name',
      supportsAllDrives: true,
    });

    return folder.data.id;
  } catch (error) {
    console.error(`[GoogleDriveService] Error resolving/creating folder "${folderName}":`, error.message);
    return null;
  }
};

/**
 * Ensure full Altera Interior CRM folder hierarchy exists
 */
const initializeFolderStructure = async () => {
  const drive = getDriveClient();
  if (!drive) {
    console.warn('[GoogleDriveService] Skipping folder initialization due to missing Drive credentials.');
    return initializedFolders;
  }

  try {
    // 1. Root folder (env override -> pinned Altera Interior CRM folder -> lookup/create)
    let rootFolderId = process.env.GOOGLE_DRIVE_ROOT_FOLDER_ID || PINNED_FOLDER_IDS.root;
    if (!rootFolderId) {
      rootFolderId = await createDriveFolderIfNeeded('Altera Interior CRM').catch((err) => {
        console.warn('[GoogleDriveService] Unable to create root folder:', err.message);
        return null;
      });
    }
    if (rootFolderId) process.env.GOOGLE_DRIVE_ROOT_FOLDER_ID = rootFolderId;
    initializedFolders.root = rootFolderId;

    // 2. Subfolders (exact pinned folder IDs unless explicitly overridden by env)
    const folderSpecs = [
      { key: 'Tasks', envKey: 'GOOGLE_DRIVE_TASKS_FOLDER_ID', name: 'Tasks' },
      { key: 'Attendance', envKey: 'GOOGLE_DRIVE_ATTENDANCE_FOLDER_ID', name: 'Attendance' },
      { key: 'Quotations', envKey: 'GOOGLE_DRIVE_QUOTATIONS_FOLDER_ID', name: 'Quotations' },
      { key: 'Offer Letters', envKey: 'GOOGLE_DRIVE_OFFER_LETTERS_FOLDER_ID', name: 'Offer Letters' },
      { key: 'CRM Files', envKey: 'GOOGLE_DRIVE_CRM_FOLDER_ID', name: 'CRM Files' },
      { key: 'Employee Documents', envKey: 'GOOGLE_DRIVE_EMPLOYEE_DOCUMENTS_FOLDER_ID', name: 'Employee Documents' },
    ];

    for (const spec of folderSpecs) {
      let subFolderId = process.env[spec.envKey] || PINNED_FOLDER_IDS[spec.key];
      if (!subFolderId && rootFolderId) {
        subFolderId = await createDriveFolderIfNeeded(spec.name, rootFolderId).catch((err) => {
          console.warn(`[GoogleDriveService] Unable to create ${spec.name} folder:`, err.message);
          return null;
        });
      }
      if (subFolderId) process.env[spec.envKey] = subFolderId;
      initializedFolders[spec.key] = subFolderId;
    }

    console.log('[GoogleDriveService] Folder structure initialized:', initializedFolders);
    return initializedFolders;
  } catch (error) {
    console.error('[GoogleDriveService] Error initializing folder structure:', error.message);
    return initializedFolders;
  }
};

/**
 * Get folder ID by folderType string e.g. "Tasks", "Attendance", "CRM Files"
 */
const getFolderId = (folderType) => {
  const envMap = {
    Tasks: process.env.GOOGLE_DRIVE_TASKS_FOLDER_ID,
    Attendance: process.env.GOOGLE_DRIVE_ATTENDANCE_FOLDER_ID,
    Quotations: process.env.GOOGLE_DRIVE_QUOTATIONS_FOLDER_ID,
    'Offer Letters': process.env.GOOGLE_DRIVE_OFFER_LETTERS_FOLDER_ID,
    OfferLetters: process.env.GOOGLE_DRIVE_OFFER_LETTERS_FOLDER_ID,
    'CRM Files': process.env.GOOGLE_DRIVE_CRM_FOLDER_ID,
    CRM: process.env.GOOGLE_DRIVE_CRM_FOLDER_ID,
    'Employee Documents': process.env.GOOGLE_DRIVE_EMPLOYEE_DOCUMENTS_FOLDER_ID,
    EmployeeDocuments: process.env.GOOGLE_DRIVE_EMPLOYEE_DOCUMENTS_FOLDER_ID,
  };

  return (
    envMap[folderType] ||
    initializedFolders[folderType] ||
    PINNED_FOLDER_IDS[folderType] ||
    process.env.GOOGLE_DRIVE_ROOT_FOLDER_ID ||
    PINNED_FOLDER_IDS.root
  );
};

/**
 * Upload file stream (from disk path) or buffer to Google Drive
 */
const uploadFileToDrive = async ({ filePath, buffer, fileSize, fileName, mimeType, folderType, folderId }) => {
  const drive = getDriveClient();
  if (!drive) {
    throw new Error('Google Drive service is not configured or authenticated.');
  }

  const targetFolderId = folderId || getFolderId(folderType);
  if (!targetFolderId) {
    console.warn(`[GoogleDriveService] No folder ID resolved for type "${folderType}". Uploading to Drive root.`);
  }

  const fileMetadata = {
    name: fileName,
  };
  if (targetFolderId) {
    fileMetadata.parents = [targetFolderId];
  }

  const bodyStream = filePath ? fs.createReadStream(filePath) : Readable.from(buffer);
  const resolvedSize = fileSize || (filePath && fs.existsSync(filePath) ? fs.statSync(filePath).size : buffer ? buffer.length : 0);

  const media = {
    mimeType: mimeType || 'application/octet-stream',
    body: bodyStream,
  };

  const response = await drive.files.create({
    requestBody: fileMetadata,
    media: media,
    fields: 'id, name, webViewLink, webContentLink, mimeType, size',
    supportsAllDrives: true,
  });

  const data = response.data;
  return {
    driveFileId: data.id,
    driveUrl: data.webViewLink || data.webContentLink || `https://drive.google.com/file/d/${data.id}/view`,
    fileName: data.name,
    mimeType: data.mimeType || mimeType,
    fileSize: data.size ? Number(data.size) : resolvedSize,
    folderType: folderType || 'General',
  };
};

/**
 * Inspect actual Google Drive + local server storage capacity & quota
 */
const getStorageCapacityInfo = async () => {
  const uploadsDir = path.join(__dirname, '../../uploads');
  let localDisk = { path: uploadsDir, freeBytes: null, totalBytes: null, usedBytes: null };
  try {
    if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });
    if (typeof fs.statfsSync === 'function') {
      const stat = fs.statfsSync(uploadsDir);
      const totalBytes = Number(stat.blocks) * Number(stat.bsize);
      const freeBytes = Number(stat.bavail) * Number(stat.bsize);
      localDisk = {
        path: uploadsDir,
        totalBytes,
        freeBytes,
        usedBytes: Math.max(0, totalBytes - freeBytes),
      };
    }
  } catch (err) {
    localDisk.error = err.message;
  }

  let googleDrive = { configured: false };
  const drive = getDriveClient();
  if (drive) {
    try {
      const [aboutRes, drivesRes] = await Promise.all([
        drive.about.get({ fields: 'user(displayName,emailAddress),storageQuota' }),
        drive.drives.list().catch(() => ({ data: { drives: [] } })),
      ]);
      const quota = aboutRes.data?.storageQuota || {};
      const limitBytes = quota.limit !== undefined ? Number(quota.limit) : null;
      const usageBytes = Number(quota.usage || 0);
      googleDrive = {
        configured: true,
        authMode: activeAuthMode,
        accountEmail: aboutRes.data?.user?.emailAddress || '',
        serviceAccountEmail: activeAuthMode === 'service_account' ? (aboutRes.data?.user?.emailAddress || '') : '',
        quotaLimitBytes: limitBytes,
        quotaUsageBytes: usageBytes,
        quotaFreeBytes: limitBytes && limitBytes > 0 ? Math.max(0, limitBytes - usageBytes) : 0,
        hasWritableQuota:
          activeAuthMode === 'oauth2'
            ? limitBytes === null || limitBytes > usageBytes
            : (limitBytes && limitBytes > usageBytes) ||
              (Array.isArray(drivesRes.data?.drives) && drivesRes.data.drives.length > 0),
        sharedDrivesCount: Array.isArray(drivesRes.data?.drives) ? drivesRes.data.drives.length : 0,
        activeRootFolderId: initializedFolders.root || process.env.GOOGLE_DRIVE_ROOT_FOLDER_ID || null,
        quotationsFolderId: getFolderId('Quotations') || null,
      };
    } catch (err) {
      googleDrive = { configured: true, error: err.message };
    }
  }

  return { googleDrive, localDisk };
};

/**
 * Delete a file from Google Drive safely
 */
const deleteFileFromDrive = async (driveFileId) => {
  if (!driveFileId) return false;
  const drive = getDriveClient();
  if (!drive) return false;

  try {
    await drive.files.delete({ fileId: driveFileId, supportsAllDrives: true });
    return true;
  } catch (error) {
    // 404 means already deleted; log and swallow safely
    if (error.code === 404 || error.status === 404) {
      console.warn(`[GoogleDriveService] File ${driveFileId} was not found on Drive (already deleted).`);
      return true;
    }
    console.error(`[GoogleDriveService] Failed to delete file ${driveFileId}:`, error.message);
    return false;
  }
};

/**
 * Get File metadata
 */
const getDriveFileMetadata = async (driveFileId) => {
  const drive = getDriveClient();
  if (!drive) throw new Error('Google Drive service not configured.');

  const res = await drive.files.get({
    fileId: driveFileId,
    fields: 'id, name, mimeType, size, webViewLink, webContentLink',
    supportsAllDrives: true,
  });

  return res.data;
};

/**
 * Pipe Google Drive file stream into an express response object
 */
const streamDriveFile = async (driveFileId, res) => {
  const drive = getDriveClient();
  if (!drive) {
    return res.status(500).json({ success: false, message: 'Google Drive service unavailable' });
  }

  try {
    const meta = await getDriveFileMetadata(driveFileId);
    if (meta.mimeType) {
      res.setHeader('Content-Type', meta.mimeType);
    }
    if (meta.name) {
      res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(meta.name)}"`);
    }

    const driveStream = await drive.files.get(
      { fileId: driveFileId, alt: 'media', supportsAllDrives: true },
      { responseType: 'stream' }
    );

    driveStream.data
      .on('error', (err) => {
        console.error('[GoogleDriveService] Stream error:', err.message);
        if (!res.headersSent) {
          res.status(500).json({ success: false, message: 'Error streaming file content' });
        }
      })
      .pipe(res);
  } catch (error) {
    console.error(`[GoogleDriveService] Error fetching file ${driveFileId}:`, error.message);
    if (!res.headersSent) {
      if (error.code === 404 || error.status === 404) {
        return res.status(404).json({ success: false, message: 'File not found on Google Drive' });
      }
      return res.status(500).json({ success: false, message: 'Failed to access Google Drive file' });
    }
  }
};

/**
 * Extract Google Drive file ID from a proxy URL (/api/files/drive/:id) or Drive URL
 */
const extractDriveFileId = (value) => {
  if (!value || typeof value !== 'string') return '';
  const proxyMatch = value.match(/\/api\/files\/drive\/([a-zA-Z0-9_-]+)/);
  if (proxyMatch) return proxyMatch[1];
  const viewMatch = value.match(/\/file\/d\/([a-zA-Z0-9_-]+)/);
  if (viewMatch) return viewMatch[1];
  const openMatch = value.match(/[?&]id=([a-zA-Z0-9_-]+)/);
  if (openMatch && value.includes('drive.google.com')) return openMatch[1];
  return '';
};

/**
 * Upload a Multer file, Buffer, base64 string, or data: URI directly into the target Drive folder
 */
const uploadSourceToDrive = async ({ file, dataUrl, base64, buffer, fileName, mimeType, folderType }) => {
  if (file) {
    const driveRes = await uploadFileToDrive({
      filePath: file.path,
      buffer: file.buffer,
      fileSize: file.size,
      fileName: fileName || file.originalname || `file_${Date.now()}`,
      mimeType: mimeType || file.mimetype || 'application/octet-stream',
      folderType,
    });
    return {
      ...driveRes,
      originalName: file.originalname || driveRes.fileName,
      fileUrl: `/api/files/drive/${driveRes.driveFileId}`,
    };
  }

  let resolvedBuffer = buffer || null;
  let resolvedMime = mimeType || 'application/octet-stream';

  const rawText = dataUrl || base64;
  if (!resolvedBuffer && typeof rawText === 'string' && rawText.trim()) {
    const dataUriMatch = rawText.match(/^data:([^;]+);base64,(.+)$/s);
    if (dataUriMatch) {
      resolvedMime = mimeType || dataUriMatch[1] || resolvedMime;
      resolvedBuffer = Buffer.from(dataUriMatch[2], 'base64');
    } else {
      const cleanB64 = rawText.replace(/^data:[^;]+;base64,/, '');
      resolvedBuffer = Buffer.from(cleanB64, 'base64');
    }
  }

  if (!resolvedBuffer || resolvedBuffer.length === 0) {
    throw new Error('Empty file payload provided for Google Drive upload.');
  }

  const extFromMime =
    resolvedMime === 'application/pdf'
      ? '.pdf'
      : resolvedMime === 'image/png'
      ? '.png'
      : resolvedMime === 'image/webp'
      ? '.webp'
      : resolvedMime.startsWith('image/')
      ? '.jpg'
      : '';
  const finalFileName = fileName || `file_${Date.now()}${extFromMime}`;

  const driveRes = await uploadFileToDrive({
    buffer: resolvedBuffer,
    fileSize: resolvedBuffer.length,
    fileName: finalFileName,
    mimeType: resolvedMime,
    folderType,
  });

  return {
    ...driveRes,
    originalName: finalFileName,
    fileUrl: `/api/files/drive/${driveRes.driveFileId}`,
  };
};

module.exports = {
  PINNED_FOLDER_IDS,
  getDriveClient,
  resetDriveClient,
  createDriveFolderIfNeeded,
  initializeFolderStructure,
  getFolderId,
  uploadFileToDrive,
  uploadSourceToDrive,
  extractDriveFileId,
  deleteFileFromDrive,
  getDriveFileMetadata,
  streamDriveFile,
  getStorageCapacityInfo,
};
