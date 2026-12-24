const express = require('express');
const router = express.Router();
const {
  registerUser,
  loginUser,
  checkUserExists
} = require('../controllers/authController');
const { loginRateLimiter } = require('../middleware/loginRateLimiter');

// Authentication routes - all public
router.post('/register', registerUser);
router.post('/login', loginRateLimiter, loginUser); // Lockout after repeated failed logins for the same account
router.post('/check', checkUserExists);

// ✅ FIX: Health check endpoint for connection testing
router.get('/test', (req, res) => {
  res.status(200).json({
    success: true,
    message: 'Server is running',
    timestamp: new Date().toISOString()
  });
});

// Alternative health check at root
router.get('/health', (req, res) => {
  res.status(200).json({
    success: true,
    status: 'healthy',
    uptime: process.uptime(),
    timestamp: new Date().toISOString()
  });
});

module.exports = router;
