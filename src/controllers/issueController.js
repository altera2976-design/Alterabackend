const ProjectIssue = require('../models/ProjectIssue');
const Project = require('../models/Project');
const AuditLog = require('../models/AuditLog');
const Notification = require('../models/Notification');
const User = require('../models/User');
const googleDriveService = require('../services/googleDrive.service');
const { createAndEmitNotification } = require('../utils/notificationHelper');

const checkIsAdmin = (user) => {
  if (!user) return false;
  const role = (user.role || '').toUpperCase();
  const email = (user.email || '').toLowerCase();
  const superEmail = (process.env.SUPER_ADMIN_EMAIL || 'alterakitcheninteriorr@gmail.com').toLowerCase();
  return (
    role === 'SUPER_ADMIN' ||
    role === 'SUPERADMIN' ||
    email === superEmail ||
    user.employeeId === 'EMP001' ||
    ((role === 'ADMIN' || role.includes('ADMIN')) && user.isAdminPanelEnabled === true)
  );
};

const emitSocket = (req, event, data) => {
  try {
    const io = req.app.get('io');
    if (io) io.emit(event, data);
  } catch (err) {
    console.error('Socket emit error:', err.message);
  }
};

/**
 * GET /api/issues
 * Query by projectId, status, priority, reportedBy
 */
exports.getIssues = async (req, res, next) => {
  try {
    const isAdmin = checkIsAdmin(req.user);
    const { projectId, status, priority } = req.query;

    const filter = {};
    if (projectId) filter.projectId = projectId;
    if (status && status !== 'All') filter.status = status;
    if (priority && priority !== 'All') filter.priority = priority;

    if (!isAdmin && !projectId) {
      // If employee doesn't specify project, show issues they reported or assigned to them
      filter.$or = [{ reportedBy: req.user._id }, { assignedTo: req.user._id }];
    }

    const issues = await ProjectIssue.find(filter).sort({ createdAt: -1 });
    res.status(200).json({ success: true, count: issues.length, data: issues });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/issues
 * Employee or Admin reports site issue
 */
exports.reportIssue = async (req, res, next) => {
  try {
    const { projectId, taskId, title, description, priority, photo, assignedTo, deadline } = req.body;

    const project = await Project.findById(projectId);
    if (!project) {
      return res.status(404).json({ success: false, message: 'Project not found' });
    }

    const count = await ProjectIssue.countDocuments({ projectId });
    const issueId = `ISS-${project.projectId.replace('PR-', '')}-${String(count + 1).padStart(3, '0')}`;

    let finalPhoto = photo || '';
    const uploadedFile = req.file || (Array.isArray(req.files) && req.files[0]);
    if (uploadedFile || (typeof finalPhoto === 'string' && finalPhoto.startsWith('data:')) || req.body.photoBase64) {
      const driveRes = await googleDriveService.uploadSourceToDrive({
        file: uploadedFile,
        dataUrl: typeof finalPhoto === 'string' && finalPhoto.startsWith('data:') ? finalPhoto : undefined,
        base64: req.body.photoBase64,
        fileName: uploadedFile?.originalname || `issue_${issueId}_${Date.now()}.jpg`,
        mimeType: uploadedFile?.mimetype || 'image/jpeg',
        folderType: 'CRM Files',
      });
      finalPhoto = driveRes.fileUrl;
    }

    let assigneeDoc = null;
    if (assignedTo) {
      assigneeDoc = await User.findOne({ _id: assignedTo, isDeleted: { $ne: true }, status: { $ne: 'DELETED' } });
    }

    const issue = await ProjectIssue.create({
      issueId,
      projectId: project._id,
      projectName: project.name,
      taskId: taskId || null,
      title,
      description,
      priority: priority || 'High',
      status: assigneeDoc ? 'Assigned' : 'Open',
      deadline: deadline || '',
      reportedBy: req.user._id,
      reportedByName: req.user.name,
      assignedTo: assigneeDoc ? assigneeDoc._id : undefined,
      assignedToName: assigneeDoc ? assigneeDoc.name : '',
      photo: finalPhoto,
      history: [
        {
          action: 'ISSUE_REPORTED',
          status: assigneeDoc ? 'Assigned' : 'Open',
          changedBy: req.user._id,
          changedByName: req.user.name,
          note: assigneeDoc ? `Reported & assigned to ${assigneeDoc.name}` : 'Issue reported',
          timestamp: new Date(),
        },
      ],
    });

    // Audit log
    await AuditLog.create({
      userId: req.user._id,
      userName: req.user.name,
      userRole: req.user.role,
      action: 'ISSUE_REPORTED',
      projectId: project._id,
      projectName: project.name,
      description: `${req.user.name} reported issue "${title}" (${issue.priority}) on project "${project.name}"`,
      attachment: finalPhoto,
    });

    // Notify admins & super admins + assignee
    const admins = await User.find({
      role: { $in: ['ADMIN', 'SUPER_ADMIN'] },
      isDeleted: { $ne: true },
      status: { $ne: 'DELETED' },
    }).select('_id');
    await createAndEmitNotification({
      req,
      recipientIds: admins.map((a) => a._id),
      senderId: req.user._id,
      senderName: req.user.name,
      title: `Site Issue Reported: ${title}`,
      message: `${req.user.name} reported [${issue.priority}] issue on "${project.name}": ${description}`,
      type: 'ISSUE',
      linkId: issue._id.toString(),
    });

    if (assigneeDoc) {
      await createAndEmitNotification({
        req,
        recipientId: assigneeDoc._id,
        senderId: req.user._id,
        senderName: req.user.name,
        title: `Issue Assigned: ${title}`,
        message: `You were assigned [${issue.priority}] issue "${title}" on "${project.name}"`,
        type: 'ISSUE',
        linkId: issue._id.toString(),
      });
    }

    emitSocket(req, 'issue:reported', issue);

    res.status(201).json({ success: true, data: issue });
  } catch (error) {
    next(error);
  }
};

/**
 * PATCH /api/issues/:id
 * Admin updates status, assigns, or resolves
 */
exports.updateIssue = async (req, res, next) => {
  try {
    const issue = await ProjectIssue.findById(req.params.id);
    if (!issue) {
      return res.status(404).json({ success: false, message: 'Issue not found' });
    }

    const isAdmin = checkIsAdmin(req.user);
    const isReporter = issue.reportedBy?.toString() === req.user._id.toString();
    const isAssigned = issue.assignedTo?.toString() === req.user._id.toString();
    if (!isAdmin && !isReporter && !isAssigned) {
      return res.status(403).json({ success: false, message: 'Permission denied for updating this issue.' });
    }

    const { status, priority, assignedTo, deadline, resolutionNotes, comment } = req.body;
    const oldStatus = issue.status;
    const oldAssignee = String(issue.assignedTo || '');

    if (status) {
      issue.status = status;
      if (status === 'Resolved' || status === 'Closed') {
        issue.resolvedAt = new Date();
      }
    }

    if (priority && isAdmin) {
      issue.priority = priority;
    }

    if (deadline !== undefined && isAdmin) {
      issue.deadline = deadline;
    }

    if (assignedTo && isAdmin) {
      const assignee = await User.findOne({ _id: assignedTo, isDeleted: { $ne: true }, status: { $ne: 'DELETED' } });
      if (!assignee) {
        return res.status(404).json({ success: false, message: 'Active employee not found for issue assignment.' });
      }
      issue.assignedTo = assignee._id;
      issue.assignedToName = assignee.name;
      if (!status && issue.status === 'Open') {
        issue.status = 'Assigned';
      }
    }

    if (resolutionNotes !== undefined) {
      issue.resolutionNotes = resolutionNotes;
    }

    if (comment) {
      issue.comments.push({
        authorId: req.user._id,
        authorName: req.user.name,
        text: comment,
        createdAt: new Date(),
      });
    }

    if (!Array.isArray(issue.history)) issue.history = [];
    issue.history.push({
      action: status && status !== oldStatus ? `STATUS_${status.toUpperCase()}` : 'ISSUE_UPDATED',
      status: issue.status,
      changedBy: req.user._id,
      changedByName: req.user.name,
      note: comment || resolutionNotes || `Updated issue (${issue.status})`,
      timestamp: new Date(),
    });

    await issue.save();

    if (issue.assignedTo && String(issue.assignedTo) !== oldAssignee) {
      await createAndEmitNotification({
        req,
        recipientId: issue.assignedTo,
        senderId: req.user._id,
        senderName: req.user.name,
        title: `Issue Assigned: ${issue.title}`,
        message: `You were assigned [${issue.priority}] issue "${issue.title}" on "${issue.projectName}"`,
        type: 'ISSUE',
        linkId: issue._id.toString(),
      });
    }

    if (status && status !== oldStatus) {
      await createAndEmitNotification({
        req,
        recipientIds: [issue.reportedBy, issue.assignedTo].filter(Boolean),
        senderId: req.user._id,
        senderName: req.user.name,
        title: `Issue ${issue.status}: ${issue.title}`,
        message: `Issue "${issue.title}" on "${issue.projectName}" is now ${issue.status}.`,
        type: 'ISSUE',
        linkId: issue._id.toString(),
      });
    }

    await AuditLog.create({
      userId: req.user._id,
      userName: req.user.name,
      userRole: req.user.role,
      action: 'ISSUE_UPDATED',
      projectId: issue.projectId,
      projectName: issue.projectName,
      description: `Issue "${issue.title}" status changed to ${issue.status}`,
    });

    emitSocket(req, 'issue:updated', issue);

    res.status(200).json({ success: true, data: issue });
  } catch (error) {
    next(error);
  }
};
