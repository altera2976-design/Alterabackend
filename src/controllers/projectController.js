const Project = require("../models/Project");
const Task = require("../models/Task");
const ProjectPhoto = require("../models/ProjectPhoto");
const ProjectIssue = require("../models/ProjectIssue");
const AuditLog = require("../models/AuditLog");
const Notification = require("../models/Notification");
const Attendance = require("../models/Attendance");
const Quotation = require("../models/Quotation");
const User = require("../models/User");
const googleDriveService = require("../services/googleDrive.service");

// Helper: check if requester has administrative privileges
const checkIsAdmin = (user) => {
  if (!user) return false;
  const role = (user.role || "").toUpperCase();
  const email = (user.email || "").toLowerCase();
  const superEmail = (
    process.env.SUPER_ADMIN_EMAIL || "alterakitcheninteriorr@gmail.com"
  ).toLowerCase();
  if (
    role === "SUPER_ADMIN" ||
    role === "SUPERADMIN" ||
    email === superEmail ||
    user.employeeId === "EMP001"
  ) {
    return true;
  }
  return (
    (role === "ADMIN" || role.includes("ADMIN")) &&
    user.isAdminPanelEnabled === true
  );
};

// Helper: generate unique project ID without collision
const generateProjectId = async (customId) => {
  if (customId && typeof customId === "string" && customId.trim()) {
    return customId.trim();
  }
  const latestProject = await Project.findOne({}, { projectId: 1 }).sort({
    createdAt: -1,
  });
  let nextNum = 1;
  if (latestProject && latestProject.projectId) {
    const match = latestProject.projectId.match(/\d+/);
    if (match) {
      nextNum = parseInt(match[0], 10) + 1;
    }
  }
  let candidate = `PR-${String(nextNum).padStart(5, "0")}`;
  while (await Project.exists({ projectId: candidate })) {
    nextNum++;
    candidate = `PR-${String(nextNum).padStart(5, "0")}`;
  }
  return candidate;
};

// Helper: emit socket event if io available
const emitSocket = (req, event, data) => {
  try {
    const io = req.app.get("io");
    if (io) {
      io.emit(event, data);
    }
  } catch (err) {
    console.error("Socket emit error:", err.message);
  }
};

// Helper: create audit log entry
const logAudit = async ({
  req,
  action,
  project,
  description,
  oldValue,
  newValue,
  attachment,
}) => {
  try {
    await AuditLog.create({
      userId: req.user._id,
      userName: req.user.name,
      userRole: req.user.role,
      action,
      projectId: project?._id,
      projectName: project?.name,
      description,
      attachment,
      oldValue,
      newValue,
    });
  } catch (err) {
    console.error("AuditLog creation error:", err.message);
  }
};

/**
 * GET /api/projects
 * Admin: all projects (search & filter)
 * Employee: ONLY assigned projects (financials stripped)
 */
exports.getProjects = async (req, res, next) => {
  try {
    const isAdmin = checkIsAdmin(req.user);
    const { search, status, priority, type, employeeId } = req.query;

    const filter = {};

    if (!isAdmin) {
      // Non-admins see projects where they are assigned, project manager, or creator
      filter.$or = [
        { "assignedTeam.userId": req.user._id },
        { "projectManager.userId": req.user._id },
        { createdBy: req.user._id },
      ];
    } else if (employeeId) {
      filter.$or = [
        { "assignedTeam.userId": employeeId },
        { "projectManager.userId": employeeId },
        { createdBy: employeeId },
      ];
    }

    if (status && status !== "All") {
      filter.status = status;
    }

    if (priority && priority !== "All") {
      filter.priority = priority;
    }

    if (type && type !== "All") {
      filter.projectType = type;
    }

    if (search) {
      const searchRegex = new RegExp(search, "i");
      filter.$and = filter.$and || [];
      filter.$and.push({
        $or: [
          { name: searchRegex },
          { projectId: searchRegex },
          { client: searchRegex },
          { projectAddress: searchRegex },
          { "assignedTeam.name": searchRegex },
        ],
      });
    }

    const projects = await Project.find(filter).sort({ createdAt: -1 });

    // Sanitize for employees (unless admin or project creator/manager)
    const formatted = projects.map((p) => {
      if (!isAdmin) {
        const isOwnerOrPM =
          (p.createdBy && p.createdBy.toString() === req.user._id.toString()) ||
          (p.projectManager &&
            p.projectManager.userId?.toString() === req.user._id.toString());
        if (isOwnerOrPM) {
          return p;
        }
        return p.toEmployeeJSON();
      }
      return p;
    });

    res.status(200).json({
      success: true,
      count: formatted.length,
      data: formatted,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/projects/:id
 * Admin: full project
 * Employee: assigned only, financials stripped
 */
exports.getProject = async (req, res, next) => {
  try {
    const project = await Project.findById(req.params.id);
    if (!project) {
      return res
        .status(404)
        .json({ success: false, message: "Project not found" });
    }

    const isAdmin = checkIsAdmin(req.user);
    if (!isAdmin) {
      const isAssigned =
        project.assignedTeam?.some(
          (member) => member.userId?.toString() === req.user._id.toString(),
        ) ||
        (project.projectManager &&
          project.projectManager.userId?.toString() ===
            req.user._id.toString()) ||
        (project.createdBy &&
          project.createdBy.toString() === req.user._id.toString());

      if (!isAssigned) {
        return res.status(403).json({
          success: false,
          message: "Access denied. You are not assigned to this project.",
        });
      }

      const isOwnerOrPM =
        (project.createdBy &&
          project.createdBy.toString() === req.user._id.toString()) ||
        (project.projectManager &&
          project.projectManager.userId?.toString() ===
            req.user._id.toString());

      return res.status(200).json({
        success: true,
        data: isOwnerOrPM ? project : project.toEmployeeJSON(),
      });
    }

    res.status(200).json({
      success: true,
      data: project,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/projects
 * Admin only
 */
exports.createProject = async (req, res, next) => {
  try {
    const projectId = await generateProjectId(req.body.projectId);

    // Default projectManager to creator if not provided
    let projectManager = req.body.projectManager;
    if (!projectManager || !projectManager.userId) {
      projectManager = {
        userId: req.user._id,
        name: req.user.name || "Admin",
        email: req.user.email || "",
        phone: req.user.phone || "",
      };
    }

    // Ensure creator is present in assignedTeam
    let assignedTeam = Array.isArray(req.body.assignedTeam)
      ? [...req.body.assignedTeam]
      : [];
    const hasCreator = assignedTeam.some(
      (m) => m.userId && m.userId.toString() === req.user._id.toString(),
    );
    if (!hasCreator) {
      assignedTeam.push({
        userId: req.user._id,
        name: req.user.name || "Admin",
        email: req.user.email || "",
        phone: req.user.phone || "",
        role: "Project Manager",
        assignedAt: new Date(),
      });
    }

    const projectData = {
      ...req.body,
      projectId,
      projectType: Project.normalizeProjectType
        ? Project.normalizeProjectType(req.body.projectType)
        : req.body.projectType || "Interior",
      projectManager,
      assignedTeam,
      createdBy: req.user._id,
    };

    // Calculate initial tasks count if tasks provided
    projectData.tasks = 0;
    projectData.tasksCount = {
      total: 0,
      pending: 0,
      inProgress: 0,
      completed: 0,
      blocked: 0,
    };

    const project = await Project.create(projectData);

    // Audit log
    await logAudit({
      req,
      action: "PROJECT_CREATED",
      project,
      description: `Project "${project.name}" created by ${req.user.name || "Admin"}`,
      newValue: project.toObject(),
    });

    // Notify assigned team members
    if (project.assignedTeam && project.assignedTeam.length > 0) {
      for (const member of project.assignedTeam) {
        if (
          member.userId &&
          member.userId.toString() !== req.user._id.toString()
        ) {
          await Notification.create({
            recipientId: member.userId,
            senderId: req.user._id,
            senderName: req.user.name,
            title: "Assigned to New Project",
            message: `You have been assigned as ${member.role} on project "${project.name}"`,
            type: "PROJECT",
            linkId: project._id.toString(),
          });
        }
      }
    }

    emitSocket(req, "project:created", project);

    res.status(201).json({
      success: true,
      data: project,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * PUT /api/projects/:id
 * Admin or Project Manager
 */
exports.updateProject = async (req, res, next) => {
  try {
    let project = await Project.findById(req.params.id);
    if (!project) {
      return res
        .status(404)
        .json({ success: false, message: "Project not found" });
    }

    const isAdmin = checkIsAdmin(req.user);
    const isPM =
      project.projectManager?.userId?.toString() === req.user._id.toString();
    const isOwner = project.createdBy?.toString() === req.user._id.toString();

    if (!isAdmin && !isPM && !isOwner) {
      return res.status(403).json({
        success: false,
        message:
          "Access denied. Only Admins, Project Managers, or Project Owners can update project details.",
      });
    }

    const oldStatus = project.status;
    const oldProgress = project.progress;
    const updates = { ...req.body };

    // Disallow non-admins from modifying financial budgets
    if (!isAdmin && updates.budget) {
      delete updates.budget;
    }
    if (!isAdmin && updates.value) {
      delete updates.value;
    }

    // Auto-update status if progress is 100
    if (updates.progress !== undefined) {
      if (Number(updates.progress) === 100) {
        updates.status = "Completed";
        updates.actualCompletionDate = new Date().toISOString().split("T")[0];
      } else if (
        Number(updates.progress) > 0 &&
        updates.progress < 100 &&
        project.status === "Planning"
      ) {
        updates.status = "In Progress";
      }
    }

    project = await Project.findByIdAndUpdate(req.params.id, updates, {
      new: true,
      runValidators: true,
    });

    // Audit log
    await logAudit({
      req,
      action: "PROJECT_EDITED",
      project,
      description: `Project "${project.name}" updated. Status: ${project.status}, Progress: ${project.progress}%`,
      oldValue: { status: oldStatus, progress: oldProgress },
      newValue: { status: project.status, progress: project.progress },
    });

    emitSocket(req, "project:updated", project);

    res.status(200).json({
      success: true,
      data: isAdmin || isPM || isOwner ? project : project.toEmployeeJSON(),
    });
  } catch (error) {
    next(error);
  }
};

/**
 * DELETE /api/projects/:id
 * Admin only
 */
exports.deleteProject = async (req, res, next) => {
  try {
    const project = await Project.findById(req.params.id);
    if (!project) {
      return res
        .status(404)
        .json({ success: false, message: "Project not found" });
    }

    await Project.findByIdAndDelete(req.params.id);
    await Task.deleteMany({ projectId: req.params.id });
    await ProjectPhoto.deleteMany({ projectId: req.params.id });
    await ProjectIssue.deleteMany({ projectId: req.params.id });

    await logAudit({
      req,
      action: "PROJECT_DELETED",
      project,
      description: `Project "${project.name}" was deleted.`,
    });

    emitSocket(req, "project:deleted", { id: req.params.id });

    res.status(200).json({ success: true, data: {} });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/projects/:id/team
 * Admin only: Assign or update team member role
 */
exports.assignTeamMember = async (req, res, next) => {
  try {
    const { userId, role } = req.body;
    const project = await Project.findById(req.params.id);
    if (!project) {
      return res
        .status(404)
        .json({ success: false, message: "Project not found" });
    }

    const employee = await User.findById(userId);
    if (!employee) {
      return res
        .status(404)
        .json({ success: false, message: "Employee not found" });
    }

    const existingIndex = project.assignedTeam.findIndex(
      (m) => m.userId.toString() === userId.toString(),
    );

    if (existingIndex >= 0) {
      project.assignedTeam[existingIndex].role =
        role || project.assignedTeam[existingIndex].role;
    } else {
      project.assignedTeam.push({
        userId: employee._id,
        name: employee.name,
        email: employee.email,
        phone: employee.phone || "",
        role: role || "Site Engineer",
        assignedAt: new Date(),
      });
    }

    await project.save();

    await logAudit({
      req,
      action: "EMPLOYEE_ASSIGNED",
      project,
      description: `Assigned ${employee.name} as ${role || "Team Member"} to project "${project.name}"`,
    });

    await Notification.create({
      recipientId: employee._id,
      senderId: req.user._id,
      senderName: req.user.name,
      title: "Project Assignment",
      message: `You were assigned as ${role || "Team Member"} to "${project.name}"`,
      type: "PROJECT",
      linkId: project._id.toString(),
    });

    emitSocket(req, "project:updated", project);

    res.status(200).json({ success: true, data: project });
  } catch (error) {
    next(error);
  }
};

/**
 * DELETE /api/projects/:id/team/:userId
 * Admin only: Remove team member
 */
exports.removeTeamMember = async (req, res, next) => {
  try {
    const project = await Project.findById(req.params.id);
    if (!project) {
      return res
        .status(404)
        .json({ success: false, message: "Project not found" });
    }

    project.assignedTeam = project.assignedTeam.filter(
      (m) => m.userId.toString() !== req.params.userId.toString(),
    );
    await project.save();

    await logAudit({
      req,
      action: "EMPLOYEE_REMOVED",
      project,
      description: `Removed team member from project "${project.name}"`,
    });

    emitSocket(req, "project:updated", project);

    res.status(200).json({ success: true, data: project });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/projects/:id/files
 * Upload a document or file with category -> stored in Google Drive (CRM Files)
 */
exports.uploadProjectFile = async (req, res, next) => {
  try {
    const project = await Project.findById(req.params.id);
    if (!project) {
      return res
        .status(404)
        .json({ success: false, message: "Project not found" });
    }

    const { name, url, category, size, base64Data, base64, mimeType } = req.body;
    const rawFiles = Array.isArray(req.files)
      ? req.files
      : req.files && typeof req.files === "object"
      ? Object.values(req.files).flat().filter(Boolean)
      : req.file
      ? [req.file]
      : [];

    const createdAttachments = [];

    if (rawFiles.length > 0) {
      for (const file of rawFiles) {
        const driveRes = await googleDriveService.uploadSourceToDrive({
          file,
          fileName: name || file.originalname,
          mimeType: file.mimetype,
          folderType: "CRM Files",
        });
        const newAtt = {
          name: name || file.originalname || driveRes.fileName,
          url: driveRes.fileUrl,
          driveFileId: driveRes.driveFileId,
          driveUrl: driveRes.driveUrl,
          fileType: driveRes.mimeType,
          folderType: "CRM Files",
          category: category || "Other",
          size: driveRes.fileSize || file.size || 0,
          uploadedBy: req.user._id,
          uploadedByName: req.user.name,
          uploadedAt: new Date(),
        };
        project.attachments.push(newAtt);
        createdAttachments.push(newAtt);
      }
    } else if (base64Data || base64 || (typeof url === "string" && url.startsWith("data:"))) {
      const driveRes = await googleDriveService.uploadSourceToDrive({
        dataUrl: typeof url === "string" && url.startsWith("data:") ? url : undefined,
        base64: base64Data || base64,
        fileName: name || `project_file_${Date.now()}`,
        mimeType: mimeType || "application/octet-stream",
        folderType: "CRM Files",
      });
      const newAtt = {
        name: name || driveRes.fileName,
        url: driveRes.fileUrl,
        driveFileId: driveRes.driveFileId,
        driveUrl: driveRes.driveUrl,
        fileType: driveRes.mimeType,
        folderType: "CRM Files",
        category: category || "Other",
        size: driveRes.fileSize || size || 0,
        uploadedBy: req.user._id,
        uploadedByName: req.user.name,
        uploadedAt: new Date(),
      };
      project.attachments.push(newAtt);
      createdAttachments.push(newAtt);
    } else if (name && url) {
      const newAtt = {
        name,
        url,
        category: category || "Other",
        size: size || 0,
        folderType: "CRM Files",
        uploadedBy: req.user._id,
        uploadedByName: req.user.name,
        uploadedAt: new Date(),
      };
      project.attachments.push(newAtt);
      createdAttachments.push(newAtt);
    } else {
      return res
        .status(400)
        .json({ success: false, message: "File attachment or name/URL is required" });
    }

    await project.save();

    for (const att of createdAttachments) {
      await logAudit({
        req,
        action: "FILE_UPLOADED",
        project,
        description: `Uploaded document "${att.name}" (${att.category})`,
        attachment: att.url,
      });
    }

    emitSocket(req, "project:updated", project);

    res.status(201).json({ success: true, data: project.attachments });
  } catch (error) {
    next(error);
  }
};

/**
 * DELETE /api/projects/:id/files/:fileId
 * Delete project file: Admin or original uploader (also deletes from Google Drive)
 */
exports.deleteProjectFile = async (req, res, next) => {
  try {
    const project = await Project.findById(req.params.id);
    if (!project) {
      return res
        .status(404)
        .json({ success: false, message: "Project not found" });
    }

    const file = project.attachments.id(req.params.fileId);
    if (!file) {
      return res
        .status(404)
        .json({ success: false, message: "File not found" });
    }

    const isAdmin = checkIsAdmin(req.user);
    const isOwner = file.uploadedBy?.toString() === req.user._id.toString();

    if (!isAdmin && !isOwner) {
      return res.status(403).json({
        success: false,
        message:
          "Permission denied. Employees cannot delete admin or company files.",
      });
    }

    const driveId = file.driveFileId || googleDriveService.extractDriveFileId(file.url || file.driveUrl);
    file.deleteOne();
    await project.save();

    if (driveId) {
      googleDriveService.deleteFileFromDrive(driveId).catch(() => {});
    }

    await logAudit({
      req,
      action: "FILE_DELETED",
      project,
      description: `Deleted document "${file.name}"`,
    });

    emitSocket(req, "project:updated", project);

    res
      .status(200)
      .json({ success: true, message: "File deleted successfully" });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/projects/:id/photos
 * Upload a progress / site photo -> stored in Google Drive (CRM Files)
 */
exports.uploadProgressPhoto = async (req, res, next) => {
  try {
    const { photoUrl, photoBase64, fileName, mimeType, description, location, category, taskId } = req.body;
    const uploadedFile = req.file || (Array.isArray(req.files) && req.files[0]);

    if (!uploadedFile && !photoBase64 && !photoUrl) {
      return res
        .status(400)
        .json({ success: false, message: "Photo file or photoUrl is required" });
    }

    const project = await Project.findById(req.params.id);
    if (!project) {
      return res
        .status(404)
        .json({ success: false, message: "Project not found" });
    }

    let finalPhotoUrl = photoUrl;
    let driveFileId = "";
    let driveUrl = "";

    if (uploadedFile || photoBase64 || (typeof photoUrl === "string" && photoUrl.startsWith("data:"))) {
      const driveRes = await googleDriveService.uploadSourceToDrive({
        file: uploadedFile,
        dataUrl: typeof photoUrl === "string" && photoUrl.startsWith("data:") ? photoUrl : undefined,
        base64: photoBase64,
        fileName: fileName || uploadedFile?.originalname || `site_photo_${project.projectId || project._id}_${Date.now()}.jpg`,
        mimeType: mimeType || uploadedFile?.mimetype || "image/jpeg",
        folderType: "CRM Files",
      });
      driveFileId = driveRes.driveFileId;
      driveUrl = driveRes.driveUrl;
      finalPhotoUrl = driveRes.fileUrl;
    }

    let parsedLocation = location || null;
    if (typeof parsedLocation === "string") {
      try {
        parsedLocation = JSON.parse(parsedLocation);
      } catch {
        parsedLocation = { address: parsedLocation };
      }
    }

    const photo = await ProjectPhoto.create({
      projectId: project._id,
      projectName: project.name,
      taskId: taskId || null,
      uploadedBy: req.user._id,
      uploadedByName: req.user.name,
      photoUrl: finalPhotoUrl,
      driveFileId,
      driveUrl,
      folderType: "CRM Files",
      description: description || "",
      location: parsedLocation,
      category: category || "Progress",
      capturedAt: new Date(),
    });

    await logAudit({
      req,
      action: "PHOTO_UPLOADED",
      project,
      description: `${req.user.name} uploaded site photo: ${description || "Progress update"}`,
      attachment: finalPhotoUrl,
    });

    emitSocket(req, "project:photo", photo);
    emitSocket(req, "project:updated", project);

    res.status(201).json({ success: true, data: photo });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/projects/:id/photos
 * Filter by employee, date, category
 */
exports.getProjectPhotos = async (req, res, next) => {
  try {
    const { employeeId, category, date } = req.query;
    const filter = { projectId: req.params.id };

    if (employeeId) filter.uploadedBy = employeeId;
    if (category) filter.category = category;
    if (date) {
      const start = new Date(date);
      start.setHours(0, 0, 0, 0);
      const end = new Date(date);
      end.setHours(23, 59, 59, 999);
      filter.capturedAt = { $gte: start, $lte: end };
    }

    const photos = await ProjectPhoto.find(filter).sort({ capturedAt: -1 });
    res.status(200).json({ success: true, count: photos.length, data: photos });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/projects/:id/timeline
 * Aggregated activity timeline
 */
exports.getProjectTimeline = async (req, res, next) => {
  try {
    const logs = await AuditLog.find({ projectId: req.params.id })
      .sort({ createdAt: -1 })
      .limit(50);
    res.status(200).json({ success: true, data: logs });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/projects/:id/attendance
 * Site check-ins for this project
 */
exports.getProjectAttendance = async (req, res, next) => {
  try {
    const checkIns = await Attendance.find({ projectId: req.params.id, isDeleted: { $ne: true } })
      .populate("userId", "name employeeId designation phone")
      .sort({ createdAt: -1 })
      .limit(50);

    res.status(200).json({ success: true, data: checkIns });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/projects/convert-quotation/:quotationId
 * Admin only: Convert approved quotation into project
 */
exports.convertQuotationToProject = async (req, res, next) => {
  try {
    const quotation = await Quotation.findById(req.params.quotationId);
    if (!quotation) {
      return res
        .status(404)
        .json({ success: false, message: "Quotation not found" });
    }

    // Check if project already created from this quotation
    const existing = await Project.findOne({ quotationId: quotation._id });
    if (existing) {
      return res.status(400).json({
        success: false,
        message: `Project already created for this quotation (${existing.projectId})`,
        data: existing,
      });
    }

    const projectId = await generateProjectId();

    const projectManager = {
      userId: req.user._id,
      name: req.user.name || "Admin",
      email: req.user.email || "",
      phone: req.user.phone || "",
    };

    const assignedTeam = [
      {
        userId: req.user._id,
        name: req.user.name || "Admin",
        email: req.user.email || "",
        phone: req.user.phone || "",
        role: "Project Manager",
        assignedAt: new Date(),
      },
    ];

    const project = await Project.create({
      projectId,
      name:
        quotation.projectTitle ||
        `${quotation.client.name} - ${quotation.projectType}`,
      client: quotation.client.name,
      clientContact: {
        phone: quotation.client.phone || "",
        email: quotation.client.email || "",
      },
      projectAddress: quotation.siteLocation || quotation.client.address || "",
      projectType: Project.normalizeProjectType
        ? Project.normalizeProjectType(quotation.projectType)
        : quotation.projectType || "Interior",
      projectManager,
      assignedTeam,
      quotationId: quotation._id,
      quotationNumber: quotation.quotationNumber,
      value: quotation.grandTotal || 0,
      budget: {
        estimatedBudget: quotation.taxableAmount || 0,
        approvedBudget: quotation.grandTotal || 0,
        actualCost: 0,
        revenue: quotation.grandTotal || 0,
        expenses: 0,
        profit: (quotation.grandTotal || 0) - (quotation.taxableAmount || 0),
      },
      paymentSummary: {
        quotationValue: quotation.grandTotal || 0,
        paymentsReceived: 0,
        pendingPayments: quotation.grandTotal || 0,
      },
      status: "In Progress",
      progress: 0,
      description:
        quotation.scopeOfWork ||
        `Converted from quotation ${quotation.quotationNumber}`,
      createdBy: req.user._id,
      startDate: new Date().toISOString().split("T")[0],
      expectedCompletionDate: quotation.validUntil
        ? new Date(quotation.validUntil).toISOString().split("T")[0]
        : "",
    });

    // Update quotation status
    quotation.status = "Converted to Project";
    await quotation.save();

    // Automatically create initial tasks from Quotation items if available
    if (quotation.items && quotation.items.length > 0) {
      let taskCounter = 1;
      for (const item of quotation.items) {
        const taskId = `TSK-${projectId.replace("PR-", "")}-${String(taskCounter++).padStart(3, "0")}`;
        await Task.create({
          taskId,
          projectId: project._id,
          projectName: project.name,
          name: `${item.room}: ${item.name}`,
          description:
            item.description || `Scope: ${item.quantity} ${item.unit}`,
          assignedTo: req.user._id, // default to creator until re-assigned
          assignedToName: req.user.name,
          status: "To Do",
          progress: 0,
          createdBy: req.user._id,
        });
      }
      const totalTasks = quotation.items.length;
      project.tasks = totalTasks;
      project.tasksCount = {
        total: totalTasks,
        pending: totalTasks,
        inProgress: 0,
        completed: 0,
        blocked: 0,
      };
      await project.save();
    }

    await logAudit({
      req,
      action: "QUOTATION_CONVERTED",
      project,
      description: `Converted quotation ${quotation.quotationNumber} into project "${project.name}" (Value: ₹${quotation.grandTotal})`,
    });

    emitSocket(req, "project:created", project);

    res.status(201).json({
      success: true,
      message: "Quotation successfully converted to project",
      data: project,
    });
  } catch (error) {
    next(error);
  }
};
