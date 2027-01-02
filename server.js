require('./utils/redactLogs').installLogRedaction(); // first, so every later log line passes through it
const express = require('express');

const dotenv = require('dotenv');

const cors = require('cors');

const compression = require('compression');

const fs = require('fs');

const path = require('path');

const https = require('https');

const http = require('http');

const os = require('os');

const { 


  performanceOptimization, 

  memoryMonitor, 

  getPerformanceStats,

  optimizeConnectionPool 

} = require('./middleware/performanceMiddleware');

const { videoStreamingHandler, mediaCacheControl } = require('./middleware/videoStreamingMiddleware');

const connectDB = require('./config/db');

const { notFound, errorHandler } = require('./middleware/errorMiddleware');

const { 

  securityHeaders, 

  apiLimiter,
  uploadLimiter,

  authLimiter, 

  userDataLimiter, 

  contactLimiter, 

  statusLimiter,

  sanitizeRequestPayload,

  xssProtection,

  hppProtection,

  requestSizeLimiter

} = require('./middleware/securityMiddleware');

const authRoutes = require('./routes/authRoutes');

const userRoutes = require('./routes/userRoutes');

const statusRoutes = require('./routes/statusRoutes');

const statusManagementRoutes = require('./routes/statusManagementRoutes');

const statusPrivacyRoutes = require('./routes/statusPrivacyRoutes');

const bulkOperationsRoutes = require('./routes/bulkOperationsRoutes');

const userDataRoutes = require('./routes/userDataRoutes');

const contactRoutes = require('./routes/contactRoutes');

const uploadRoutes = require('./routes/uploadRoutes');

// Calendar integration disabled (frontend feature removed). Re-enable with the mounts below.
// const calendarRoutes = require('./routes/calendarRoutes');

const chatRoutes = require('./routes/chatRoutes');

const groupRoutes = require('./routes/groupRoutes');

const groupChatRoutes = require('./routes/groupChatRoutes');

const postRoutes = require('./routes/postRoutes');

const storyRoutes = require('./routes/storyRoutes');

const blinkRoutes = require('./routes/blinkRoutes');

const friendRoutes = require('./routes/friendRoutes');
const pulseRoutes = require('./routes/pulseRoutes');

const profileRoutes = require('./routes/profileRoutes');

const diyaRequestRoutes = require('./routes/diyaRequestRoutes');

const diyaMemoryRoutes = require('./routes/diyaMemoryRoutes');

const aiMessageRoutes = require('./routes/aiMessageRoutes');

const aiInstanceRoutes = require('./routes/aiInstanceRoutes');

const aiCommunicationRoutes = require('./routes/aiCommunicationRoutes');

const globalSearchRoutes = require('./routes/globalSearchRoutes');

const connectionRoutes = require('./routes/connectionRoutes');

const blockRoutes = require('./routes/blockRoutes');

const callRoutes = require('./routes/callRoutes');

const locationRoutes = require('./routes/locationRoutes');

const meetupRoutes = require('./routes/meetupRoutes');

const agentRoutes = require('./routes/agentRoutes');

const agentDashboardRoutes = require('./routes/agentDashboardRoutes');

const advancedDashboardRoutes = require('./routes/advancedDashboardRoutes');

const pageRoutes = require('./routes/pageRoutes');

const pagePostRoutes = require('./routes/pagePostRoutes');

const dailyScheduleRoutes = require('./routes/dailyScheduleRoutes');

// Doc Space disabled until the feature returns. Re-enable these requires and
// the matching mounts below together.
// const docSpaceRoutes = require('./routes/docSpaceRoutes');

// const docSpaceSharingRoutes = require('./routes/docSpaceSharingRoutes');

// const docSpaceAnalyticsRoutes = require('./routes/docSpaceAnalyticsRoutes');

// const docSpaceAccessRequestRoutes = require('./routes/docSpaceAccessRequestRoutes'); // ⚡ FIX: Access requests

// const categoryRoutes = require('./routes/categoryRoutes');

// const docSpaceSearchRoutes = require('./routes/docSpaceSearchRoutes');

const otpRoutes = require('./routes/otpRoutes');

const cryptoRoutes = require('./routes/cryptoRoutes');
const e2eeRoutes = require('./routes/e2eeRoutes');
const mediaRoutes = require('./routes/mediaRoutes');
const blobRoutes = require('./routes/blobRoutes');
const { requireMediaAccess } = require('./middleware/mediaAccess');
const deviceRoutes = require('./routes/deviceRoutes');

const placesRoutes = require('./routes/placesRoutes');

const encryptedFileRoutes = require('./routes/encryptedFileRoutes');

const imageSpaceRoutes = require('./routes/imageSpaceRoutes');

const musicRoutes = require('./routes/musicRoutes');

const container = require('./config/container');

const { initializeSocketIO } = require('./socketManager');

const { logStartup, serverLogger } = require('./utils/loggerSetup');

const agentIntegrationService = require('./services/agentIntegrationService');

const SelfHealingService = require('./services/selfHealingService');

const DynamicScalingService = require('./services/dynamicScalingService');

const AgentIntelligenceService = require('./services/agentIntelligenceService');

const placesRefreshJob = require('./jobs/placesRefreshJob');

// Admin dependencies removed for production



// Load environment variables

dotenv.config();

// Fail fast in production when ADMIN_JWT_SECRET is missing/weak
require('./config/adminSecrets').getAdminJwtSecret();
require('./utils/adminCrypto').getTotpEncKey();






// Connect to database with optimized connection pool

connectDB(optimizeConnectionPool());



// Initialize express

const app = express();



// Trust proxy - Required for rate limiting behind Nginx reverse proxy

app.set('trust proxy', 1);

app.use((req, res, next) => {
  req.id = String(req.headers['x-request-id'] || require('crypto').randomUUID()).slice(0, 128);
  res.setHeader('X-Request-Id', req.id);
  next();
});



// Start memory monitoring

memoryMonitor();



// Security middleware (order matters!)

const { ipBlocker, suspiciousPatternDetector } = require('./middleware/ipBlockMiddleware');

app.use(ipBlocker); // Block known malicious IPs (FIRST - before any processing)

app.use(suspiciousPatternDetector); // Monitor suspicious patterns

app.use(securityHeaders); // Add security headers

app.use(requestSizeLimiter); // Limit request size

app.use(hppProtection); // Prevent HTTP Parameter Pollution

app.use(xssProtection); // XSS protection



// Compression middleware (should be early in the stack)

app.use(compression({

  filter: (req, res) => {

    if (req.headers['x-no-compression']) {

      return false;

    }

    return compression.filter(req, res);

  },

  threshold: 1024 // Only compress responses larger than 1KB

}));



// Performance optimization middleware (early in the stack)

app.use(...performanceOptimization());



// Basic middleware

// Tight body cap for Sync Space surfaces — must run BEFORE the global 200mb parsers.
app.use(
  ['/api/partner/v1', '/api/sync-space', '/oauth', '/partners', '/partners-admin'],
  require('./middleware/syncSpaceBodyLimit')(64 * 1024)
);

// JSON/urlencoded/raw bodies are small (metadata, keys, captions). File and
// video uploads are multipart and handled by multer with their own limits.
app.use(express.json({

  limit: '10mb',

  verify: (req, res, buf) => {

    // Store raw body for webhook verification if needed

    req.rawBody = buf;

  }

})); // Limit request body size

app.use(express.urlencoded({ extended: true, limit: '10mb' }));

app.use(express.raw({ limit: '10mb' })); // For raw binary data

// NoSQL sanitization must run after the body parsers above (they populate req.body)
app.use(sanitizeRequestPayload);

// Bound every listing endpoint's page/limit/skip/offset in one place.
app.use(require('./middleware/paginationClamp'));



// Create uploads directory if it doesn't exist

const uploadsDir = path.join(__dirname, 'uploads');

if (!fs.existsSync(uploadsDir)) {

  fs.mkdirSync(uploadsDir, { recursive: true });

  console.log('📁 Created uploads directory:', uploadsDir);

}



// Create story-images subdirectory if it doesn't exist

const storyImagesDir = path.join(uploadsDir, 'story-images');

if (!fs.existsSync(storyImagesDir)) {

  fs.mkdirSync(storyImagesDir, { recursive: true });

  console.log('📁 Created story-images directory:', storyImagesDir);

}



// Create profile-images subdirectory if it doesn't exist

const profileImagesDir = path.join(uploadsDir, 'profile-images');

if (!fs.existsSync(profileImagesDir)) {

  fs.mkdirSync(profileImagesDir, { recursive: true });

  console.log('📁 Created profile-images directory:', profileImagesDir);

}



// Create chat-images subdirectory if it doesn't exist

const chatImagesDir = path.join(uploadsDir, 'chat-images');

if (!fs.existsSync(chatImagesDir)) {

  fs.mkdirSync(chatImagesDir, { recursive: true });

  console.log('📁 Created chat-images directory:', chatImagesDir);

}



// Enhanced CORS configuration for better network accessibility

app.use(cors({

  origin: function(origin, callback) {

    console.log('🔍 CORS Request from origin:', origin);

    console.log('🔍 NODE_ENV:', process.env.NODE_ENV);

    

    // Allow requests with no origin (like mobile apps, curl, etc.)

    if (!origin) {

      console.log('✅ CORS: Allowing request with no origin');

      return callback(null, true);

    }

    

    // Allow all origins in development mode

    if (process.env.NODE_ENV !== 'production') {

      console.log('✅ CORS: Allowing all origins (development mode)');

      return callback(null, true);

    }

    

    // In production, check allowed origins

    // The marketing site lives on crackman.in — always allow it for the public waitlist.
    const allowedOrigins = [
      'https://crackman.in',
      'https://www.crackman.in',
      'https://admin.crackman.in',
      ...(process.env.ALLOWED_ORIGINS?.split(',').map((o) => o.trim()).filter(Boolean) || []),
    ];

    console.log('🔍 Allowed origins:', allowedOrigins);

    if (allowedOrigins.includes(origin)) {

      console.log('✅ CORS: Origin allowed');

      return callback(null, true);

    }

    

    console.log('❌ CORS: Origin not allowed');

    return callback(new Error('Not allowed by CORS'));

  },

  methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS', 'HEAD'],

  allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'Accept', 'Origin'],

  credentials: true,

  maxAge: 86400, // 24 hours

  preflightContinue: false,

  optionsSuccessStatus: 204

}));



// Make container available in requests

app.use((req, res, next) => {

  req.container = container;

  next();

});



// Production setup - Admin panels removed



// Handle Chrome DevTools request to prevent 404 errors

app.get('/.well-known/appspecific/com.chrome.devtools.json', (req, res) => {

  res.status(204).end(); // No Content - silently handle the request

});



// Health check and monitoring routes (before API versioning)

const { healthCheck, liveness, readiness, metrics } = require('./middleware/healthCheckMiddleware');

app.get('/health', healthCheck);

app.get('/api/health', healthCheck); // ✅ FIX: Add /api/health endpoint

app.get('/health/live', liveness);

app.get('/health/ready', readiness);

app.get('/metrics', metrics);



// Performance metrics endpoint - Secured (requires authentication)

const { verifyToken: adminAuthMiddleware } = require('./routes/adminAuthRoutes');

app.get('/performance', adminAuthMiddleware, (req, res) => {

  const stats = getPerformanceStats();

  res.json({

    success: true,

    data: {

      ...stats,

      timestamp: new Date().toISOString(),

      server: {

        pid: process.pid,

        platform: process.platform,

        nodeVersion: process.version,

        cpuCount: os.cpus().length

      }

    }

  });

});



// In-process request metrics for the admin dashboard (rolling 60s window)
app.use('/api', require('./services/adminMetrics').requestCounter);

// API versioning middleware

const { apiVersioning } = require('./middleware/versionMiddleware');

app.use('/api', apiVersioning);

// Maintenance mode: 503s user-facing /api traffic when enabled (admin + health exempt)
app.use('/api', require('./middleware/maintenanceMode').maintenanceMode);



// Create logs directory if it doesn't exist

if (!fs.existsSync(path.join(__dirname, 'logs'))) {

  fs.mkdirSync(path.join(__dirname, 'logs'));

}



// Apply rate limiters to specific routes for better performance and security

// The app asks /auth/test whether the server is reachable. Counting that locked out everyone behind one shared network.
app.use('/api/auth', (req, res, next) => (req.path === '/test' ? next() : authLimiter(req, res, next)), authRoutes); // Authentication routes with stricter limits

app.use('/api/users', apiLimiter, userRoutes); // User routes

app.use('/api/users', apiLimiter, require('./routes/publicStatusRoutes')); // Public status for dial pad

app.use('/api/users', userDataLimiter, userDataRoutes); // User data routes with userId parameter

app.use('/api/status', statusLimiter, statusRoutes); // Status history, templates, schedules

app.use('/api/status-management', statusLimiter, statusManagementRoutes); // Current status management

app.use('/api/status-privacy', statusLimiter, statusPrivacyRoutes); // Current status management

app.use('/api/primary-time', apiLimiter, require('./routes/primaryTimeRoutes')); // Primary Time profiles

app.use('/api/location', apiLimiter, locationRoutes); // Location and geocoding services

app.use('/api/location-sharing', apiLimiter, require('./routes/locationSharingRoutes')); // Location sharing controls

app.use('/api/maya/requests', apiLimiter, require('./routes/mayaRequestRoutes')); // Maya-to-Maya requests

app.use('/api/meetups', apiLimiter, meetupRoutes); // Meetup: shared destination + group live tracking

app.use('/api/bulk', apiLimiter, bulkOperationsRoutes); // Bulk operations

app.use('/api/contacts', contactLimiter, contactRoutes); // Contact management routes

app.use('/api/upload', uploadRoutes); // File upload routes (auth + per-user upload limiter applied inside routes)

// Calendar integration disabled (frontend feature removed).
// app.use('/api/calendar', apiLimiter, calendarRoutes); // Calendar integration routes

app.use('/api/chat', apiLimiter, chatRoutes); // Chat messaging routes

app.use('/api/image-space', apiLimiter, imageSpaceRoutes); // Image Space (private image gallery)

app.use('/api/groups', apiLimiter, groupRoutes); // Contact group management routes

app.use('/api/group-chats', apiLimiter, groupChatRoutes); // Group chat messaging routes

app.use('/api/posts', apiLimiter, postRoutes); // User posts management routes

app.use('/api/stories', apiLimiter, storyRoutes); // Stories management routes

app.use('/api/blinks', apiLimiter, blinkRoutes); // Blinks management routes

app.use('/api/friends', apiLimiter, friendRoutes); // Friends management routes (NEW)

app.use('/api/pulse', apiLimiter, pulseRoutes); // Pulse feature routes

app.use('/api', apiLimiter, profileRoutes); // Profile routes (public profile, friend profile, follow/unfollow)

app.use('/api/diya', apiLimiter, diyaRequestRoutes); // Cross-user Diya communication routes

app.use('/api/diya', apiLimiter, diyaMemoryRoutes); // Diya conversation memory routes

app.use('/api/ai', apiLimiter, aiMessageRoutes); // AI-to-AI messaging routes (legacy)

app.use('/api/ai', apiLimiter, aiInstanceRoutes); // AI instance management routes

app.use('/api/ai', apiLimiter, aiCommunicationRoutes); // AI-to-AI communication routes

app.use('/api/search', apiLimiter, globalSearchRoutes); // Global user search routes

app.use('/api/search', apiLimiter, require('./routes/searchRoutes')); // Unified search (people + pages)

app.use('/api/connections', apiLimiter, connectionRoutes); // Connection request management routes

app.use('/api/blocks', apiLimiter, blockRoutes); // User blocking management routes

app.use('/api/calls', apiLimiter, callRoutes); // Call history and management routes

app.use('/api/agents', apiLimiter, agentRoutes); // Agentic framework management routes

app.use('/api/pages', apiLimiter, pageRoutes); // Pages management routes (Phase 1)

app.use('/api/pages', apiLimiter, pagePostRoutes); // Page posts routes (Phase 2)

app.use('/api/pages', apiLimiter, require('./routes/pageChatRoutes')); // Page chat / messaging routes

app.use('/api/daily-schedule', apiLimiter, dailyScheduleRoutes); // Daily schedule management routes

// Doc Space disabled until the feature returns (frontend removed). Maya
// document routes and document categories are Doc Space-backed, so they go
// with it. Maya-to-Maya requests (/api/maya/requests) are unrelated and stay.
// app.use('/api/doc-space', apiLimiter, docSpaceRoutes); // Doc Space management routes (Maya AI document sharing)

// app.use('/api/doc-space-sharing', apiLimiter, docSpaceSharingRoutes); // Doc Space sharing with people view

// app.use('/api/doc-space', apiLimiter, docSpaceAnalyticsRoutes); // Doc Space analytics and access control

// app.use('/api/doc-space', apiLimiter, docSpaceSearchRoutes); // Doc Space search and collections

// app.use('/api/doc-space-download', apiLimiter, require('./routes/docSpaceDownloadRoutes')); // Doc Space file download with proper headers

// app.use('/api/doc-space-access-requests', apiLimiter, docSpaceAccessRequestRoutes); // ⚡ FIX: Doc Space access requests

// app.use('/api/categories', apiLimiter, categoryRoutes); // Document categories

// app.use('/api/maya', apiLimiter, require('./routes/mayaDocumentRoutes')); // Maya document request routes

app.use('/api/sos', apiLimiter, require('./routes/sosRoutes')); // SOS emergency alert routes

app.use('/api/otp', apiLimiter, otpRoutes); // OTP verification routes (email verification)

app.use('/api/crypto', apiLimiter, cryptoRoutes); // E2EE key exchange routes (Phase 1)
app.use('/api/e2ee', apiLimiter, e2eeRoutes); // E2EE v2 device directory routes
app.use('/api/media', apiLimiter, mediaRoutes); // Signed media-token issuance
app.use('/api/blobs', apiLimiter, blobRoutes); // E2EE ciphertext blobs
app.use('/api/devices', apiLimiter, deviceRoutes); // Linked device pairing and session routes

app.use('/api/hashtags', apiLimiter, require('./routes/hashtagRoutes')); // Hashtag management routes (trending, search, stats)
app.use('/api/music', apiLimiter, musicRoutes); // Music library routes (browse, stream, trending)

app.use('/api/notifications', apiLimiter, require('./routes/fcmRoutes')); // FCM token registration routes
app.use('/api/notifications', apiLimiter, require('./routes/notificationFeedRoutes')); // Notification feed (comments, replies, likes, mentions)

app.use('/api/fcm-diagnostics', apiLimiter, require('./routes/fcmDiagnostics')); // FCM token diagnostics

// Admin v2 API (SyncUp Command) — MUST be before every legacy /api/admin mount
app.use('/api/admin/v2', require('./routes/adminV2'));

app.use('/api/admin', apiLimiter, require('./routes/adminCleanupRoutes')); // Admin cleanup routes

app.use('/api', apiLimiter, require('./routes/savedVibesRoutes')); // Saved vibes and collections routes (Feature 1)

app.use('/api', apiLimiter, require('./routes/commentMentionsRoutes')); // Comment mentions/tagging routes (Feature 2)

app.use('/api/up-for', apiLimiter, require('./routes/upForRoutes')); // "Both in": private picks, shown only on a match
app.use('/api/together', apiLimiter, require('./routes/togetherRoutes')); // Join a friend's status
app.use('/api/intent-notifications', apiLimiter, require('./routes/intentNotificationRoutes')); // Intent notifications (visual contact indicators)

app.use('/api/places', apiLimiter, placesRoutes); // Places caching and nearby places (Geoapify integration)

app.use('/api/open-network', apiLimiter, require('./routes/openNetworkRoutes')); // Open Network: membership, viewport, nearby, feed

app.use('/api/sync-space', apiLimiter, require('./routes/syncSpaceRoutes'));

app.use('/api/waitlist', apiLimiter, require('./routes/waitlistRoutes')); // Launch waitlist: public join + count, admin list

app.use('/api/partner/v1', apiLimiter, require('./routes/partnerApiRoutes'));

app.use('/partners', require('./routes/partnerPortalRoutes'));

app.use('/oauth', require('./routes/oauthRoutes'));

app.use('/partners-admin', require('./routes/partnerAdminRoutes'));

app.use('/api/ripples', apiLimiter, require('./routes/rippleRoutes')); // Open Network: Ripple CRUD

// Public Ripple share landing — unfurlable /r/:id pages, no auth.
app.use('/r', apiLimiter, require('./routes/rippleShareRoutes'));
app.use('/m', apiLimiter, require('./routes/meetupShareRoutes')); // the same for an invitation to a meetup

app.use('/agent-dashboard', agentDashboardRoutes); // Agent visualization dashboard



// Admin Dashboard Routes (for admin panel at localhost:3001)

const adminDashboardRoutes = require('./routes/adminDashboardRoutes');

const { router: adminAuthRoutes } = require('./routes/adminAuthRoutes');

const adminUserStatusRoutes = require('./routes/adminUserStatusRoutes');



// Admin authentication routes (public)

app.use('/api/admin/auth', adminAuthRoutes);



// Admin user status routes (protected) - MUST BE BEFORE adminDashboardRoutes to avoid route conflicts

app.use('/api/admin/users', adminUserStatusRoutes); // User status management API (JWT auth inside route)



// Admin dashboard routes (protected)

app.use('/api/admin', adminAuthMiddleware, adminDashboardRoutes); // Admin panel API endpoints
app.use('/api/admin', adminAuthMiddleware, require('./routes/adminNotificationRoutes')); // Admin push notifications (v2 envelope)



// 🔐 ENCRYPTED FILE ROUTES (MUST BE BEFORE STATIC FILE SERVING)

// All file requests go through decryption middleware

// 🔐 MEDIA ACCESS GATE — media is only available to the Syncup app.
// Accepts a signed ?mt= token or a Bearer JWT. While MEDIA_AUTH_ENFORCE is
// not 'true', unauthenticated requests fall through (grace for old builds).
app.use('/api/uploads', requireMediaAccess);

app.use('/api', encryptedFileRoutes);



// 🔐 MEDIA DECRYPTION MIDDLEWARE - DISABLED (encryption disabled for better performance)

// const mediaDecryptionMiddleware = require('./middleware/mediaDecryptionMiddleware');

// app.use('/uploads', mediaDecryptionMiddleware);

// app.use('/api/uploads', mediaDecryptionMiddleware);



// 🔐 MEDIA ACCESS GATE — covers every /uploads mount below (profile-images,
// post-media streaming, music-library, chat-*, documents, etc.)
app.use('/uploads', requireMediaAccess);

// ✅ Profile Image Validator - Check file existence before serving

const { validateProfileImage } = require('./middleware/profileImageValidator');

app.use('/uploads/profile-images', validateProfileImage);



// ✅ Serve uploads directory with optimized video streaming

app.use('/uploads/post-media', mediaCacheControl, videoStreamingHandler('post-media'));

// serve-static's default setHeaders would overwrite the private Cache-Control
// set above with 'public, max-age=0' — force private, keep the 1y max-age that
// mediaCacheControl applied to media files, default 0 for everything else.
const privateStaticHeaders = (res) => {
  const existing = res.getHeader('Cache-Control');
  res.setHeader(
    'Cache-Control',
    existing ? String(existing).replace(/^public/i, 'private') : 'private, max-age=0'
  );
};

app.use('/uploads/music-library', mediaCacheControl, express.static(path.join(__dirname, 'uploads', 'music-library'), { setHeaders: privateStaticHeaders }));
app.use('/uploads', mediaCacheControl, express.static(path.join(__dirname, 'uploads'), { setHeaders: privateStaticHeaders }));



// Serve static files from public directory (for JS, CSS, images)

// index: false — don't auto-serve index.html at '/', so the root route can
// content-negotiate: browsers get the landing page, API clients get JSON.
app.use(express.static(path.join(__dirname, 'public'), { index: false }));



// Root route — web page for browsers, minimal response for API clients

app.get('/', (req, res) => {

  if (req.accepts(['html', 'json']) === 'html') {

    return res.sendFile(path.join(__dirname, 'public', 'index.html'));

  }

  // Minimal response - don't expose version or server details

  res.status(404).json({

    success: false,

    message: 'Not Found'

  });

});



// API Documentation page (for developers)

app.get('/api/docs', (req, res) => {

  res.sendFile(path.join(__dirname, 'public', 'api-docs.html'));

});



// API base route - Secured to prevent information disclosure

app.get('/api', (req, res) => {

  res.status(404).json({

    success: false,

    message: 'Not Found'

  });

});



// Network diagnostic endpoint - Removed for security (exposed server details)



// ✅ FIX: Removed duplicate health check endpoints (already defined at line 197-198)



// Error handling middleware

app.use(notFound);

app.use(errorHandler);



// Server configuration

const PORT = process.env.PORT || 5000;

const HOST = process.env.HOST || '0.0.0.0'; // Listen on all network interfaces

const NETWORK_IP = getNetworkIP(); // Get dynamic network IP



// Helper function to get network IP

function getNetworkIP() {

  const interfaces = os.networkInterfaces();

  for (const name of Object.keys(interfaces)) {

    for (const iface of interfaces[name]) {

      if (iface.family === 'IPv4' && !iface.internal) {

        return iface.address;

      }

    }

  }

  return 'localhost';

}



// Check if we're in production mode

let server;

if (process.env.NODE_ENV === 'production' && fs.existsSync('./ssl/key.pem') && fs.existsSync('./ssl/cert.pem')) {

  // HTTPS server for production

  const httpsOptions = {

    key: fs.readFileSync('./ssl/key.pem'),

    cert: fs.readFileSync('./ssl/cert.pem')

  };

  

  server = https.createServer(httpsOptions, app).listen(PORT, HOST, () => {

    console.log(`🚀 HTTPS Server running on https://${HOST}:${PORT}`);

    console.log(`📱 Local access: https://localhost:${PORT}`);

    console.log(`🌐 Network access: https://${NETWORK_IP}:${PORT}`);

    console.log(`🔒 Running in PRODUCTION mode with SSL`);

  });

} else {

  // HTTP server for development

  server = http.createServer(app);

  server.listen(PORT, HOST, () => {

    console.log(`🚀 HTTP Server running on http://${HOST}:${PORT}`);

    console.log(`📱 Local access: http://localhost:${PORT}`);

    console.log(`🌐 Network access: http://${NETWORK_IP}:${PORT}`);

    console.log(`⚠️  Running in DEVELOPMENT mode. For production, set NODE_ENV=production and provide SSL certificates.`);

    console.log(`📊 Environment: ${process.env.NODE_ENV || 'development'}`);

    

    // Initialize enhanced logging system

    logStartup();

    serverLogger.info('Server started successfully', { 

      port: PORT, 

      host: HOST, 

      environment: process.env.NODE_ENV || 'development',

      aiSystemEnabled: process.env.AI_NETWORK_ENABLED === 'true'

    });

  });

}



// Initialize Socket.IO with our custom manager

const io = initializeSocketIO(server);

// Observability sampler: 30s process/request samples, 7-day retention.
setTimeout(() => {
  require('./services/metricsSampler')
    .startMetricsSampler()
    .catch((error) => console.error('⚠️ [METRICS] sampler failed to start:', error.message));
}, 5000).unref();



// Make Socket.IO instance available throughout the app

app.set('io', io);



// ⚡ PERFORMANCE OPTIMIZATION: Consolidated Master Scheduler

// Replaces 8 separate schedulers with 2 optimized cron jobs

// Reduces scheduler overhead by 60%



// Make userSockets available globally for schedulers

global.userSockets = require('./socketManager').getUserSockets();



// Initialize FCM Notification Service

const fcmNotificationService = require('./services/fcmNotificationService');

fcmNotificationService.initialize();



// Start Master Scheduler (consolidates all background tasks)

const masterScheduler = require('./services/masterScheduler');

masterScheduler.start();

// Start Public Status Cache Cleaner (runs every 10 minutes)
const { initializePublicStatusCacheCleaner } = require('./cron/publicStatusCacheCleaner');
initializePublicStatusCacheCleaner();

// Start Scheduled Page Post Publisher (runs every minute)
const { initializeScheduledPagePostPublisher } = require('./cron/publishScheduledPagePosts');
initializeScheduledPagePostPublisher();

// Start Partner Account Cleanup (purges unverified accounts hourly)
const { initializePartnerAccountCleanup } = require('./cron/partnerAccountCleanup');
initializePartnerAccountCleanup();



// Keep these individual schedulers for special cases

// placesRefreshJob already declared at line 82

placesRefreshJob.start();

console.log('✅ Places refresh job started');



const autoStatusService = require('./services/autoStatusService');

autoStatusService.start();

console.log('✅ Auto-status service started (daily schedule)');



// ⚠️ PERFORMANCE OPTIMIZATION: Agent System Disabled

// Agent system was consuming 30-40% CPU with 3 setInterval loops + database polling

// All agent endpoints remain functional but return graceful responses

// To re-enable: uncomment this block

/*

(async () => {

  try {

    console.log('🤖 Initializing Agentic Framework...');

    await agentIntegrationService.initialize();

    app.set('agentService', agentIntegrationService);

    app.set('agentOrchestrator', agentIntegrationService.getOrchestrator());

    console.log('✅ Agentic Framework initialized successfully');

    

    // Initialize Phase 3 services

    console.log('🚀 Initializing Phase 3 Advanced Services...');

    

    // Initialize Self-Healing Service

    const selfHealingService = new SelfHealingService();

    await selfHealingService.initialize();

    app.set('selfHealingService', selfHealingService);

    console.log('🔧 Self-Healing Service initialized');

    

    // Initialize Dynamic Scaling Service

    const dynamicScalingService = new DynamicScalingService();

    await dynamicScalingService.initialize(agentIntegrationService.getOrchestrator());

    app.set('dynamicScalingService', dynamicScalingService);

    console.log('⚡ Dynamic Scaling Service initialized');

    

    // Initialize Agent Intelligence Service

    const intelligenceService = new AgentIntelligenceService();

    await intelligenceService.initialize(agentIntegrationService.getOrchestrator());

    app.set('intelligenceService', intelligenceService);

    console.log('🧠 Agent Intelligence Service initialized');

    

    console.log('🎉 Phase 3 Advanced Services initialized successfully!');

    

    // Log agent system status

    const systemStatus = agentIntegrationService.getSystemStatus();

    console.log('📊 Agent System Status:', {

      agents: systemStatus.agents?.length || 0,

      orchestrator: systemStatus.orchestrator?.isRunning || false

    });

    

  } catch (error) {

    console.error('❌ Failed to initialize Agentic Framework:', error.message);

    console.log('⚠️  Server will continue without agent system');

  }

})();

*/

console.log('⚡ Agent System: DISABLED for performance optimization');



// Graceful shutdown

// One failed background task must not take everybody offline.
process.on('unhandledRejection', (reason) => {
  console.error('❌ [SERVER] Unhandled rejection:', reason);
});

process.on('SIGTERM', () => {

  console.log('SIGTERM received, shutting down gracefully');

  // Stop the schedulers

  if (masterScheduler) {

    masterScheduler.stop();

    console.log('✅ Master scheduler stopped');

  }

  if (placesRefreshJob) {

    placesRefreshJob.stop();

    console.log('✅ Places refresh job stopped');

  }

  if (autoStatusService) {

    autoStatusService.stop();

    console.log('✅ Auto-status service stopped');

  }

  // Shutdown agent system

  if (agentIntegrationService) {

    agentIntegrationService.shutdown().then(() => {

      console.log('✅ Agent system shutdown complete');

    }).catch(error => {

      console.error('❌ Agent system shutdown error:', error);

    });

  }

  

  // Shutdown Phase 3 services

  const selfHealingService = app.get('selfHealingService');

  const dynamicScalingService = app.get('dynamicScalingService');

  const intelligenceService = app.get('intelligenceService');

  

  if (selfHealingService) {

    selfHealingService.shutdown();

  }

  if (dynamicScalingService) {

    dynamicScalingService.shutdown();

  }

  if (intelligenceService) {

    intelligenceService.shutdown();

  }

  

  // Close Socket.IO connections

  if (io) {

    io.close(() => {

      console.log('Socket.IO connections closed');

    });

  }

  // Close server

  server.close(() => {

    console.log('Process terminated');

  });

});



process.on('SIGINT', () => {

  console.log('SIGINT received, shutting down gracefully');

  // Stop the schedulers

  if (masterScheduler) {

    masterScheduler.stop();

    console.log('✅ Master scheduler stopped');

  }

  if (placesRefreshJob) {

    placesRefreshJob.stop();

    console.log('✅ Places refresh job stopped');

  }

  if (autoStatusService) {

    autoStatusService.stop();

    console.log('✅ Auto-status service stopped');

  }

  // Shutdown agent system

  if (agentIntegrationService) {

    agentIntegrationService.shutdown().then(() => {

      console.log('✅ Agent system shutdown complete');

    }).catch(error => {

      console.error('❌ Agent system shutdown error:', error);

    });

  }

  

  // Shutdown Phase 3 services

  const selfHealingService = app.get('selfHealingService');

  const dynamicScalingService = app.get('dynamicScalingService');

  const intelligenceService = app.get('intelligenceService');

  

  if (selfHealingService) {

    selfHealingService.shutdown();

  }

  if (dynamicScalingService) {

    dynamicScalingService.shutdown();

  }

  if (intelligenceService) {

    intelligenceService.shutdown();

  }

  

  // Close Socket.IO connections

  if (io) {

    io.close(() => {

      console.log('Socket.IO connections closed');

    });

  }

  // Close server

  server.close(() => {

    console.log('Process terminated');

  });

});

