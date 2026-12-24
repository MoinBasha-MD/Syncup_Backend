/**
 * LiveKit integration — token issuance for Open Network's Live broadcasts.
 *
 * The actual SFU (media routing) is a self-hosted LiveKit server; this
 * service only mints signed JWTs the RN client uses to connect to it, and
 * exposes a couple of admin-API helpers (kicking everyone out of a room when
 * a host ends the broadcast, so viewers get disconnected immediately rather
 * than waiting for LiveKit's own empty-room timeout).
 *
 * Required env vars — see docs/LIVEKIT_SETUP.md for how to stand the server
 * up (self-hosted, Docker):
 *   LIVEKIT_URL          wss://live.yourdomain.com  (what clients connect to)
 *   LIVEKIT_API_KEY
 *   LIVEKIT_API_SECRET
 */
const { AccessToken, RoomServiceClient } = require('livekit-server-sdk');
const { TrackSource } = require('@livekit/protocol');

// Read lazily: server.js requires this module before it calls dotenv.config(),
// so capturing process.env at load time would see the vars as undefined.
const env = () => ({
  url: process.env.LIVEKIT_URL,
  key: process.env.LIVEKIT_API_KEY,
  secret: process.env.LIVEKIT_API_SECRET,
});

const isConfigured = () => {
  const { url, key, secret } = env();
  return !!(url && key && secret);
};

/** HTTP(S) form of LIVEKIT_URL — the admin/room-service API needs http(s), not ws(s). */
const httpUrl = () => (env().url || '').replace(/^ws/, 'http');

let roomServiceClient = null;
const getRoomService = () => {
  if (!isConfigured()) return null;
  if (!roomServiceClient) {
    const { key, secret } = env();
    roomServiceClient = new RoomServiceClient(httpUrl(), key, secret);
  }
  return roomServiceClient;
};

/**
 * @param {object} opts
 * @param {string} opts.identity  Opaque participant id (userId) — never a real name/email.
 * @param {string} opts.name      Display name shown to other participants.
 * @param {string} opts.room      LiveKit room name (LiveSession.roomName).
 * @param {boolean} opts.canPublish  true for the host, false for viewers.
 */
const createToken = async ({ identity, name, room, canPublish, ttl = '4h', publishSources }) => {
  if (!isConfigured()) {
    const err = new Error('Live broadcasts are not configured on this server');
    err.code = 'LIVE_NOT_CONFIGURED';
    throw err;
  }
  const { key, secret } = env();
  const at = new AccessToken(key, secret, {
    identity,
    name,
    ttl,
  });
  at.addGrant({
    room,
    roomJoin: true,
    canPublish: !!canPublish,
    canPublishData: true,
    // Viewers can always subscribe; a host publishing camera/mic doesn't need
    // to subscribe to itself but there's no harm allowing it (e.g. so a host
    // can see chat/data from viewers).
    canSubscribe: true,
    // livekit-server-sdk >=2.19 wants the proto enum values here, not the
    // string names — passing 'camera' throws "Cannot convert TrackSource".
    canPublishSources: canPublish
      ? (publishSources || [TrackSource.CAMERA, TrackSource.MICROPHONE, TrackSource.SCREEN_SHARE])
      : undefined,
  });
  return at.toJwt();
};

/** Create a room (used for 1:1 E2EE calls — broadcasts let the server auto-create). */
const createRoom = async ({ name, emptyTimeout = 60, maxParticipants = 2 }) => {
  const svc = getRoomService();
  if (!svc) {
    const err = new Error('LiveKit is not configured on this server');
    err.code = 'LIVEKIT_NOT_CONFIGURED';
    throw err;
  }
  return svc.createRoom({ name, emptyTimeout, maxParticipants });
};

/** Force-disconnects every participant — used when a host ends a broadcast. */
const deleteRoom = async (room) => {
  const svc = getRoomService();
  if (!svc) return; // not configured — nothing to clean up server-side
  try {
    await svc.deleteRoom(room);
  } catch (e) {
    // Room may already be gone (LiveKit auto-closes empty rooms) — not fatal.
    console.warn('⚠️ [LiveKit] deleteRoom failed:', e.message);
  }
};

/** Who is connected to a room now; [] when the room is gone. Throws when LiveKit can't answer. */
const listParticipantIds = async (room) => {
  try {
    return (await getRoomService().listParticipants(room)).map((p) => p.identity);
  } catch (e) {
    if (e?.code === 'not_found') return [];
    throw e;
  }
};

/** Removes one participant from a room (host removing someone from a group call). */
const removeParticipant = async (room, identity) => {
  const svc = getRoomService();
  if (!svc) return;
  try {
    await svc.removeParticipant(room, identity);
  } catch (e) {
    console.warn('⚠️ [LiveKit] removeParticipant failed:', e.message);
  }
};

module.exports = { isConfigured, createToken, createRoom, deleteRoom, removeParticipant, listParticipantIds };
