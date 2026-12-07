const express = require('express');
const router = express.Router();
const { protect, authorize } = require('../middleware/auth');
const { handleUpload } = require('../middleware/upload');
const issueController = require('../controllers/issueController');

router.use(protect);

router.route('/')
  .get(issueController.getIssues)
  .post(handleUpload('photo', 1), issueController.reportIssue);

router.route('/:id')
  .patch(handleUpload('photo', 1), issueController.updateIssue)
  .delete(authorize('ADMIN'), async (req, res, next) => {
    try {
      const ProjectIssue = require('../models/ProjectIssue');
      const deleted = await ProjectIssue.findByIdAndDelete(req.params.id);
      if (!deleted) return res.status(404).json({ success: false, message: 'Issue not found' });
      res.status(200).json({ success: true, message: 'Issue deleted.' });
    } catch (err) {
      next(err);
    }
  });

router.patch('/:id/status', handleUpload('photo', 1), issueController.updateIssue);

module.exports = router;
