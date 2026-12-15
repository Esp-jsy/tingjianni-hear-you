const MAX_MESSAGE_LENGTH = 500;
const MAX_LIST_LENGTH = 100;

export class ChatError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "ChatError";
    this.status = status;
  }
}

function cleanBody(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) throw new ChatError(400, "请先写下想说的一句话。");
  if (text.length > MAX_MESSAGE_LENGTH) {
    throw new ChatError(400, `单条消息不能超过 ${MAX_MESSAGE_LENGTH} 个字符。`);
  }
  return text;
}

function mapMessage(row, viewerId) {
  return {
    id: Number(row.id),
    inviteId: Number(row.invite_id),
    fromUserId: Number(row.from_user_id),
    fromName: row.from_name,
    body: row.body,
    createdAt: row.created_at,
    mine: Number(row.from_user_id) === Number(viewerId)
  };
}

export function createMessageStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS invite_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      invite_id INTEGER NOT NULL REFERENCES invites(id) ON DELETE CASCADE,
      from_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS invite_messages_invite
      ON invite_messages (invite_id, id);
  `);

  const selectInvite = db.prepare("SELECT * FROM invites WHERE id = ?");
  const selectRecent = db.prepare(`
    SELECT * FROM (
      SELECT m.*, u.display_name AS from_name
      FROM invite_messages m
      JOIN users u ON u.id = m.from_user_id
      WHERE m.invite_id = ?
      ORDER BY m.id DESC
      LIMIT ${MAX_LIST_LENGTH}
    )
    ORDER BY id ASC
  `);
  const selectMessage = db.prepare(`
    SELECT m.*, u.display_name AS from_name
    FROM invite_messages m
    JOIN users u ON u.id = m.from_user_id
    WHERE m.id = ?
  `);
  const insertMessage = db.prepare(`
    INSERT INTO invite_messages (invite_id, from_user_id, body, created_at)
    VALUES (?, ?, ?, ?)
  `);

  function inviteForChat(viewerId, inviteId) {
    const row = selectInvite.get(Number(inviteId));
    if (!row) throw new ChatError(404, "没有找到这条邀请。");
    const isParticipant =
      Number(row.from_user_id) === Number(viewerId) ||
      Number(row.to_user_id) === Number(viewerId);
    if (!isParticipant) throw new ChatError(404, "没有找到这条邀请。");
    if (row.status !== "accepted") {
      throw new ChatError(403, "双方都同意这次见面后才能私聊。");
    }
    return row;
  }

  return {
    list(viewerId, inviteId) {
      inviteForChat(viewerId, inviteId);
      return {
        messages: selectRecent
          .all(Number(inviteId))
          .map((row) => mapMessage(row, viewerId))
      };
    },

    send(viewerId, inviteId, body) {
      const invite = inviteForChat(viewerId, inviteId);
      const result = insertMessage.run(
        Number(inviteId),
        Number(viewerId),
        cleanBody(body),
        new Date().toISOString()
      );
      return {
        message: mapMessage(selectMessage.get(result.lastInsertRowid), viewerId),
        participants: [Number(invite.from_user_id), Number(invite.to_user_id)]
      };
    }
  };
}
