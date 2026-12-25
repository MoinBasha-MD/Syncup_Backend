const express = require('express');
const { protect } = require('../middleware/authMiddleware');
const { getMine, setMine, clearMine } = require('../controllers/upForController');

const router = express.Router();
router.use(protect);
router.route('/').get(getMine).put(setMine).delete(clearMine);

module.exports = router;
