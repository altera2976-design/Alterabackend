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
const { createAndEmitNotification } = require("../utils/notificationHelper");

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
    let rawBody = { ...req.body };
    if (rawBody.data && typeof rawBody.data === "string") {
      try {
        rawBody = { ...rawBody, ...JSON.parse(rawBody.data) };
      } catch {
        /* ignore */
      }
      delete rawBody.data;
    }

    if (!rawBody.client && rawBody.clientName) {
      rawBody.client = rawBody.clientName;
    }
    if (!rawBody.projectAddress && rawBody.siteAddress) {
      rawBody.projectAddress = rawBody.siteAddress;
    }

    const projectId = await generateProjectId(rawBody.projectId);

    // Default projectManager to creator if not provided
    let projectManager = rawBody.projectManager;
    if (!projectManager || !projectManager.userId) {
      projectManager = {
        userId: req.user._id,
        name: req.user.name || "Admin",
        email: req.user.email || "",
        phone: req.user.phone || "",
      };
    }

    // Deduplicate assignedTeam and ensure creator is present
    const teamMap = new Map();
    if (Array.isArray(rawBody.assignedTeam)) {
      for (const m of rawBody.assignedTeam) {
        if (m && m.userId && !teamMap.has(String(m.userId))) {
          teamMap.set(String(m.userId), m);
        }
      }
    }
    if (!teamMap.has(String(req.user._id))) {
      teamMap.set(String(req.user._id), {
        userId: req.user._id,
        name: req.user.name || "Admin",
        email: req.user.email || "",
        phone: req.user.phone || "",
        role: "Project Manager",
        assignedAt: new Date(),
      });
    }
    const assignedTeam = Array.from(teamMap.values());

    // Handle Cover Image upload (multipart file or data:image base64) -> Google Drive CRM Files
    let coverImage = typeof rawBody.image === "string" && !rawBody.image.includes("images.unsplash.com") ? rawBody.image : "";
    let imageDriveFileId = "";
    const uploadedCover =
      req.file ||
      (Array.isArray(req.files) ? req.files[0] : req.files?.image?.[0]) ||
      null;
    const extraImageFiles = [
      ...(Array.isArray(req.files?.photos) ? req.files.photos : []),
      ...(Array.isArray(req.files?.images) ? req.files.images : []),
    ];
    if (uploadedCover || (typeof rawBody.image === "string" && rawBody.image.startsWith("data:")) || rawBody.imageBase64) {
      const driveRes = await googleDriveService.uploadSourceToDrive({
        file: uploadedCover,
        dataUrl: typeof rawBody.image === "string" && rawBody.image.startsWith("data:") ? rawBody.image : undefined,
        base64: rawBody.imageBase64,
        fileName: uploadedCover?.originalname || `project_cover_${projectId}_${Date.now()}.jpg`,
        mimeType: uploadedCover?.mimetype || "image/jpeg",
        folderType: "CRM Files",
      });
      coverImage = driveRes.fileUrl;
      imageDriveFileId = driveRes.driveFileId;
    }

    const approvedBudget = Number(rawBody.budget?.approvedBudget || rawBody.value || 0);
    const estimatedBudget = Number(rawBody.budget?.estimatedBudget || approvedBudget || 0);
    const paymentsReceived = Number(rawBody.paymentSummary?.paymentsReceived || 0);

    const projectData = {
      ...rawBody,
      projectId,
      image: coverImage,
      imageDriveFileId,
      projectType: Project.normalizeProjectType
        ? Project.normalizeProjectType(rawBody.projectType)
        : rawBody.projectType || "Interior",
      budget: {
        estimatedBudget,
        approvedBudget,
        actualCost: Number(rawBody.budget?.actualCost || 0),
        revenue: Number(rawBody.budget?.revenue || approvedBudget),
        expenses: Number(rawBody.budget?.expenses || 0),
        profit: Number(rawBody.budget?.profit || 0),
      },
      value: Number(rawBody.value || approvedBudget),
      paymentSummary: {
        quotationValue: Number(rawBody.paymentSummary?.quotationValue || approvedBudget),
        paymentsReceived,
        pendingPayments: Math.max(0, Number(rawBody.paymentSummary?.quotationValue || approvedBudget) - paymentsReceived),
      },
      projectManager,
      assignedTeam,
      createdBy: req.user._id,
    };

    projectData.tasks = 0;
    projectData.tasksCount = {
      total: 0,
      pending: 0,
      inProgress: 0,
      completed: 0,
      blocked: 0,
    };

    const project = await Project.create(projectData);

    // Save cover photo + any additional multi-uploaded project photos to ProjectPhoto collection
    if (coverImage && imageDriveFileId) {
      await ProjectPhoto.create({
        projectId: project._id,
        projectName: project.name,
        uploadedBy: req.user._id,
        uploadedByName: req.user.name || "Admin",
        photoUrl: coverImage,
        driveFileId: imageDriveFileId,
        folderType: "CRM Files",
        description: "Project Cover Image",
        category: "Progress",
        capturedAt: new Date(),
      }).catch(() => {});
    }
    for (const extraFile of extraImageFiles) {
      try {
        const driveRes = await googleDriveService.uploadSourceToDrive({
          file: extraFile,
          fileName: extraFile.originalname || `project_photo_${project.projectId}_${Date.now()}.jpg`,
          mimeType: extraFile.mimetype || "image/jpeg",
          folderType: "CRM Files",
        });
        const photoDoc = await ProjectPhoto.create({
          projectId: project._id,
          projectName: project.name,
          uploadedBy: req.user._id,
          uploadedByName: req.user.name || "Admin",
          photoUrl: driveRes.fileUrl,
          driveFileId: driveRes.driveFileId,
          driveUrl: driveRes.driveUrl,
          folderType: "CRM Files",
          description: extraFile.originalname || "Project Image",
          category: "Progress",
          capturedAt: new Date(),
        });
        if (!project.image) {
          project.image = photoDoc.photoUrl;
          project.imageDriveFileId = photoDoc.driveFileId;
          await project.save();
        }
      } catch (extraErr) {
        console.warn("Failed to upload extra project image:", extraErr.message);
      }
    }

    // Audit log
    await logAudit({
      req,
      action: "PROJECT_CREATED",
      project,
      description: `Project "${project.name}" created by ${req.user.name || "Admin"}`,
      newValue: project.toObject(),
    });

    // Notify assigned team members via DB + Socket.IO
    const recipientIds = (project.assignedTeam || [])
      .map((m) => m.userId)
      .filter(Boolean);
    if (recipientIds.length > 0) {
      await createAndEmitNotification({
        req,
        recipientIds,
        senderId: req.user._id,
        senderName: req.user.name,
        title: "Assigned to New Project",
        message: `You have been assigned to project "${project.name}" (${project.projectId})`,
        type: "PROJECT",
        linkId: project._id.toString(),
      });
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
    let updates = { ...req.body };
    if (updates.data && typeof updates.data === "string") {
      try {
        updates = { ...updates, ...JSON.parse(updates.data) };
      } catch {
        /* ignore */
      }
      delete updates.data;
    }

    // Disallow non-admins from modifying financial budgets or payment summary
    if (!isAdmin) {
      delete updates.budget;
      delete updates.value;
      delete updates.paymentSummary;
    }

    // Handle Cover Image replacement -> Google Drive CRM Files
    const uploadedCover = req.file || (Array.isArray(req.files) && req.files[0]);
    if (uploadedCover || (typeof updates.image === "string" && updates.image.startsWith("data:")) || updates.imageBase64) {
      const previousCoverDriveId = project.imageDriveFileId || googleDriveService.extractDriveFileId(project.image);
      const driveRes = await googleDriveService.uploadSourceToDrive({
        file: uploadedCover,
        dataUrl: typeof updates.image === "string" && updates.image.startsWith("data:") ? updates.image : undefined,
        base64: updates.imageBase64,
        fileName: uploadedCover?.originalname || `project_cover_${project.projectId}_${Date.now()}.jpg`,
        mimeType: uploadedCover?.mimetype || "image/jpeg",
        folderType: "CRM Files",
      });
      updates.image = driveRes.fileUrl;
      updates.imageDriveFileId = driveRes.driveFileId;
      delete updates.imageBase64;
      if (previousCoverDriveId && previousCoverDriveId !== driveRes.driveFileId) {
        googleDriveService.deleteFileFromDrive(previousCoverDriveId).catch(() => {});
      }
    }

    // Deduplicate assignedTeam if sent directly in PUT
    if (Array.isArray(updates.assignedTeam)) {
      const dedup = new Map();
      for (const m of updates.assignedTeam) {
        if (m && m.userId && !dedup.has(String(m.userId))) {
          dedup.set(String(m.userId), m);
        }
      }
      updates.assignedTeam = Array.from(dedup.values());
    }

    // Recalculate pendingPayments if admin updated budget/payments
    if (isAdmin && (updates.budget || updates.value !== undefined || updates.paymentSummary)) {
      const approved = Number(updates.budget?.approvedBudget ?? updates.value ?? project.budget?.approvedBudget ?? project.value ?? 0);
      const received = Number(updates.paymentSummary?.paymentsReceived ?? project.paymentSummary?.paymentsReceived ?? 0);
      const qVal = Number(updates.paymentSummary?.quotationValue ?? approved);
      updates.paymentSummary = {
        quotationValue: qVal,
        paymentsReceived: received,
        pendingPayments: Math.max(0, qVal - received),
      };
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

    // Notify assigned team on important updates
    if (oldStatus !== project.status || updates.deadline || updates.expectedCompletionDate || updates.priority) {
      const teamIds = (project.assignedTeam || []).map((m) => m.userId).filter(Boolean);
      if (teamIds.length > 0) {
        await createAndEmitNotification({
          req,
          recipientIds: teamIds,
          senderId: req.user._id,
          senderName: req.user.name,
          title: `Project Updated: ${project.name}`,
          message: `Project "${project.name}" was updated (Status: ${project.status}, Progress: ${project.progress}%).`,
          type: "PROJECT",
          linkId: project._id.toString(),
        });
      }
    }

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

    const isAdmin = checkIsAdmin(req.user);
    const isPM = project.projectManager?.userId?.toString() === req.user._id.toString();
    const isOwner = project.createdBy?.toString() === req.user._id.toString();
    if (!isAdmin && !isPM && !isOwner) {
      return res.status(403).json({
        success: false,
        message: "Access denied. Only Admins or Project Managers can assign team members.",
      });
    }

    const employee = await User.findById(userId);
    if (!employee || employee.isDeleted || employee.status === "DELETED") {
      return res
        .status(404)
        .json({ success: false, message: "Active employee not found (deleted employees cannot be assigned)." });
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
      action: existingIndex >= 0 ? "EMPLOYEE_ROLE_UPDATED" : "EMPLOYEE_ASSIGNED",
      project,
      description: `${existingIndex >= 0 ? "Updated role of" : "Assigned"} ${employee.name} as ${role || "Team Member"} on project "${project.name}"`,
    });

    await createAndEmitNotification({
      req,
      recipientId: employee._id,
      senderId: req.user._id,
      senderName: req.user.name,
      title: existingIndex >= 0 ? "Project Role Updated" : "Project Assignment",
      message: `You were ${existingIndex >= 0 ? "updated" : "assigned"} as ${role || "Team Member"} on "${project.name}"`,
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

    const isAdmin = checkIsAdmin(req.user);
    const isPM = project.projectManager?.userId?.toString() === req.user._id.toString();
    const isOwner = project.createdBy?.toString() === req.user._id.toString();
    if (!isAdmin && !isPM && !isOwner) {
      return res.status(403).json({
        success: false,
        message: "Access denied. Only Admins or Project Managers can remove team members.",
      });
    }

    const removedMember = project.assignedTeam.find(
      (m) => m.userId.toString() === req.params.userId.toString(),
    );
    project.assignedTeam = project.assignedTeam.filter(
      (m) => m.userId.toString() !== req.params.userId.toString(),
    );
    await project.save();

    await logAudit({
      req,
      action: "EMPLOYEE_REMOVED",
      project,
      description: `Removed ${removedMember?.name || "team member"} from project "${project.name}"`,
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
    const uploadedFiles = [
      ...(req.file ? [req.file] : []),
      ...(Array.isArray(req.files) ? req.files : []),
      ...(Array.isArray(req.files?.photo) ? req.files.photo : []),
      ...(Array.isArray(req.files?.photos) ? req.files.photos : []),
    ];

    if (uploadedFiles.length === 0 && !photoBase64 && !photoUrl) {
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

    let parsedLocation = location || null;
    if (typeof parsedLocation === "string") {
      try {
        parsedLocation = JSON.parse(parsedLocation);
      } catch {
        parsedLocation = { address: parsedLocation };
      }
    }

    const createdPhotos = [];
    const sourcesToProcess =
      uploadedFiles.length > 0
        ? uploadedFiles.map((f) => ({ file: f }))
        : [{ file: null }];

    for (const src of sourcesToProcess) {
      let finalPhotoUrl = photoUrl;
      let driveFileId = "";
      let driveUrl = "";

      if (src.file || photoBase64 || (typeof photoUrl === "string" && photoUrl.startsWith("data:"))) {
        const driveRes = await googleDriveService.uploadSourceToDrive({
          file: src.file,
          dataUrl: typeof photoUrl === "string" && photoUrl.startsWith("data:") ? photoUrl : undefined,
          base64: photoBase64,
          fileName: fileName || src.file?.originalname || `site_photo_${project.projectId || project._id}_${Date.now()}.jpg`,
          mimeType: mimeType || src.file?.mimetype || "image/jpeg",
          folderType: "CRM Files",
        });
        driveFileId = driveRes.driveFileId;
        driveUrl = driveRes.driveUrl;
        finalPhotoUrl = driveRes.fileUrl;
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
        description: description || src.file?.originalname || "",
        location: parsedLocation,
        category: category || "Progress",
        capturedAt: new Date(),
      });
      createdPhotos.push(photo);

      if (!project.image && finalPhotoUrl) {
        project.image = finalPhotoUrl;
        project.imageDriveFileId = driveFileId || "";
        await project.save();
      }
    }

    await logAudit({
      req,
      action: "PHOTO_UPLOADED",
      project,
      description: `${req.user.name} uploaded ${createdPhotos.length} site photo(s): ${description || "Progress update"}`,
      attachment: createdPhotos[0]?.photoUrl || "",
    });

    for (const p of createdPhotos) {
      emitSocket(req, "project:photo", p);
    }
    emitSocket(req, "project:updated", project);

    res.status(201).json({
      success: true,
      data: createdPhotos.length === 1 ? createdPhotos[0] : createdPhotos,
      photos: createdPhotos,
    });
  } catch (error) {
    next(error);
  }
};

exports.deleteProjectPhoto = async (req, res, next) => {
  try {
    const project = await Project.findById(req.params.id);
    if (!project) {
      return res.status(404).json({ success: false, message: "Project not found" });
    }

    const photo = await ProjectPhoto.findOne({ _id: req.params.photoId, projectId: project._id });
    if (!photo) {
      return res.status(404).json({ success: false, message: "Photo not found" });
    }

    const isAdmin = checkIsAdmin(req.user);
    const isPM = project.projectManager?.userId?.toString() === req.user._id.toString();
    const isOwner = project.createdBy?.toString() === req.user._id.toString();
    const isUploader = photo.uploadedBy?.toString() === req.user._id.toString();
    if (!isAdmin && !isPM && !isOwner && !isUploader) {
      return res.status(403).json({ success: false, message: "Not authorized to delete this photo." });
    }

    if (photo.driveFileId) {
      await googleDriveService.deleteFileFromDrive(photo.driveFileId).catch(() => {});
    }
    const deletedUrl = photo.photoUrl;
    await ProjectPhoto.findByIdAndDelete(photo._id);

    if (project.image && project.image === deletedUrl) {
      const nextPhoto = await ProjectPhoto.findOne({ projectId: project._id }).sort({ capturedAt: -1 });
      project.image = nextPhoto?.photoUrl || "";
      project.imageDriveFileId = nextPhoto?.driveFileId || "";
      await project.save();
    }

    await logAudit({
      req,
      action: "PHOTO_DELETED",
      project,
      description: `${req.user.name} deleted project photo`,
    });

    emitSocket(req, "project:updated", project);
    res.status(200).json({ success: true, message: "Photo deleted successfully." });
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
    const projectId = req.params.id;
    const Design = require("../models/Design");
    const SiteVisit = require("../models/SiteVisit");

    const [logs, designs, visits] = await Promise.all([
      AuditLog.find({ projectId }).sort({ createdAt: -1 }).limit(80).lean(),
      Design.find({ projectId }).sort({ createdAt: -1 }).limit(20).lean().catch(() => []),
      SiteVisit.find({ projectId }).sort({ visitDate: -1 }).limit(20).lean().catch(() => []),
    ]);

    const timeline = [...logs];
    for (const d of designs) {
      timeline.push({
        _id: `design_${d._id}`,
        action: "DESIGN_UPLOADED",
        userName: d.designerName || "Architect",
        description: `Uploaded ${d.type || "Design"}: ${d.title}`,
        attachment: d.fileUrl || "",
        createdAt: d.createdAt,
      });
    }
    for (const v of visits) {
      timeline.push({
        _id: `visit_${v._id}`,
        action: "SITE_VISIT_LOGGED",
        userName: v.employeeName || "Site Supervisor",
        description: `Logged site visit${v.gpsLocation?.address ? ` at ${v.gpsLocation.address}` : ""}: ${v.notes || ""}`.trim(),
        createdAt: v.visitDate || v.createdAt,
      });
    }

    timeline.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
    res.status(200).json({ success: true, data: timeline.slice(0, 100) });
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
