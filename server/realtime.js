import { RoomError } from "./config.js";
// Only RoomError details are public; anything else is an internal failure.
export const errorMessage = (error) =>
  error instanceof RoomError
    ? {
        type: "error",
        code: error.code,
        message: error.message,
        retryAfter: error.retryAfter,
      }
    : {
        type: "error",
        code: "SERVER_ERROR",
        message: "Something went wrong. Your room is safe; please retry.",
      };
export function parseMessage(raw) {
  if (typeof raw !== "string" || raw.length > 2048)
    throw new RoomError("INVALID_MESSAGE", "Invalid connection message.");
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error();
    return value;
  } catch {
    throw new RoomError("INVALID_MESSAGE", "Invalid connection message.");
  }
}
export const stateMessage = (rooms, id, me) => ({
  type: "state",
  room: rooms.snapshot(id),
  ...(me ? { me } : {}),
});
// Room snapshots are reserved for membership changes and reconnects. Navigation
// and idle changes broadcast a small participant delta, never a whole catalog.
export function presenceChanges(room, cache, nextChange = 0) {
  const previous = cache.get(room.id);
  const membership = JSON.stringify([
    room.participants.map((p) => [p.id, p.connected]),
    room.checkout,
    room.recap?.id,
  ]);
  const signatures = new Map();
  const messages = [];
  for (const participant of room.participants) {
    const signature = JSON.stringify([
      participant.name,
      participant.avatar,
      participant.connected,
      participant.away,
      participant.view?.eventId,
    ]);
    signatures.set(participant.id, signature);
    if (previous?.signatures.get(participant.id) !== signature)
      messages.push({
        type: "presence",
        participant,
        version: room.version,
        expiresAt: room.expiresAt,
        serverTime: room.serverTime,
      });
  }
  const away = new Set(
    room.participants.filter((p) => p.away).map((p) => p.id),
  );
  cache.set(room.id, { membership, signatures, away, nextChange });
  return {
    membershipChanged: Boolean(previous && membership !== previous.membership),
    messages,
  };
}
// Looking for presence news means rebuilding the whole room, so skip it when
// there can't be any. A bag edit, share, message or other activity only brings
// its own sender back from away. The rest is time passing, and until
// nextChange nothing is due. Every other change broadcasts for itself.
export function mayHavePresenceNews(cache, roomId, sender, now) {
  const last = cache.get(roomId);
  return !last || last.away.has(sender) || now >= last.nextChange;
}
