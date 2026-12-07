const express = require('express');
const router = express.Router();
const { protect, checkPermission } = require('../middleware/auth');
const taskController = require('../controllers/taskController');

const { handleUpload, uploadConfig } = require('../middleware/upload');

router.use(protect);

router.get('/my-tasks', taskController.getEmployeeTasks);
router.get('/:id/attachments/:attId', taskController.openTaskAttachment);

router.route('/')
  .get(checkPermission('tasks', 'view'), taskController.getTasks)
  .post(checkPermission('tasks', 'create'), handleUpload('attachments', uploadConfig.MAX_UPLOAD_FILES), taskController.createTask);

router.route('/:id')
  .get(taskController.getTask)
  .put(checkPermission('tasks', 'edit'), handleUpload('attachments', uploadConfig.MAX_UPLOAD_FILES), taskController.updateTask)
  .delete(checkPermission('tasks', 'delete'), taskController.deleteTask);

router.patch('/:id/progress', handleUpload('attachments', uploadConfig.MAX_UPLOAD_FILES), taskController.updateTaskProgress);
router.patch('/:id/status', handleUpload('attachments', uploadConfig.MAX_UPLOAD_FILES), taskController.updateTaskProgress);
router.post('/:id/comments', taskController.addTaskComment);

module.exports = router;
