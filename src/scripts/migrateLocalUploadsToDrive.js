/**
 * One-time safe migration script:
 * Moves existing local fallback files under backend/uploads/ (and any legacy inline data:image payloads)
 * into their exact pinned Google Drive folders and updates MongoDB references to /api/files/drive/<id>.
 *
 * Usage: npm run drive:migrate-local
 */

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const googleDriveService = require('../services/googleDrive.service');

const Attendance = require('../models/Attendance');
const Quotation = require('../models/Quotation');
const Task = require('../models/Task');
const User = require('../models/User');
const Lead = require('../models/Lead');
const Project = require('../models/Project');
const ProjectPhoto = require('../models/ProjectPhoto');
const ProjectIssue = require('../models/ProjectIssue');
const Design = require('../models/Design');
const SiteVisit = require('../models/SiteVisit');

const BACKEND_ROOT = path.resolve(__dirname, '../..');

function guessMimeType(filePathOrName) {
  const ext = path.extname(String(filePathOrName || '')).toLowerCase();
  const map = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.pdf': 'application/pdf',
    '.doc': 'application/msword',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.xls': 'application/vnd.ms-excel',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.csv': 'text/csv',
    '.txt': 'text/plain',
  };
  return map[ext] || 'application/octet-stream';
}

function resolveLocalPath(urlStr) {
  if (!urlStr || typeof urlStr !== 'string') return null;
  if (urlStr.startsWith('http://') || urlStr.startsWith('https://') || urlStr.startsWith('data:')) return null;
  const clean = urlStr.replace(/^\/+/, '');
  if (!clean.startsWith('uploads/')) return null;
  const absPath = path.join(BACKEND_ROOT, clean);
  if (fs.existsSync(absPath) && fs.statSync(absPath).isFile()) {
    return absPath;
  }
  return null;
}

const uploadedFileCache = new Map();
const migratedDiskFiles = new Set();

async function migrateReference(rawValue, { folderType, preferredName }) {
  if (!rawValue || typeof rawValue !== 'string') return null;

  if (uploadedFileCache.has(rawValue)) {
    return uploadedFileCache.get(rawValue);
  }

  if (rawValue.startsWith('data:')) {
    const driveRes = await googleDriveService.uploadSourceToDrive({
      dataUrl: rawValue,
      fileName: preferredName || `migrated_${Date.now()}`,
      folderType,
    });
    uploadedFileCache.set(rawValue, driveRes);
    return driveRes;
  }

  const localPath = resolveLocalPath(rawValue);
  if (!localPath) return null;

  const fileName = preferredName || path.basename(localPath);
  const driveRes = await googleDriveService.uploadFileToDrive({
    filePath: localPath,
    fileName,
    mimeType: guessMimeType(localPath),
    folderType,
  });
  const result = { ...driveRes, fileUrl: `/api/files/drive/${driveRes.driveFileId}`, localPath };
  uploadedFileCache.set(rawValue, result);
  migratedDiskFiles.add(localPath);
  return result;
}

async function run() {
  const mongoUri = process.env.MONGO_URI || process.env.MONGODB_URI;
  if (!mongoUri) {
    throw new Error('MONGO_URI is not configured in backend/.env');
  }

  await mongoose.connect(mongoUri);
  console.log('✅ Connected to MongoDB');

  const capacity = await googleDriveService.getStorageCapacityInfo();
  if (!capacity.googleDrive?.configured || !capacity.googleDrive?.hasWritableQuota) {
    throw new Error('Google Drive is not writable. Check GOOGLE_OAUTH_* credentials first.');
  }
  await googleDriveService.initializeFolderStructure();

  const summary = {
    Attendance: 0,
    Quotations: 0,
    Tasks: 0,
    EmployeeDocuments: 0,
    CrmFiles: 0,
    OrphanedLocalFilesArchived: 0,
  };

  // 1. Attendance Selfies -> Attendance folder
  const attendanceDocs = await Attendance.find({
    $or: [
      { checkInSelfie: { $regex: 'uploads/' } },
      { checkOutSelfie: { $regex: 'uploads/' } },
    ],
  });
  for (const att of attendanceDocs) {
    let changed = false;
    const inRes = await migrateReference(att.checkInSelfie, { folderType: 'Attendance' });
    if (inRes) {
      att.checkInSelfie = inRes.fileUrl;
      att.checkInSelfieDriveId = inRes.driveFileId;
      changed = true;
      summary.Attendance++;
    }
    const outRes = await migrateReference(att.checkOutSelfie, { folderType: 'Attendance' });
    if (outRes) {
      att.checkOutSelfie = outRes.fileUrl;
      att.checkOutSelfieDriveId = outRes.driveFileId;
      changed = true;
      summary.Attendance++;
    }
    if (changed) await att.save();
  }

  // 2. Quotations -> Quotations folder
  const quotationDocs = await Quotation.find({});
  for (const q of quotationDocs) {
    let changed = false;
    if (Array.isArray(q.attachments)) {
      for (const att of q.attachments) {
        const res = await migrateReference(att.fileUrl, {
          folderType: 'Quotations',
          preferredName: att.originalName || att.fileName,
        });
        if (res) {
          att.fileUrl = res.fileUrl;
          att.driveFileId = res.driveFileId;
          att.driveUrl = res.driveUrl;
          att.folderType = 'Quotations';
          changed = true;
          summary.Quotations++;
        }
      }
    }
    if (Array.isArray(q.standaloneAccessories)) {
      for (const acc of q.standaloneAccessories) {
        if (acc.image) {
          const res = await migrateReference(acc.image, { folderType: 'Quotations' });
          if (res) {
            acc.image = res.fileUrl;
            changed = true;
            summary.Quotations++;
          }
        }
        if (Array.isArray(acc.images)) {
          for (let i = 0; i < acc.images.length; i++) {
            const res = await migrateReference(acc.images[i], { folderType: 'Quotations' });
            if (res) {
              acc.images[i] = res.fileUrl;
              changed = true;
              summary.Quotations++;
            }
          }
        }
      }
    }
    if (changed) await q.save();
  }

  // 3. Tasks -> Tasks folder
  const taskDocs = await Task.find({});
  for (const t of taskDocs) {
    let changed = false;
    if (t.pdfUrl) {
      const res = await migrateReference(t.pdfUrl, { folderType: 'Tasks' });
      if (res) {
        t.pdfUrl = res.fileUrl;
        changed = true;
        summary.Tasks++;
      }
    }
    if (Array.isArray(t.attachments)) {
      for (const att of t.attachments) {
        const src = att.fileUrl || att.url;
        const res = await migrateReference(src, {
          folderType: 'Tasks',
          preferredName: att.originalName || att.fileName || att.name,
        });
        if (res) {
          att.fileUrl = res.fileUrl;
          att.url = res.fileUrl;
          att.driveFileId = res.driveFileId;
          att.driveUrl = res.driveUrl;
          att.folderType = 'Tasks';
          changed = true;
          summary.Tasks++;
        }
      }
    }
    if (Array.isArray(t.statusHistory)) {
      for (const hist of t.statusHistory) {
        if (Array.isArray(hist.images)) {
          for (const img of hist.images) {
            const res = await migrateReference(img.fileUrl || img.url, {
              folderType: 'Tasks',
              preferredName: img.originalName || img.fileName,
            });
            if (res) {
              img.fileUrl = res.fileUrl;
              img.url = res.fileUrl;
              img.driveFileId = res.driveFileId;
              img.driveUrl = res.driveUrl;
              changed = true;
              summary.Tasks++;
            }
          }
        }
      }
    }
    if (changed) await t.save();
  }

  // 4. Users (Avatars & Documents) -> Employee Documents folder
  const users = await User.find({});
  for (const u of users) {
    let changed = false;
    if (u.avatar) {
      const res = await migrateReference(u.avatar, {
        folderType: 'Employee Documents',
        preferredName: `avatar_${u._id}.jpg`,
      });
      if (res) {
        u.avatar = res.fileUrl;
        changed = true;
        summary.EmployeeDocuments++;
      }
    }
    if (Array.isArray(u.documents)) {
      for (const doc of u.documents) {
        const res = await migrateReference(doc.fileUrl, {
          folderType: 'Employee Documents',
          preferredName: doc.originalName || doc.fileName,
        });
        if (res) {
          doc.fileUrl = res.fileUrl;
          doc.driveFileId = res.driveFileId;
          doc.driveUrl = res.driveUrl;
          doc.folderType = 'Employee Documents';
          changed = true;
          summary.EmployeeDocuments++;
        }
      }
    }
    if (changed) await u.save();
  }

  // 5. CRM / Projects / Photos / Designs / SiteVisits / Issues -> CRM Files folder
  const leads = await Lead.find({});
  for (const lead of leads) {
    let changed = false;
    if (Array.isArray(lead.attachments)) {
      for (const att of lead.attachments) {
        const res = await migrateReference(att.fileUrl, {
          folderType: 'CRM Files',
          preferredName: att.originalName || att.fileName,
        });
        if (res) {
          att.fileUrl = res.fileUrl;
          att.driveFileId = res.driveFileId;
          att.driveUrl = res.driveUrl;
          att.folderType = 'CRM Files';
          changed = true;
          summary.CrmFiles++;
        }
      }
    }
    if (changed) await lead.save();
  }

  const projects = await Project.find({});
  for (const p of projects) {
    let changed = false;
    if (Array.isArray(p.attachments)) {
      for (const att of p.attachments) {
        const res = await migrateReference(att.url, {
          folderType: 'CRM Files',
          preferredName: att.name,
        });
        if (res) {
          att.url = res.fileUrl;
          att.driveFileId = res.driveFileId;
          att.driveUrl = res.driveUrl;
          att.folderType = 'CRM Files';
          changed = true;
          summary.CrmFiles++;
        }
      }
    }
    if (changed) await p.save();
  }

  const photos = await ProjectPhoto.find({});
  for (const ph of photos) {
    const res = await migrateReference(ph.photoUrl, {
      folderType: 'CRM Files',
      preferredName: `site_photo_${ph._id}.jpg`,
    });
    if (res) {
      ph.photoUrl = res.fileUrl;
      ph.driveFileId = res.driveFileId;
      ph.driveUrl = res.driveUrl;
      ph.folderType = 'CRM Files';
      await ph.save();
      summary.CrmFiles++;
    }
  }

  const designs = await Design.find({});
  for (const d of designs) {
    const res = await migrateReference(d.fileUrl, {
      folderType: 'CRM Files',
      preferredName: `${(d.title || 'design').replace(/[^a-zA-Z0-9_-]/g, '_')}`,
    });
    if (res) {
      d.fileUrl = res.fileUrl;
      await d.save();
      summary.CrmFiles++;
    }
  }

  const visits = await SiteVisit.find({});
  for (const v of visits) {
    let changed = false;
    if (Array.isArray(v.sitePhotos)) {
      for (const sp of v.sitePhotos) {
        const res = await migrateReference(sp.url, { folderType: 'CRM Files' });
        if (res) {
          sp.url = res.fileUrl;
          changed = true;
          summary.CrmFiles++;
        }
      }
    }
    if (changed) await v.save();
  }

  const issues = await ProjectIssue.find({});
  for (const iss of issues) {
    if (iss.photo) {
      const res = await migrateReference(iss.photo, {
        folderType: 'CRM Files',
        preferredName: `issue_${iss.issueId || iss._id}.jpg`,
      });
      if (res) {
        iss.photo = res.fileUrl;
        await iss.save();
        summary.CrmFiles++;
      }
    }
  }

  // 6. Clean up any remaining unreferenced local upload files in uploads/{attendance_selfies,quotations,tasks,avatars}
  //    by archiving them into their corresponding Google Drive folders so nothing is lost.
  const folderMapping = [
    { dir: 'uploads/attendance_selfies', folderType: 'Attendance' },
    { dir: 'uploads/quotations', folderType: 'Quotations' },
    { dir: 'uploads/tasks', folderType: 'Tasks' },
    { dir: 'uploads/avatars', folderType: 'Employee Documents' },
  ];

  for (const entry of folderMapping) {
    const fullDir = path.join(BACKEND_ROOT, entry.dir);
    if (!fs.existsSync(fullDir)) continue;
    const files = fs.readdirSync(fullDir);
    for (const fname of files) {
      if (fname === '.gitkeep') continue;
      const absPath = path.join(fullDir, fname);
      if (!fs.statSync(absPath).isFile()) continue;

      if (!migratedDiskFiles.has(absPath)) {
        await googleDriveService.uploadFileToDrive({
          filePath: absPath,
          fileName: fname,
          mimeType: guessMimeType(absPath),
          folderType: entry.folderType,
        });
        summary.OrphanedLocalFilesArchived++;
      }
      fs.unlinkSync(absPath);
    }
  }

  console.log('\n🎉 Local-to-Google-Drive migration completed:', summary);
  await mongoose.disconnect();
}

run().catch((err) => {
  console.error('❌ Migration failed:', err);
  process.exit(1);
});
