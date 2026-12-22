// Bag edits the server has not answered yet, kept in the same browser storage as
// the membership token they need. Each edit has its own key, so two tabs saving
// at once never overwrite each other's list.
const prefix = "coshop:bag-edit:";
const maxAge = 86400000;
const actions = new Set(["add", "decrease", "remove"]);

function parse(text) {
  try {
    const { id, action, variantId, expected, at } = JSON.parse(text);
    return typeof id === "string" &&
      typeof variantId === "string" &&
      actions.has(action) &&
      Number.isFinite(at)
      ? { id, action, variantId, expected, at }
      : null;
  } catch {
    return null;
  }
}

export class SavedEdits {
  // Replaying a full list five times still fits the 240 messages a minute the
  // server allows one connection.
  limit = 40;
  constructor(storage = null, clock = Date.now) {
    Object.assign(this, { storage, clock });
  }
  keys(scope = "") {
    const found = [];
    for (let index = 0; index < this.storage.length; index++) {
      // Another tab may remove a key while this one is counting.
      const key = this.storage.key(index);
      if (key?.startsWith(prefix + scope)) found.push(key);
    }
    return found;
  }
  // Oldest first, with a count of this member's edits too old to send. Returns
  // null when storage can't be read, which is not the same as nothing saved.
  load(identity) {
    try {
      const edits = [];
      let stale = 0;
      for (const key of this.keys()) {
        const mine = key.startsWith(prefix + identity + ":");
        const edit = parse(this.storage.getItem(key));
        if (!edit || this.clock() - edit.at > maxAge) {
          this.storage.removeItem(key);
          if (edit && mine) stale++;
        } else if (mine) edits.push(edit);
      }
      return { edits: edits.sort((a, b) => a.at - b.at), stale };
    } catch {
      return null;
    }
  }
  save(identity, { id, action, variantId, expected, at }) {
    try {
      this.storage.setItem(
        prefix + identity + ":" + id,
        JSON.stringify({ id, action, variantId, expected, at }),
      );
      return true;
    } catch {
      return false;
    }
  }
  remove(identity, id) {
    try {
      this.storage.removeItem(prefix + identity + ":" + id);
    } catch {}
  }
  full(identity) {
    try {
      return this.keys(identity + ":").length >= this.limit;
    } catch {
      return false;
    }
  }
  // An expired room or lost seat can never accept these.
  clear(roomId) {
    try {
      const keys = this.keys(roomId + ":");
      for (const key of keys) this.storage.removeItem(key);
      return keys.length;
    } catch {
      return 0;
    }
  }
}
