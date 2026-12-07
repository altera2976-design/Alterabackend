const Notification = require('../models/Notification');

/**
 * Create persistent Notification(s) and emit real-time Socket.IO 'notification:new'
 * avoiding duplicate recipient IDs.
 */
async function createAndEmitNotification({
  req,
  recipientId,
  recipientIds = [],
  senderId = null,
  senderName = 'System',
  title,
  message,
  type = 'SYSTEM',
  linkId = '',
}) {
  const uniqueIds = new Set();
  if (recipientId) uniqueIds.add(String(recipientId));
  if (Array.isArray(recipientIds)) {
    for (const id of recipientIds) {
      if (id) uniqueIds.add(String(id));
    }
  }
  if (senderId) {
    uniqueIds.delete(String(senderId));
  }

  const created = [];
  const io = req?.app?.get ? req.app.get('io') : null;

  for (const targetId of uniqueIds) {
    try {
      const doc = await Notification.create({
        recipientId: targetId,
        senderId: senderId || undefined,
        senderName: senderName || 'System',
        title,
        message,
        type,
        linkId: linkId ? String(linkId) : '',
      });
      created.push(doc);
      if (io) {
        io.emit('notification:new', {
          _id: doc._id,
          recipientId: targetId,
          title: doc.title,
          message: doc.message,
          type: doc.type,
          linkId: doc.linkId,
          createdAt: doc.createdAt,
        });
      }
    } catch (err) {
      console.warn('[notificationHelper] Failed creating notification:', err.message);
    }
  }
  return created;
}

module.exports = { createAndEmitNotification };
