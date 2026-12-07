const Task = require('../models/Task');
const Project = require('../models/Project');
const AuditLog = require('../models/AuditLog');
const Notification = require('../models/Notification');
const User = require('../models/User');

const fs = require('fs');
const path = require('path');

const emitSocket = (req, event, data) => {
  try {
    const io = req.app.get('io');
    if (io) io.emit(event, data);
  } catch (err) {
    console.error('Socket emit error:', err.message);
  }
};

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

// Helper: Save attachment file to Google Drive (Tasks folder)
const saveAttachmentFile = async (att, userId, userName) => {
  if (!att) return null;
  const fileName = att.fileName || att.name || att.originalName || `task_file_${Date.now()}`;
  let fileUrl = att.fileUrl || att.url || att.driveUrl || '';
  let driveFileId = att.driveFileId || '';
  let driveUrl = att.driveUrl || '';
  const fileType = att.fileType || att.mimeType || 'application/octet-stream';
  let fileSize = att.fileSize || 0;

  // If already uploaded to Google Drive
  if (driveFileId && driveUrl) {
    return {
      fileName: fileName,
      originalName: att.originalName || fileName,
      name: fileName,
      driveFileId: driveFileId,
      driveUrl: driveUrl,
      fileUrl: fileUrl || `/api/files/drive/${driveFileId}`,
      url: fileUrl || `/api/files/drive/${driveFileId}`,
      fileType: fileType,
      mimeType: fileType,
      fileSize: fileSize,
      folderType: 'Tasks',
      uploadedBy: userId,
      uploadedByName: userName,
      uploadedAt: att.uploadedAt || new Date(),
    };
  }

  // If disk path (streamed), base64, or buffer provided, upload to Google Drive
  if (att.filePath || att.base64Data || att.base64 || att.buffer) {
    try {
      let buffer;
      if (!att.filePath) {
        if (att.buffer) {
          buffer = Buffer.from(att.buffer);
        } else {
          const rawData = att.base64Data || att.base64;
          const cleanBase64 = rawData.replace(/^data:[^;]+;base64,/, '');
          buffer = Buffer.from(cleanBase64, 'base64');
        }
        fileSize = buffer.length;
      }

      const driveRes = await googleDriveService.uploadFileToDrive({
        filePath: att.filePath,
        buffer,
        fileSize,
        fileName,
        mimeType: fileType,
        folderType: 'Tasks',
      });

      fileSize = driveRes.fileSize || fileSize;
      driveFileId = driveRes.driveFileId;
      driveUrl = driveRes.driveUrl;
      fileUrl = `/api/files/drive/${driveFileId}`;
    } catch (err) {
      console.error('[taskController] Drive upload error, using local fallback:', err.message);
      // Fallback local file copy/write if Drive API fails
      try {
        const uploadsDir = path.join(__dirname, '../../uploads/tasks');
        if (!fs.existsSync(uploadsDir)) {
          fs.mkdirSync(uploadsDir, { recursive: true });
        }
        const ext = path.extname(fileName) || '';
        const safeName = `task_${Date.now()}_${Math.random().toString(36).substring(2, 7)}${ext}`;
        const filePath = path.join(uploadsDir, safeName);
        if (att.filePath && fs.existsSync(att.filePath)) {
          fs.copyFileSync(att.filePath, filePath);
          fileSize = fs.statSync(filePath).size;
        } else if (att.buffer) {
          fs.writeFileSync(filePath, Buffer.from(att.buffer));
          fileSize = fs.statSync(filePath).size;
        } else {
          const rawData = att.base64Data || att.base64;
          const cleanBase64 = rawData.replace(/^data:[^;]+;base64,/, '');
          fs.writeFileSync(filePath, Buffer.from(cleanBase64, 'base64'));
          fileSize = fs.statSync(filePath).size;
        }
        fileUrl = `/uploads/tasks/${safeName}`;
      } catch (localErr) {
        console.error('Failed to write local task attachment fallback:', localErr);
      }
    }
  }

  return {
    fileName: fileName,
    originalName: att.originalName || fileName,
    name: fileName,
    driveFileId: driveFileId,
    driveUrl: driveUrl,
    fileUrl: fileUrl,
    url: fileUrl,
    fileType: fileType,
    mimeType: fileType,
    fileSize: fileSize,
    folderType: 'Tasks',
    uploadedBy: userId,
    uploadedByName: userName,
    uploadedAt: new Date(),
  };
};

// Helper: Recalculate project progress & task counts
const recalculateProjectProgress = async (projectId) => {
  if (!projectId) return null;
  try {
    const tasks = await Task.find({ projectId });
    if (!tasks || tasks.length === 0) {
      return await Project.findByIdAndUpdate(
        projectId,
        {
          tasks: 0,
          tasksCount: { total: 0, pending: 0, inProgress: 0, completed: 0, blocked: 0 },
          progress: 0,
        },
        { new: true }
      );
    }

    const total = tasks.length;
    let sumProgress = 0;
    let pending = 0;
    let inProgress = 0;
    let completed = 0;
    let blocked = 0;

    tasks.forEach((t) => {
      sumProgress += t.progress || 0;
      if (t.status === 'Completed') completed++;
      else if (t.status === 'In Progress') inProgress++;
      else if (t.status === 'Blocked' || t.status === 'On Hold') blocked++;
      else pending++;
    });

    const averageProgress = Math.round(sumProgress / total);

    const projectUpdates = {
      tasks: total,
      tasksCount: { total, pending, inProgress, completed, blocked },
      progress: averageProgress,
    };

    const existingProject = await Project.findById(projectId).select('status').lean();
    if (averageProgress === 100) {
      projectUpdates.status = 'Completed';
      projectUpdates.actualCompletionDate = new Date().toISOString().split('T')[0];
    } else if (
      averageProgress > 0 &&
      averageProgress < 100 &&
      existingProject &&
      !['On Hold', 'Cancelled'].includes(existingProject.status)
    ) {
      projectUpdates.status = 'In Progress';
    }

    const updatedProject = await Project.findByIdAndUpdate(projectId, projectUpdates, { new: true });
    return updatedProject;
  } catch (err) {
    console.error('Error recalculating project progress:', err.message);
  }
};

/**
 * GET /api/tasks
 * Filter by projectId, assignedTo, status
 */
exports.getTasks = async (req, res, next) => {
  try {
    const user = req.user;
    const isSuperOrAdmin = user.role === 'SUPER_ADMIN' || user.role === 'ADMIN' || user.email === (process.env.SUPER_ADMIN_EMAIL || "alterakitcheninteriorr@gmail.com").toLowerCase();
    
    // Permission check for non-admin employees
    if (!isSuperOrAdmin) {
      const appPerms = user.employeeAppPermissions || {};
      if (appPerms.tasks !== true) {
        return res.status(403).json({
          success: false,
          message: 'Tasks permission is not enabled for this employee.',
        });
      }
    }

    const { projectId, assignedTo, status } = req.query;

    const filter = {};
    if (projectId) filter.projectId = projectId;
    if (status && status !== 'All') {
      if (status === 'Pending') filter.status = 'To Do';
      else filter.status = status;
    }

    if (!isSuperOrAdmin) {
      // Employees ONLY see their own assigned tasks (use ObjectId only, avoid string cast errors)
      filter.assignedTo = user._id;
    } else if (assignedTo) {
      filter.assignedTo = assignedTo;
    }

    const tasks = await Task.find(filter).sort({ createdAt: -1 });
    res.status(200).json({ success: true, count: tasks.length, data: tasks });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/employee/tasks
 * Retrieve tasks specifically assigned to logged-in employee with permissions check
 */
exports.getEmployeeTasks = async (req, res, next) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ success: false, message: 'Authentication required.' });
    }

    if (user.status !== 'ACTIVE') {
      return res.status(403).json({ success: false, message: 'Your account is inactive. Please contact administrator.' });
    }

    const isSuperOrAdmin = user.role === 'SUPER_ADMIN' || user.role === 'ADMIN' || user.email === (process.env.SUPER_ADMIN_EMAIL || "alterakitcheninteriorr@gmail.com").toLowerCase();
    const appPermissions = user.employeeAppPermissions || {};

    if (!isSuperOrAdmin && appPermissions.tasks !== true) {
      return res.status(403).json({
        success: false,
        message: 'Tasks permission is not enabled for this employee.',
      });
    }

    const { projectId, status } = req.query;
    // Filter by ObjectId only - Task.assignedTo is ObjectId, using string employeeId causes CastError
    const filter = {
      assignedTo: user._id,
    };

    if (projectId) filter.projectId = projectId;
    if (status && status !== 'All') {
      if (status === 'Pending') filter.status = 'To Do';
      else filter.status = status;
    }

    const tasks = await Task.find(filter).sort({ createdAt: -1 });
    res.status(200).json({ success: true, count: tasks.length, data: tasks });
  } catch (error) {
    next(error);
  }
};

/**
 * GET /api/tasks/:id
 */
exports.getTask = async (req, res, next) => {
  try {
    const user = req.user;
    const isSuperOrAdmin = user.role === 'SUPER_ADMIN' || user.role === 'ADMIN' || user.email === (process.env.SUPER_ADMIN_EMAIL || "alterakitcheninteriorr@gmail.com").toLowerCase();

    if (!isSuperOrAdmin) {
      const appPerms = user.employeeAppPermissions || {};
      if (appPerms.tasks !== true) {
        return res.status(403).json({
          success: false,
          message: 'Tasks permission is not enabled for this employee.',
        });
      }
    }

    const task = await Task.findById(req.params.id);
    if (!task) {
      return res.status(404).json({ success: false, message: 'Task not found' });
    }

    if (!isSuperOrAdmin && task.assignedTo.toString() !== user._id.toString() && task.assignedTo.toString() !== (user.employeeId || '')) {
      return res.status(403).json({ success: false, message: 'Access denied to this task.' });
    }

    res.status(200).json({ success: true, data: task });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/tasks
 * Admin or Project Manager
 */
exports.createTask = async (req, res, next) => {
  try {
    console.log('[createTask] req.body:', req.body, 'req.files:', req.files ? req.files.length : 0);
    const { projectId, name, title, description, assignedTo, priority, startDate, dueDate, attachments } = req.body;

    const taskTitle = name || title;
    if (!taskTitle || !assignedTo) {
      return res.status(400).json({ success: false, message: 'Task title and assigned employee are required.' });
    }

    let project = null;
    if (projectId) {
      project = await Project.findById(projectId);
    }

    const isAdmin = checkIsAdmin(req.user);
    const isPM = project && project.projectManager?.userId?.toString() === req.user._id.toString();

    if (!isAdmin && project && !isPM) {
      return res.status(403).json({ success: false, message: 'Only Admins or Project Managers can create tasks for this project.' });
    }

    const assignee = await User.findById(assignedTo);
    if (!assignee || assignee.isDeleted || assignee.status === 'DELETED') {
      return res.status(404).json({ success: false, message: 'Active employee not found (deleted employees cannot be assigned tasks).' });
    }

    let taskId = '';
    if (project) {
      const count = await Task.countDocuments({ projectId: project._id });
      taskId = `TSK-${(project.projectId || 'PRJ').replace('PR-', '')}-${String(count + 1).padStart(3, '0')}`;
    } else {
      const count = await Task.countDocuments({ projectId: null });
      taskId = `TSK-GEN-${String(count + 1).padStart(3, '0')}`;
    }

    // Process attachment files (from req.files multipart upload or req.body.attachments)
    const processedAttachments = [];

    if (req.files && Array.isArray(req.files) && req.files.length > 0) {
      for (const file of req.files) {
        const saved = await saveAttachmentFile(
          {
            fileName: file.originalname,
            originalName: file.originalname,
            filePath: file.path,
            buffer: file.buffer,
            fileType: file.mimetype,
            fileSize: file.size,
          },
          req.user._id,
          req.user.name
        );
        if (saved) processedAttachments.push(saved);
      }
    }

    if (Array.isArray(attachments)) {
      for (const att of attachments) {
        const saved = await saveAttachmentFile(att, req.user._id, req.user.name);
        if (saved) processedAttachments.push(saved);
      }
    }

    let primaryPdfUrl = '';
    const firstPdf = processedAttachments.find(a => 
      a.mimeType?.includes('pdf') || a.fileType?.includes('pdf') || String(a.fileName).toLowerCase().endsWith('.pdf')
    );
    if (firstPdf) {
      primaryPdfUrl = firstPdf.fileUrl || firstPdf.url;
    }

    const task = await Task.create({
      taskId,
      projectId: project ? project._id : null,
      projectName: project ? project.name : 'General Operations',
      name: taskTitle,
      description: description || '',
      assignedTo: assignee._id,
      assignedToName: assignee.name,
      priority: priority || 'Medium',
      startDate: startDate || '',
      dueDate: dueDate || '',
      status: 'To Do',
      progress: 0,
      pdfUrl: primaryPdfUrl,
      attachments: processedAttachments,
      createdBy: req.user._id,
    });

    // Recalculate project stats if associated with a project
    let updatedProject = null;
    if (project) {
      updatedProject = await recalculateProjectProgress(project._id);
    }

    // Audit log
    await AuditLog.create({
      userId: req.user._id,
      userName: req.user.name,
      userRole: req.user.role,
      action: 'TASK_CREATED',
      projectId: project ? project._id : null,
      projectName: project ? project.name : 'General Operations',
      description: `Task "${task.name}" created and assigned to ${assignee.name}`,
    });

    // Notify assignee (DB + Socket.IO)
    await createAndEmitNotification({
      req,
      recipientId: assignee._id,
      senderId: req.user._id,
      senderName: req.user.name,
      title: 'New Task Assigned',
      message: `You were assigned task "${task.name}"${project ? ` in project "${project.name}"` : ''}${task.dueDate ? ` (Due: ${task.dueDate})` : ''}`,
      type: 'TASK',
      linkId: task._id.toString(),
    });

    emitSocket(req, 'task:created', task);
    if (updatedProject) {
      emitSocket(req, 'project:updated', updatedProject);
    }

    res.status(201).json({ success: true, data: task });
  } catch (error) {
    next(error);
  }
};

/**
 * PATCH /api/tasks/:id/progress
 * Employee (assigned) or Admin can update progress, status, comment, attachment
 */
exports.updateTaskProgress = async (req, res, next) => {
  try {
    const task = await Task.findById(req.params.id);
    if (!task) {
      return res.status(404).json({ success: false, message: 'Task not found' });
    }

    const userRole = (req.user.role || '').toUpperCase();
    const isAdmin = userRole === 'ADMIN' || userRole === 'SUPER_ADMIN' || req.user.email === (process.env.SUPER_ADMIN_EMAIL || "alterakitcheninteriorr@gmail.com").toLowerCase();
    const isAssignee = task.assignedTo.toString() === req.user._id.toString();

    if (!isAdmin && !isAssignee) {
      return res.status(403).json({
        success: false,
        message: 'Permission denied. You can only update tasks assigned to you.',
      });
    }

    const { progress, status, comment, attachment, attachments, progressImages } = req.body;
    const oldProgress = task.progress;
    const oldStatus = task.status;

    if (progress !== undefined) {
      task.progress = Number(progress);
      if (Number(progress) === 100) {
        task.status = 'Completed';
      } else if (Number(progress) > 0 && (task.status === 'Pending' || task.status === 'To Do')) {
        task.status = 'In Progress';
      }
    }

    if (status !== undefined) {
      task.status = status;
      if (status === 'Completed' && task.progress < 100) {
        task.progress = 100;
      } else if (status === 'In Progress' && task.progress === 0) {
        task.progress = 50;
      }
    }

    if (comment && String(comment).trim()) {
      task.comments.push({
        authorId: req.user._id,
        authorName: req.user.name,
        text: String(comment).trim(),
        createdAt: new Date(),
      });
    }

    const newlySavedFiles = [];

    // Process files from multipart req.files
    if (req.files && Array.isArray(req.files) && req.files.length > 0) {
      for (const file of req.files) {
        const saved = await saveAttachmentFile(
          {
            fileName: file.originalname,
            originalName: file.originalname,
            filePath: file.path,
            buffer: file.buffer,
            fileType: file.mimetype,
            fileSize: file.size,
          },
          req.user._id,
          req.user.name
        );
        if (saved) {
          task.attachments.push(saved);
          newlySavedFiles.push(saved);
        }
      }
    }

    if (attachment) {
      const saved = await saveAttachmentFile(attachment, req.user._id, req.user.name);
      if (saved) {
        task.attachments.push(saved);
        newlySavedFiles.push(saved);
      }
    }

    const rawAttachments = attachments || progressImages;
    if (Array.isArray(rawAttachments)) {
      for (const att of rawAttachments) {
        const saved = await saveAttachmentFile(att, req.user._id, req.user.name);
        if (saved) {
          task.attachments.push(saved);
          newlySavedFiles.push(saved);
        }
      }
    }

    // Save status history record
    if (!task.statusHistory) {
      task.statusHistory = [];
    }
    task.statusHistory.push({
      status: task.status,
      comment: comment ? String(comment).trim() : '',
      updatedBy: req.user._id,
      updatedByName: req.user.name,
      updatedAt: new Date(),
      images: newlySavedFiles.map((f) => ({
        fileName: f.fileName,
        originalName: f.originalName,
        fileUrl: f.fileUrl,
        url: f.url,
        driveFileId: f.driveFileId,
        driveUrl: f.driveUrl,
        fileType: f.fileType || f.mimeType,
        fileSize: f.fileSize,
        uploadedAt: f.uploadedAt || new Date(),
      })),
    });

    try {
      await task.save();
    } catch (saveErr) {
      if (saveErr?.name === 'ValidationError' && saveErr.errors?.status) {
        if (task.status === 'On Hold') task.status = 'Blocked';
        else if (task.status === 'Pending') task.status = 'To Do';
        await task.save();
      } else {
        throw saveErr;
      }
    }

    // Recalculate parent project's overall progress if linked
    let updatedProject = null;
    if (task.projectId) {
      updatedProject = await recalculateProjectProgress(task.projectId);
    }

    // Audit log
    await AuditLog.create({
      userId: req.user._id,
      userName: req.user.name,
      userRole: req.user.role,
      action: 'TASK_UPDATED',
      projectId: task.projectId,
      projectName: task.projectName,
      description: `${req.user.name} updated "${task.name}": Progress ${task.progress}%, Status: ${task.status}${comment ? ` - "${comment}"` : ''}`,
      oldValue: { progress: oldProgress, status: oldStatus },
      newValue: { progress: task.progress, status: task.status },
    });

    // Notify admins if an employee made the update
    if (!isAdmin) {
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
        title: `Task Progress: ${task.name}`,
        message: `${req.user.name} updated task progress to ${task.progress}% (${task.status}) on ${task.projectName}`,
        type: 'TASK',
        linkId: task._id.toString(),
      });
    }

    emitSocket(req, 'task:updated', task);
    emitSocket(req, 'project:updated', updatedProject);

    res.status(200).json({
      success: true,
      data: task,
      project: updatedProject,
    });
  } catch (error) {
    next(error);
  }
};

/**
 * POST /api/tasks/:id/comments
 */
exports.addTaskComment = async (req, res, next) => {
  try {
    const { text } = req.body;
    if (!text) {
      return res.status(400).json({ success: false, message: 'Comment text is required' });
    }

    const task = await Task.findById(req.params.id);
    if (!task) {
      return res.status(404).json({ success: false, message: 'Task not found' });
    }

    task.comments.push({
      authorId: req.user._id,
      authorName: req.user.name,
      text,
      createdAt: new Date(),
    });
    try {
      await task.save();
    } catch (saveErr) {
      if (saveErr?.name === 'ValidationError' && saveErr.errors?.status) {
        if (task.status === 'On Hold') task.status = 'Blocked';
        else if (task.status === 'Pending') task.status = 'To Do';
        await task.save();
      } else {
        throw saveErr;
      }
    }

    emitSocket(req, 'task:updated', task);

    res.status(201).json({ success: true, data: task });
  } catch (error) {
    next(error);
  }
};

/**
 * PUT /api/tasks/:id
 * Admin or Project Manager edits task details, reassignment, or deadline
 */
exports.updateTask = async (req, res, next) => {
  try {
    const task = await Task.findById(req.params.id);
    if (!task) {
      return res.status(404).json({ success: false, message: 'Task not found' });
    }

    const project = task.projectId ? await Project.findById(task.projectId) : null;
    const isAdmin = checkIsAdmin(req.user);
    const isPM = project && project.projectManager?.userId?.toString() === req.user._id.toString();
    if (!isAdmin && !isPM) {
      return res.status(403).json({ success: false, message: 'Only Admins or Project Managers can edit tasks.' });
    }

    const oldAssignee = String(task.assignedTo || '');
    const oldDueDate = String(task.dueDate || '');

    const { name, title, description, assignedTo, priority, startDate, dueDate, status, progress } = req.body;
    if (name || title) task.name = name || title;
    if (description !== undefined) task.description = description;
    if (priority) task.priority = priority;
    if (startDate !== undefined) task.startDate = startDate;
    if (dueDate !== undefined) task.dueDate = dueDate;
    if (status) task.status = status;
    if (progress !== undefined) task.progress = Number(progress);

    if (assignedTo && String(assignedTo) !== oldAssignee) {
      const newAssignee = await User.findById(assignedTo);
      if (!newAssignee || newAssignee.isDeleted || newAssignee.status === 'DELETED') {
        return res.status(404).json({ success: false, message: 'Active employee not found for reassignment.' });
      }
      task.assignedTo = newAssignee._id;
      task.assignedToName = newAssignee.name;
    }

    await task.save();
    const updatedProject = await recalculateProjectProgress(task.projectId);

    await AuditLog.create({
      userId: req.user._id,
      userName: req.user.name,
      userRole: req.user.role,
      action: 'TASK_EDITED',
      projectId: task.projectId,
      projectName: task.projectName,
      description: `Task "${task.name}" edited by ${req.user.name}`,
    }).catch(() => {});

    if (String(task.assignedTo) !== oldAssignee) {
      await createAndEmitNotification({
        req,
        recipientId: task.assignedTo,
        senderId: req.user._id,
        senderName: req.user.name,
        title: 'Task Assigned to You',
        message: `You were assigned task "${task.name}"${task.dueDate ? ` (Due: ${task.dueDate})` : ''}`,
        type: 'TASK',
        linkId: task._id.toString(),
      });
    } else if (dueDate !== undefined && String(dueDate) !== oldDueDate && task.assignedTo) {
      await createAndEmitNotification({
        req,
        recipientId: task.assignedTo,
        senderId: req.user._id,
        senderName: req.user.name,
        title: 'Task Deadline Updated',
        message: `Deadline for "${task.name}" was updated to ${task.dueDate || 'Not Set'}`,
        type: 'TASK',
        linkId: task._id.toString(),
      });
    }

    emitSocket(req, 'task:updated', task);
    if (updatedProject) emitSocket(req, 'project:updated', updatedProject);

    res.status(200).json({ success: true, data: task, project: updatedProject });
  } catch (error) {
    next(error);
  }
};

/**
 * DELETE /api/tasks/:id
 * Admin only
 */
exports.deleteTask = async (req, res, next) => {
  try {
    const task = await Task.findById(req.params.id);
    if (!task) {
      return res.status(404).json({ success: false, message: 'Task not found' });
    }

    const projectId = task.projectId;
    if (Array.isArray(task.attachments)) {
      for (const att of task.attachments) {
        const dId = att.driveFileId || googleDriveService.extractDriveFileId(att.fileUrl || att.url || att.driveUrl);
        if (dId) googleDriveService.deleteFileFromDrive(dId).catch(() => {});
      }
    }

    await Task.findByIdAndDelete(req.params.id);

    const updatedProject = await recalculateProjectProgress(projectId);

    await AuditLog.create({
      userId: req.user._id,
      userName: req.user.name,
      userRole: req.user.role,
      action: 'TASK_DELETED',
      projectId,
      projectName: task.projectName,
      description: `Task "${task.name}" deleted by ${req.user.name}`,
    }).catch(() => {});

    emitSocket(req, 'task:deleted', { id: req.params.id });
    if (updatedProject) emitSocket(req, 'project:updated', updatedProject);

    res.status(200).json({ success: true, data: {} });
  } catch (error) {
    next(error);
  }
};

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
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

// @desc    Stream/download a task attachment with auth & permission validation
// @route   GET /api/tasks/:id/attachments/:attId
// @access  Private (Admin, Assignee, Creator, or Project Team Member)
exports.openTaskAttachment = async (req, res, next) => {
  try {
    const task = await Task.findById(req.params.id).lean();
    if (!task) {
      return res.status(404).json({ success: false, message: 'Task not found.' });
    }

    const isAdmin = checkIsAdmin(req.user);
    const uid = String(req.user._id);
    let hasAccess =
      isAdmin ||
      (task.assignedTo && String(task.assignedTo) === uid) ||
      (task.createdBy && String(task.createdBy) === uid);

    if (!hasAccess && task.projectId) {
      const project = await Project.findById(task.projectId)
        .select('assignedTeam projectManager createdBy')
        .lean();
      if (project) {
        hasAccess =
          (project.createdBy && String(project.createdBy) === uid) ||
          (project.projectManager?.userId && String(project.projectManager.userId) === uid) ||
          (Array.isArray(project.assignedTeam) &&
            project.assignedTeam.some((m) => m.userId && String(m.userId) === uid));
      }
    }

    if (!hasAccess) {
      return res.status(403).json({
        success: false,
        message: 'Not authorized to access attachments for this task.',
      });
    }

    const attachments = Array.isArray(task.attachments) ? task.attachments : [];
    const attParam = String(req.params.attId || '');
    let att = attachments.find((a) => a._id && String(a._id) === attParam);
    if (!att && /^\d+$/.test(attParam)) {
      att = attachments[parseInt(attParam, 10)];
    }
    if (!att) {
      return res.status(404).json({ success: false, message: 'Attachment not found on this task.' });
    }

    const rawUrl = String(att.fileUrl || att.url || '').trim();
    let driveFileId = att.driveFileId || '';
    if (!driveFileId && rawUrl.includes('/api/files/drive/')) {
      driveFileId = rawUrl.split('/api/files/drive/')[1].split(/[?#]/)[0];
    }

    if (driveFileId) {
      return await googleDriveService.streamDriveFile(driveFileId, res);
    }

    if (!rawUrl) {
      return res.status(404).json({ success: false, message: 'Attachment URL is missing.' });
    }

    if (rawUrl.startsWith('http://') || rawUrl.startsWith('https://')) {
      return res.redirect(rawUrl);
    }

    // Resolve local file safely inside backend/uploads
    const uploadsRoot = path.resolve(__dirname, '../../uploads');
    let relPath = rawUrl.replace(/^\/+/, '').replace(/^uploads\/uploads\//, 'uploads/');
    if (relPath.startsWith('uploads/')) {
      relPath = relPath.slice('uploads/'.length);
    }
    const localPath = path.resolve(uploadsRoot, relPath);

    if (!localPath.startsWith(uploadsRoot + path.sep)) {
      return res.status(403).json({ success: false, message: 'Invalid attachment path.' });
    }

    if (!fs.existsSync(localPath)) {
      return res.status(404).json({
        success: false,
        message: 'Attachment file is missing from server storage.',
      });
    }

    const fileName = att.originalName || att.fileName || att.name || path.basename(localPath);
    const ext = path.extname(fileName || localPath).toLowerCase();
    const contentType = att.fileType || att.mimeType || MIME_BY_EXT[ext] || 'application/octet-stream';
    const isInline = contentType.startsWith('image/') || contentType === 'application/pdf';
    const forceDownload = req.query.download === '1';

    res.setHeader('Content-Type', contentType);
    res.setHeader(
      'Content-Disposition',
      `${forceDownload || !isInline ? 'attachment' : 'inline'}; filename="${encodeURIComponent(fileName)}"`
    );
    fs.createReadStream(localPath).pipe(res);
  } catch (error) {
    next(error);
  }
};
