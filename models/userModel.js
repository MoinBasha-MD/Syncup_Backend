const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');

/**
 * User Schema with optimized indexing for frequently queried fields
 */
const userSchema = mongoose.Schema(
  {
    userId: {
      type: String,
      unique: true,
      index: true,
      default: () => crypto.randomUUID()
    },
    name: {
      type: String,
      required: [true, 'Please add a name'],
    },
    phoneNumber: {
      type: String,
      required: false, // Made optional for encrypted users
      unique: true,
      sparse: true, // Allow null values for unique index
      match: [/^(\+?[1-9]\d{1,14}|\d{10})$/, 'Please enter a valid phone number'],
    },
    email: {
      type: String,
      required: false, // Made optional for encrypted users
      unique: true,
      sparse: true, // Allow null values for unique index
      match: [
        /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
        'Please add a valid email',
      ],
    },
    password: {
      type: String,
      required: false, // Made optional for encrypted users
      minlength: 6,
      select: false,
    },
    // Encrypted user data fields
    encryptedEmail: {
      encrypted: String,
      iv: String,
      authTag: String
    },
    encryptedPhone: {
      encrypted: String,
      iv: String,
      authTag: String
    },
    encryptedPassword: {
      encrypted: String,
      iv: String,
      authTag: String
    },
    // BACKWARD COMPATIBILITY - Keep old fields
    status: {
      type: String,
      default: 'available'
    },
    customStatus: {
      type: String,
      default: ''
    },
    statusUntil: {
      type: Date,
      default: null
    },
    statusChangedAt: {
      type: Date,
      default: null
    },
    // ✅ NEW: Track previous status for display when user has no current status
    previousStatus: {
      type: String,
      default: ''
    },
    previousStatusEndTime: {
      type: Date,
      default: null
    },
    
    // NEW: Hierarchical Status System
    mainStatus: {
      type: String,
      default: 'Available'
    },
    mainDuration: {
      type: Number,  // Minutes
      default: 0
    },
    mainDurationLabel: {
      type: String,
      default: ''
    },
    mainStartTime: {
      type: Date,
      default: null
    },
    mainEndTime: {
      type: Date,
      default: null
    },
    
    // Sub-Status (Activity)
    subStatus: {
      type: String,
      default: null
    },
    subDuration: {
      type: Number,  // Minutes
      default: 0
    },
    subDurationLabel: {
      type: String,
      default: ''
    },
    subStartTime: {
      type: Date,
      default: null
    },
    subEndTime: {
      type: Date,
      default: null
    },
    // How friends may reach them during the running status (see the app's statusDoor.ts). Null: not chosen.
    statusDoor: {
      type: String,
      enum: ['open', 'knock', 'closed', null],
      default: null
    },
    // Friends sharing this status with them ("studying together"), by userId
    statusTogether: { type: [String], default: [] },
    // Primary Time tracking
    primaryTimeProfileId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'PrimaryTimeProfile',
      default: null
    },
    // Location data for status updates
    statusLocation: {
      placeName: {
        type: String,
        default: ''
      },
      coordinates: {
        latitude: {
          type: Number,
          min: -90,
          max: 90
        },
        longitude: {
          type: Number,
          min: -180,
          max: 180
        }
      },
      address: {
        type: String,
        default: ''
      },
      shareWithContacts: {
        type: Boolean,
        default: false
      },
      timestamp: {
        type: Date,
        default: Date.now
      }
    },
    // Real-time location tracking for Map Tab
    currentLocation: {
      latitude: {
        type: Number,
        min: -90,
        max: 90
      },
      longitude: {
        type: Number,
        min: -180,
        max: 180
      },
      timestamp: {
        type: Number
      },
      lastUpdated: {
        type: Date,
        default: Date.now
      }
    },
    profileImage: {
      type: String,
      default: ''
    },
    // 🔐 Server-side profile image encryption metadata
    profileImageEncrypted: {
      type: Boolean,
      default: false
    },
    profileImageIv: {
      type: String // Base64 encoded IV
    },
    profileImageAuthTag: {
      type: String // Base64 encoded auth tag
    },
    // E2EE Device Public Keys (Phase 1)
    devicePublicKeys: [{
      deviceId: String,
      publicKey: String,        // Ed25519 public key (base64)
      x25519PublicKey: String,  // X25519 public key (base64)
      addedAt: { type: Date, default: Date.now },
      lastUsed: Date,
    }],
    // Email verification status
    emailVerified: {
      type: Boolean,
      default: false
    },
    // Online/Offline Status Tracking
    isOnline: {
      type: Boolean,
      default: false,
      index: true  // Index for efficient queries
    },
    lastSeen: {
      type: Date,
      default: null
    },
    socketId: {
      type: String,
      default: null
    },
    dateOfBirth: {
      type: Date,
      default: null
    },
    gender: {
      type: String,
      enum: ['male', 'female', 'other', 'prefer_not_to_say'],
      default: null
    },
    // ✅ NEW: User Role for context-aware status suggestions
    userRole: {
      type: String,
      enum: ['employee', 'student', 'blogger', 'freelancer', 'healthcare', 'business_owner', 'homemaker', 'creative', 'driver', 'chef', 'other'],
      default: null
    },
    roleCustomName: {
      type: String,
      default: null
    },
    contacts: [{
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User'
    }],
    // Cached contacts for faster loading
    cachedContacts: [{
      userId: {
        type: String,
        required: true
      },
      name: {
        type: String,
        required: true
      },
      phoneNumber: {
        type: String,
        required: true
      },
      profileImage: {
        type: String,
        default: ''
      },
      isRegistered: {
        type: Boolean,
        default: true
      },
      addedAt: {
        type: Date,
        default: Date.now
      }
    }],
    contactsLastSynced: {
      type: Date,
      default: null
    },
    // Global discovery fields
    isPublic: {
      type: Boolean,
      default: false
    },
    // "Messages from anyone": people who are not friends or contacts may write too (services/whoMayWrite.js)
    // Whose messages to many people this person no longer wants (Maya). They can still write to them personally.
    mayaStopped: {
      type: [String],
      default: undefined,
      select: false
    },
    openToMessages: {
      type: Boolean,
      default: false
    },
    // Preferred UI language; null means "never chosen" so the app can tell it
    // apart from an explicit English choice
    language: {
      type: String,
      enum: ['en', 'hi', 'ta', 'te', 'ml', 'kn', null],
      default: null
    },
    username: {
      type: String,
      unique: true,
      sparse: true, // Allow null but enforce uniqueness when set
      minlength: 3,
      maxlength: 20,
      match: [/^[a-zA-Z0-9_]+$/, 'Username can only contain letters, numbers, and underscores']
    },
    bio: {
      type: String,
      default: '',
      maxlength: 150 // Limit bio to 150 characters
    },
    // Follow system
    following: [{
      type: String // Array of userIds
    }],
    followersCount: {
      type: Number,
      default: 0
    },
    followingCount: {
      type: Number,
      default: 0
    },
    searchableName: {
      type: String,
      index: true // For faster name-based searches
    },
    // App connections (non-phone contacts)
    appConnections: [{
      userId: {
        type: String,
        required: true
      },
      name: {
        type: String,
        required: true
      },
      username: {
        type: String,
        default: ''
      },
      profileImage: {
        type: String,
        default: ''
      },
      connectionDate: {
        type: Date,
        default: Date.now
      },
      status: {
        type: String,
        enum: ['pending', 'accepted'],
        default: 'accepted'
      }
    }],
    // Saved/Bookmarked posts
    savedPosts: [{
      type: mongoose.Schema.Types.ObjectId,
      ref: 'FeedPost'
    }],
    // Followed hashtags
    followedHashtags: [{
      tag: {
        type: String,
        required: true
      },
      followedAt: {
        type: Date,
        default: Date.now
      }
    }],
    // SOS History
    sosHistory: [{
      timestamp: {
        type: Date,
        default: Date.now
      },
      location: {
        latitude: Number,
        longitude: Number,
        accuracy: Number
      },
      emergencyContacts: [{
        type: String // Array of userIds
      }],
      message: String,
      duration: Number, // in minutes
      stopped: {
        type: Boolean,
        default: false
      },
      stoppedAt: Date
    }],
    resetPasswordToken: String,
    resetPasswordExpire: Date,
    // Admin-managed account state (bans, suspensions, soft deletes)
    accountStatus: {
      state: {
        type: String,
        enum: ['active', 'suspended', 'banned', 'deleted'],
        default: 'active'
      },
      reason: String,
      until: Date,
      by: String,
      at: Date
    },
    // Bumped on force-logout; tokens issued earlier (lower tv) are rejected
    tokenVersion: {
      type: Number,
      default: 0
    },
    deletedAt: Date,
    // Device tokens for push notifications and background service
    deviceTokens: [{
      token: {
        type: String,
        required: true
      },
      platform: {
        type: String,
        enum: ['android', 'ios'],
        required: true
      },
      lastActive: {
        type: Date,
        default: Date.now
      },
      isActive: {
        type: Boolean,
        default: true
      },
      registeredAt: {
        type: Date,
        default: Date.now
      }
    }],
    // FCM tokens for Firebase Cloud Messaging
    fcmTokens: [{
      token: {
        type: String,
        required: true
      },
      platform: {
        type: String,
        enum: ['android', 'ios'],
        default: 'android'
      },
      addedAt: {
        type: Date,
        default: Date.now
      },
      lastUsed: {
        type: Date,
        default: Date.now
      }
    }],
    // Chat encryption settings
    encryptionSettings: {
      isEnabled: {
        type: Boolean,
        default: false
      },
      pinHash: {
        type: String,
        default: null,
        select: false // Don't include in regular queries for security
      },
      encryptionKey: {
        type: String,
        default: null,
        select: false // Don't include in regular queries for security
      },
      updatedAt: {
        type: Date,
        default: Date.now
      }
    },
  },
  {
    timestamps: true,
  }
);

userSchema.pre('save', function trackStatusChange() {
  const fields = ['status', 'customStatus', 'mainStatus', 'subStatus', 'statusUntil', 'mainEndTime', 'subEndTime', 'mainDuration', 'subDuration', 'statusLocation.placeName', 'statusDoor'];
  if (fields.some(field => this.isModified(field))) this.statusChangedAt = new Date();
});

// Normalize phone number before saving
userSchema.pre('save', async function hashPasswordBeforeSave(next) {
  // Normalize phone number - remove spaces, dashes, and handle country codes
  if (this.isModified('phoneNumber')) {
    let normalizedPhone = this.phoneNumber.replace(/[\s\-\(\)]/g, '');
    
    // If phone starts with +91, remove it for Indian numbers
    if (normalizedPhone.startsWith('+91')) {
      normalizedPhone = normalizedPhone.substring(3);
    } else if (normalizedPhone.startsWith('91') && normalizedPhone.length === 12) {
      normalizedPhone = normalizedPhone.substring(2);
    }
    
    this.phoneNumber = normalizedPhone;
  }
  
  // Set searchableName for case-insensitive name searches
  if (this.isModified('name')) {
    this.searchableName = this.name.toLowerCase().trim();
  }
  
  // Normalize username to lowercase for case-insensitive searches
  if (this.isModified('username') && this.username) {
    this.username = this.username.toLowerCase().trim();
  }
  
  // Encrypt password using bcrypt
  if (!this.isModified('password')) {
    return next();
  }

  const salt = await bcrypt.genSalt(10);
  this.password = await bcrypt.hash(this.password, salt);
  return next();
});

// Sign JWT and return
userSchema.methods.getSignedJwtToken = function () {
  return jwt.sign(
    { id: this._id, userId: this.userId, tv: this.tokenVersion || 0 },
    process.env.JWT_SECRET,
    { expiresIn: process.env.JWT_EXPIRE }
  );
};

// Match user entered password to hashed password in database
userSchema.methods.matchPassword = async function (enteredPassword) {
  return await bcrypt.compare(enteredPassword, this.password);
};

// Generate and hash password token for reset
userSchema.methods.getResetPasswordToken = function () {
  // Generate token
  const resetToken = crypto.randomBytes(20).toString('hex');

  // Hash token and set to resetPasswordToken field
  this.resetPasswordToken = crypto
    .createHash('sha256')
    .update(resetToken)
    .digest('hex');

  // Set expire
  this.resetPasswordExpire = Date.now() + 10 * 60 * 1000; // 10 minutes

  return resetToken;
};

// Indexes are already defined at field level with 'index: true'
// Additional compound indexes for performance optimization
userSchema.index({ status: 1 }); // For status-based queries
userSchema.index({ statusUntil: 1 }); // For status expiration queries
userSchema.index({ contacts: 1 }); // For contact-based queries
userSchema.index({ isPublic: 1 }); // For public profile queries
userSchema.index({ 'appConnections.userId': 1 }); // For app connection queries

// ⚡ PERFORMANCE OPTIMIZATION: Critical compound indexes for common query patterns
userSchema.index({ userId: 1, isOnline: 1 }); // WebSocket connection queries
userSchema.index({ phoneNumber: 1, isActive: 1 }); // Contact sync queries
userSchema.index({ isOnline: 1, lastSeen: -1 }); // Online status queries
userSchema.index({ mainStatus: 1, mainEndTime: 1 }); // Status expiration checks
userSchema.index({ subStatus: 1, subEndTime: 1 }); // Sub-status expiration checks
userSchema.index({ 'accountStatus.state': 1 }); // Admin filtering by account state
userSchema.index({ updatedAt: 1 }); // Delta sync for admin user directory

const User = mongoose.model('User', userSchema);

module.exports = User;
