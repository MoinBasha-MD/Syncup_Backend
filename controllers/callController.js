const asyncHandler = require('express-async-handler');
const Call = require('../models/callModel');
const GroupCall = require('../models/GroupCall');
const User = require('../models/userModel');
const liveKitService = require('../services/liveKitService');
const { findAuthorizedCall } = require('../services/socketAuthorization');
const { TrackSource } = require('@livekit/protocol');

// Deleting a call only takes it off your own list.
const myCalls = (userId) => ({ $or: [{ callerId: userId }, { receiverId: userId }], hiddenFor: { $ne: userId } });
const myGroupCalls = (userId) => ({ 'participants.userId': userId, hiddenFor: { $ne: userId } });

// @desc    Get call history for current user with detailed statistics
// @route   GET /api/calls/history
// @access  Private
const getCallHistory = asyncHandler(async (req, res) => {
  const { userId } = req.user;
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 100);
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);

  // Group calls share the timeline, so a page is cut from both kinds together.
  // shortcut: reads everything up to the page asked for, use a date cursor once histories run to thousands of calls.
  const newest = (Model, filter) => Model.find(filter).sort({ createdAt: -1 }).limit(page * limit).lean();
  const [calls, groupCalls, callCount, groupCount] = await Promise.all([
    newest(Call, myCalls(userId)), newest(GroupCall, myGroupCalls(userId)),
    Call.countDocuments(myCalls(userId)), GroupCall.countDocuments(myGroupCalls(userId)),
  ]);
  const shown = [...calls, ...groupCalls.map(call => ({ ...call, group: true }))]
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt))
    .slice((page - 1) * limit, page * limit);

  const otherIn = (call) => (call.callerId === userId ? call.receiverId : call.callerId);
  const people = await User.find({ userId: { $in: shown.filter(call => !call.group).map(otherIn) } }).select('userId name profileImage').lean();
  const personOf = new Map(people.map(person => [person.userId, person]));

  const entry = ({ hiddenFor, ...call }) => {
    const isOutgoing = call.callerId === userId;
    const person = personOf.get(otherIn(call));
    return {
      ...call,
      isOutgoing,
      otherUser: {
        userId: otherIn(call),
        name: person ? person.name || 'Unknown' : isOutgoing ? call.receiverName : call.callerName,
        profileImage: (person ? person.profileImage : isOutgoing ? call.receiverAvatar : call.callerAvatar) || null,
      },
    };
  };
  const groupEntry = (gc) => ({
    callId: gc.callId,
    callType: gc.callType,
    group: true,
    groupId: gc.groupId,
    isOutgoing: gc.hostId === userId,
    status: gc.status,
    createdAt: gc.createdAt,
    duration: gc.endedAt && gc.createdAt
      ? Math.max(0, Math.round((new Date(gc.endedAt) - new Date(gc.createdAt)) / 1000))
      : 0,
    participants: (gc.participants || []).map(p => ({ userId: p.userId, name: p.name, avatar: p.avatar, status: p.status })),
    otherUser: {
      userId: gc.hostId,
      name: gc.participants?.find(p => p.userId === gc.hostId)?.name || 'Group call',
    },
  });

  const total = callCount + groupCount;
  res.json({
    success: true,
    calls: shown.map(call => (call.group ? groupEntry(call) : entry(call))),
    pagination: { total, page, pages: Math.ceil(total / limit), limit },
  });
});

// @desc    Get missed calls for current user
// @route   GET /api/calls/missed
// @access  Private
const getMissedCalls = asyncHandler(async (req, res) => {
  const userId = req.user.userId;

  const missedCalls = await Call.find({
    receiverId: userId,
    hiddenFor: { $ne: userId },
    status: 'missed'
  })
  .sort({ createdAt: -1 });

  const unseenCount = await Call.countDocuments({
    receiverId: userId,
    status: 'missed',
    missedCallSeen: false
  });

  res.json({
    success: true,
    missedCalls,
    unseenCount
  });
});

// @desc    Mark missed calls as seen
// @route   POST /api/calls/missed/mark-seen
// @access  Private
const markMissedCallsAsSeen = asyncHandler(async (req, res) => {
  const userId = req.user.userId;

  const result = await Call.markMissedCallsAsSeen(userId);

  res.json({
    success: true,
    message: 'Missed calls marked as seen',
    modifiedCount: result.modifiedCount
  });
});

// @desc    Mark specific call as seen
// @route   POST /api/calls/:callId/mark-seen
// @access  Private
const markCallAsSeen = asyncHandler(async (req, res) => {
  const { callId } = req.params;
  const userId = req.user.userId;

  const call = await Call.findOne({
    callId,
    receiverId: userId
  });

  if (!call) {
    res.status(404);
    throw new Error('Call not found');
  }

  call.missedCallSeen = true;
  await call.save();

  res.json({
    success: true,
    message: 'Call marked as seen',
    call
  });
});

// @desc    Delete call from history
// @route   DELETE /api/calls/:callId
// @access  Private
const deleteCall = asyncHandler(async (req, res) => {
  const { callId } = req.params;
  const { userId } = req.user;

  const hide = (Model, filter) => Model.findOneAndUpdate({ callId, ...filter }, { $addToSet: { hiddenFor: userId } }, { new: true });
  const call = await hide(Call, myCalls(userId)) || await hide(GroupCall, myGroupCalls(userId));
  if (!call) {
    res.status(404);
    throw new Error('Call not found');
  }
  // Kept for the others in it, gone for good once nobody lists it any more.
  const people = call.participants ? call.participants.map(p => p.userId) : [call.callerId, call.receiverId];
  if (people.every(id => call.hiddenFor.includes(id))) await call.deleteOne();

  res.json({ success: true, message: 'Call deleted from history' });
});

// @desc    Get call statistics
// @route   GET /api/calls/stats
// @access  Private
const getCallStats = asyncHandler(async (req, res) => {
  const userId = req.user.userId;

  const totalCalls = await Call.countDocuments({
    $or: [
      { callerId: userId },
      { receiverId: userId }
    ]
  });

  const missedCalls = await Call.countDocuments({
    receiverId: userId,
    status: 'missed'
  });

  const receivedCalls = await Call.countDocuments({
    receiverId: userId,
    status: { $in: ['connected', 'ended'] }
  });

  const madeCalls = await Call.countDocuments({
    callerId: userId,
    status: { $in: ['connected', 'ended'] }
  });

  // Calculate total call duration
  const durationResult = await Call.aggregate([
    {
      $match: {
        $or: [
          { callerId: userId },
          { receiverId: userId }
        ],
        status: 'ended',
        duration: { $gt: 0 }
      }
    },
    {
      $group: {
        _id: null,
        totalDuration: { $sum: '$duration' },
        avgDuration: { $avg: '$duration' }
      }
    }
  ]);

  const stats = {
    totalCalls,
    missedCalls,
    receivedCalls,
    madeCalls,
    totalDuration: durationResult[0]?.totalDuration || 0,
    avgDuration: Math.round(durationResult[0]?.avgDuration || 0),
    totalDurationMinutes: Math.ceil((durationResult[0]?.totalDuration || 0) / 60)
  };

  res.json({
    success: true,
    stats
  });
});

// @desc    Get single call details
// @route   GET /api/calls/:callId
// @access  Private
const getCallDetails = asyncHandler(async (req, res) => {
  const { callId } = req.params;
  const userId = req.user.userId;

  const call = await Call.findOne({
    callId,
    $or: [
      { callerId: userId },
      { receiverId: userId }
    ]
  });

  if (!call) {
    res.status(404);
    throw new Error('Call not found');
  }

  res.json({
    success: true,
    call
  });
});

// @desc    Save call to history
// @route   POST /api/calls/history
// @access  Private
const saveCallToHistory = asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const {
    callId,
    contactId,
    callType,
    direction,
    status,
    startTime,
    endTime,
    duration,
    callQuality
  } = req.body;

  // Validate required fields
  if (!callId || !contactId || !callType || !direction || !status) {
    res.status(400);
    throw new Error('Missing required fields');
  }

  // Determine caller and receiver based on direction
  const callerId = direction === 'outgoing' ? userId : contactId;
  const receiverId = direction === 'incoming' ? userId : contactId;

  // A caller may only append history for a real contact.
  const contact = await User.findOne({ userId: contactId }).select('_id').lean();
  if (!contact) {
    res.status(404);
    throw new Error('Contact not found');
  }

  // Check if call already exists
  const existingCall = await Call.findOne({ callId });
  if (existingCall) {
    // Only a participant may update a call record.
    if (String(existingCall.callerId) !== String(userId) &&
        String(existingCall.receiverId) !== String(userId)) {
      res.status(403);
      throw new Error('Not authorized to update this call');
    }
    // Update existing call
    existingCall.status = status;
    existingCall.endTime = endTime || existingCall.endTime;
    existingCall.duration = duration || existingCall.duration;
    existingCall.callQuality = callQuality || existingCall.callQuality;
    await existingCall.save();

    return res.json({
      success: true,
      message: 'Call history updated',
      call: existingCall
    });
  }

  // Create new call record
  const call = await Call.create({
    callId,
    callerId,
    receiverId,
    callType,
    status,
    startTime: startTime || new Date(),
    endTime: endTime || null,
    duration: duration || 0,
    callQuality: callQuality || 'unknown',
    missedCallSeen: status !== 'missed'
  });

  res.status(201).json({
    success: true,
    message: 'Call saved to history',
    call
  });
});

// @desc    Mint a LiveKit room token for an E2EE call
// @route   POST /api/calls/:callId/livekit-token
// @access  Private
const getCallLiveKitToken = asyncHandler(async (req, res) => {
  const userId = req.user.userId;
  const callId = typeof req.params.callId === 'string' ? req.params.callId : '';
  if (!callId || callId.length > 200) {
    res.status(400);
    throw new Error('Invalid callId');
  }

  const call = await findAuthorizedCall(Call, userId, callId, {
    statuses: ['ringing', 'connected'],
  });
  if (!call) {
    res.status(404);
    throw new Error('Call not found or no longer active');
  }
  if (call.transport !== 'livekit' || !call.roomName) {
    res.status(400);
    throw new Error('Call is not a LiveKit call');
  }
  if (!liveKitService.isConfigured()) {
    res.status(503);
    throw new Error('LIVEKIT_NOT_CONFIGURED');
  }

  const me = await User.findOne({ userId }).select('name').lean();
  const token = await liveKitService.createToken({
    identity: userId,
    name: me?.name || 'Caller',
    room: call.roomName,
    canPublish: true,
    ttl: '2h',
    // Calls may only publish camera/mic — never screenshare.
    publishSources: [TrackSource.CAMERA, TrackSource.MICROPHONE],
  });

  res.status(200).json({
    success: true,
    data: {
      url: process.env.LIVEKIT_URL,
      token,
      room: call.roomName,
    },
  });
});

module.exports = {
  getCallHistory,
  getMissedCalls,
  markMissedCallsAsSeen,
  markCallAsSeen,
  deleteCall,
  getCallStats,
  getCallDetails,
  saveCallToHistory,
  getCallLiveKitToken
};
