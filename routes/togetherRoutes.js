const express = require('express');
const { protect } = require('../middleware/authMiddleware');
const { joinStatus } = require('../controllers/togetherController');

const router = express.Router();
router.use(protect);
router.post('/:userId/join', joinStatus);

module.exports = router;
