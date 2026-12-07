const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/auth');
const { handleUpload } = require('../middleware/upload');
const issueController = require('../controllers/issueController');

router.use(protect);

router.route('/')
  .get(issueController.getIssues)
  .post(handleUpload('photo', 1), issueController.reportIssue);

router.route('/:id')
  .patch(issueController.updateIssue);

module.exports = router;
