/**
 * Ends broadcasts whose host is gone (Open Network Live).
 *
 * The host's app calls /end itself. An app that was killed or a phone that died
 * can't, and that session stayed "live" in everyone's Live tab until the host
 * went live again. LiveKit knows who is really connected, so it is the source
 * of truth here, for the viewer count too.
 *
 * Runs from MasterScheduler's 1-minute job.
 */
const LiveSession = require('../models/LiveSession');
const liveKitService = require('./liveKitService');

/** Long enough for a host to connect, or to come back from a dropped connection. */
const HOST_MISSING_GRACE_MS = 45 * 1000;

async function endDeadLiveSessions(now = new Date()) {
  if (!liveKitService.isConfigured()) return 0;
  const sessions = await LiveSession.find({ status: 'live' })
    .select('hostUserId roomName hostMissingSince')
    .lean();

  const results = await Promise.allSettled(sessions.map(async (session) => {
    // Throws when LiveKit can't answer; the session is then left alone.
    const connected = await liveKitService.listParticipantIds(session.roomName);
    const filter = { _id: session._id, status: 'live' };

    if (connected.includes(session.hostUserId)) {
      const viewerIds = connected.filter((id) => id !== session.hostUserId);
      await LiveSession.updateOne(filter, {
        $set: { hostMissingSince: null, viewerIds, viewerCount: viewerIds.length },
        $max: { peakViewerCount: viewerIds.length },
      });
      return false;
    }
    if (!session.hostMissingSince) {
      await LiveSession.updateOne(filter, { $set: { hostMissingSince: now } });
      return false;
    }
    if (now - session.hostMissingSince < HOST_MISSING_GRACE_MS) return false;

    const ended = await LiveSession.updateOne(filter, { $set: { status: 'ended', endedAt: now } });
    // Viewers still waiting in the room get "Live ended" instead of a blank screen.
    if (ended.modifiedCount) await liveKitService.deleteRoom(session.roomName);
    return ended.modifiedCount > 0;
  }));

  results
    .filter((r) => r.status === 'rejected')
    .forEach((r) => console.warn('⚠️ [LIVE CLEANUP] could not check a room:', r.reason?.message));
  const endedCount = results.filter((r) => r.value === true).length;
  if (endedCount) console.log(`📺 [LIVE CLEANUP] ended ${endedCount} broadcast(s) without a host`);
  return endedCount;
}

module.exports = { endDeadLiveSessions };
