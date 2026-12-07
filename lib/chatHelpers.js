function canReadChatFile(message, userId, isRoomMember) {
  if (message.roomId) return Boolean(isRoomMember);
  const readerId = String(userId);
  return (
    String(message.fromUserId) === readerId ||
    String(message.toUserId) === readerId
  );
}

function filterRoomReaders(readBy, members, senderId) {
  const memberIds = new Set((members || []).map(String));
  const sender = String(senderId);
  return (readBy || []).filter(
    (entry) =>
      memberIds.has(String(entry.userId)) && String(entry.userId) !== sender,
  );
}

module.exports = { canReadChatFile, filterRoomReaders };
