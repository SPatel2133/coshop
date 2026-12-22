import { navigationId } from "../client/realtime.js";
import { SavedEdits } from "../client/saved-edits.js";

const verbs = { add: "add", decrease: "lower", remove: "remove" };
// Open connections that may ignore an edit before it is given up on.
const maxTimeouts = 3;

export function createBag(...args) {
  return new BagModel(...args);
}

class BagModel {
  constructor(
    command,
    checkoutRequest,
    publish,
    error,
    { saved = new SavedEdits(), describe = () => "that item" } = {},
  ) {
    Object.assign(this, { command, checkoutRequest, publish, error });
    Object.assign(this, { saved, describe });
    // Edits the server has not answered, oldest first.
    this.queue = [];
    this.notices = [];
    this.own = new Set();
  }

  dispose() {
    clearTimeout(this.changeTimer);
    this.own.clear();
    this.changed = null;
  }
  pageShow = () => {
    this.departing = false;
    this.releaseOnReturn();
  };

  snapshot(room, me) {
    const identity = room.id + ":" + me;
    if (this.identity !== identity) {
      this.identity = identity;
      this.me = me;
      this.queue = [];
      this.notices = [];
      this.own.clear();
      this.checkoutPending = this.releasing = this.departing = false;
      this.cue = null;
      this.bag = null;
      this.feedback = "";
      this.checkoutFeedback = "";
      this.changed = null;
      clearTimeout(this.changeTimer);
      this.sync();
    }
    // Snapshots also follow membership and lease changes; checkout feedback is stale only after a reconnect.
    else {
      if (!this.queue.length) this.feedback = "";
      if (this.reconnecting && !this.checkoutPending) this.checkoutFeedback = "";
    }
    this.reconnecting = false;
    this.checkoutEnabled = room.checkoutEnabled;
    this.checkout = room.checkout;
    this.merge(room.bag, null, true);
    this.releaseOnReturn();
  }
  merge(bag, change, resync = false) {
    const accepted = change && this.queue.find((edit) => edit.id === change.requestId);
    if (accepted) accepted.counted = true;
    if (
      !this.bag ||
      bag.revision > this.bag.revision ||
      (bag.revision === this.bag.revision &&
        (bag.pricedAt ?? 0) > (this.bag.pricedAt ?? 0))
    ) {
      const previous = this.bag;
      this.bag = bag;
      if (change?.action === "add")
        this.cue = { id: change.requestId, variantId: change.variantId };
      if (previous && (resync || (change && !change.action)))
        this.highlight(previous, bag, resync);
      else if (
        change?.action &&
        !this.own.has(change.requestId) &&
        !this.queue.length
      )
        this.feedback = "";
    }
    this.render();
  }
  highlight(previous, bag, resync) {
    if (!this.queue.length) {
      this.feedback = "";
      if (resync) this.checkoutFeedback = "";
    }
    const before = new Map(previous.items.map((item) => [item.variantId, item]));
    const after = new Set(bag.items.map((item) => item.variantId));
    const ids = bag.items
      .filter((item) => {
        const old = before.get(item.variantId);
        return (
          !old ||
          old.quantity !== item.quantity ||
          old.cents !== item.cents ||
          old.currency !== item.currency ||
          old.available !== item.available
        );
      })
      .map((item) => item.variantId);
    const removed = previous.items.filter(
      (item) => !after.has(item.variantId),
    ).length;
    if (!ids.length && !removed) return;
    clearTimeout(this.changeTimer);
    this.changed = ids.length
      ? { id: navigationId(), variantIds: new Set(ids) }
      : null;
    if (!this.queue.length)
      this.feedback =
        "Bag refreshed · " +
        [
          ids.length && ids.length + (ids.length === 1 ? " line" : " lines") + " changed",
          removed && removed + " removed",
        ]
          .filter(Boolean)
          .join(", ") +
        ".";
    this.changeTimer = setTimeout(() => {
      this.changed = null;
      if (this.feedback.startsWith("Bag refreshed")) this.feedback = "";
      this.render();
    }, this.highlightMs ?? 4000);
  }
  // Stays until the shopper's next bag action. Several dropped edits share a line.
  tell(message) {
    this.notices.push(message);
    if (!this.isOpen) this.error(this.notice());
  }
  notice() {
    const [first, ...rest] = this.notices;
    if (!rest.length) return first;
    return `${first} ${rest.length} more saved ${rest.length === 1 ? "change wasn’t" : "changes weren’t"} applied.`;
  }
  // Take on edits saved before a reload or by a closed tab, and forget any that
  // another tab has settled. If storage can't be read, memory stays in charge.
  sync() {
    const stored = this.saved.load(this.identity);
    if (!stored) return;
    const ids = new Set(stored.edits.map(({ id }) => id));
    this.queue = this.queue.filter(
      (edit) => !edit.saved || edit.sending || ids.has(edit.id),
    );
    for (const edit of stored.edits)
      if (!this.queue.some(({ id }) => id === edit.id)) {
        this.own.add(edit.id);
        this.queue.push({
          ...edit,
          saved: true,
          resent: true,
          counted: true,
          timeouts: 0,
        });
      }
    this.queue.sort((a, b) => a.at - b.at);
    if (stored.stale)
      this.tell(
        stored.stale === 1
          ? "A saved bag change was over a day old, so it wasn’t sent."
          : `${stored.stale} saved bag changes were over a day old, so they weren’t sent.`,
      );
  }
  // Runs after each connection's first snapshot, and when the shopper switches to
  // this tab, which may be the only one left to send a closed tab's edits.
  flush() {
    if (!this.online) return;
    this.sync();
    this.replayed = 0;
    for (const edit of [...this.queue]) if (!edit.sending) this.send(edit);
    this.render();
  }
  async send(edit) {
    const { identity } = this;
    const { id, action, variantId, expected } = edit;
    edit.sending = true;
    let ack;
    let failure;
    try {
      ack = await this.command(
        "bag_change",
        {
          action,
          variantId,
          ...(action === "remove" ? { expectedQuantity: expected } : {}),
        },
        id,
      );
    } catch (error) {
      failure = error;
    }
    edit.sending = false;
    // Without an answer the server may or may not have it. Keep it: the next
    // connection sends the same ID, which the server applies at most once.
    const unanswered = failure && failure.ok !== false;
    if (unanswered) {
      edit.resent = true;
      if (failure.code === "COMMAND_TIMEOUT") edit.timeouts++;
      if (edit.timeouts < maxTimeouts) return;
    }
    this.saved.remove(identity, id);
    if (identity !== this.identity || !this.queue.includes(edit)) return;
    this.queue = this.queue.filter((other) => other !== edit);
    const label = edit.label ?? this.describe(variantId);
    if (failure && edit.resent)
      this.tell(
        `Couldn’t ${verbs[action]} ${label}. ` +
          (unanswered
            ? "The room never confirmed it, so check your bag."
            : failure.message),
      );
    else {
      this.feedback = failure
        ? failure.message
        : edit.resent && ++this.replayed > 1
          ? `Sent ${this.replayed} saved bag changes.`
          : action === "add"
            ? `Added ${label}.`
            : action === "remove"
              ? `Removed ${label}.`
              : "Quantity updated.";
      if (ack) this.merge(ack.bag);
      if (!this.isOpen) this.error(this.notice() ?? this.feedback);
    }
    this.render();
  }
  async startCheckout() {
    if (
      !this.checkoutEnabled ||
      !this.online ||
      this.checkout ||
      this.checkoutPending ||
      this.queue.length ||
      !this.bag?.items.length ||
      this.bag.unavailable
    )
      return;
    this.checkoutPending = true;
    this.checkoutFeedback = "Checking prices and availability with Shopify…";
    this.render();
    const id = navigationId();
    const identity = this.identity;
    const request = {
      id,
      revision: this.bag.revision,
      pricedAt: this.bag.pricedAt,
    };
    // Saved first so a lock from a lost response is released on return.
    try {
      sessionStorage.setItem("coshop:checkout:" + identity, id);
    } catch {}
    try {
      let result;
      // Retrying the same id resumes a checkout whose response was lost.
      for (let attempt = 1; ; attempt++)
        try {
          result = await this.checkoutRequest("checkout", request);
          break;
        } catch (error) {
          if (
            attempt === 3 ||
            !["NETWORK", "CHECKOUT_PENDING"].includes(error.code)
          )
            throw error;
          await new Promise((resolve) =>
            setTimeout(resolve, (this.retryDelay ?? 750) * attempt),
          );
          if (identity !== this.identity) return;
        }
      if (identity !== this.identity) return;
      if (result.checkout?.id && result.checkout.id !== id)
        try {
          sessionStorage.setItem(
            "coshop:checkout:" + identity,
            result.checkout.id,
          );
        } catch {}
      this.departing = true;
      location.assign(result.checkoutUrl);
    } catch (error) {
      this.departing = false;
      if (identity === this.identity) this.checkoutFeedback = error.message;
    } finally {
      if (identity === this.identity) {
        this.checkoutPending = false;
        this.render();
      }
    }
  }
  async releaseCheckout() {
    if (!this.checkout || this.checkout.shopperId !== this.me || this.releasing)
      return;
    const id = this.checkout.id;
    const identity = this.identity;
    this.releasing = true;
    this.render();
    try {
      const { checkout } = await this.checkoutRequest("checkout-release", {
        id,
      });
      if (identity !== this.identity) return;
      if (this.checkout?.id === id) this.checkout = checkout;
      try {
        sessionStorage.removeItem("coshop:checkout:" + this.identity);
      } catch {}
      this.checkoutFeedback = "Bag unlocked. No purchase was confirmed.";
    } catch (error) {
      if (identity === this.identity) this.checkoutFeedback = error.message;
    } finally {
      if (identity === this.identity) {
        this.releasing = false;
        this.render();
      }
    }
  }
  releaseOnReturn() {
    if (
      !this.online ||
      !this.checkout ||
      this.checkoutPending ||
      this.departing ||
      this.checkout.shopperId !== this.me
    )
      return;
    let id;
    try {
      id = sessionStorage.getItem("coshop:checkout:" + this.identity);
    } catch {}
    if (id === this.checkout.id) this.releaseCheckout();
  }
  setConnected(online) {
    const dropped = this.online && !online;
    this.online = online;
    if (!online) this.reconnecting = true;
    if (!online)
      for (const edit of this.queue) edit.counted = true;
    if (dropped && this.queue.some((edit) => !edit.saved))
      this.error(
        "Keep this page open. This browser couldn’t save your last bag change.",
      );
    this.render();
  }
  projected() {
    const items = new Map(
      (this.bag?.items ?? []).map((item) => [item.variantId, item]),
    );
    // Guess only at edits made on this connection. After a reconnect or reload
    // the server's bag may already have counted them.
    for (const edit of this.queue) {
      if (edit.counted) continue;
      const { variantId } = edit;
      const item = items.get(variantId) ?? edit.item;
      const quantity =
        edit.action === "add"
          ? Math.min(99, item.quantity + 1)
          : edit.action === "decrease"
            ? Math.max(1, item.quantity - 1)
            : 0;
      if (quantity) items.set(variantId, { ...item, quantity });
      else items.delete(variantId);
    }
    return [...items.values()];
  }
  change(action, item) {
    const { variantId } = item;
    if (
      !this.online ||
      this.checkout ||
      this.checkoutPending ||
      this.queue.some((edit) => edit.variantId === variantId)
    )
      return;
    const actual = this.bag?.items.find((line) => line.variantId === variantId);
    if (action === "add" && (!item.available || (actual?.quantity ?? 0) >= 99))
      return;
    if (action !== "add" && (!actual || actual.pickedBy.id !== this.me)) return;
    if (action === "decrease" && actual.quantity < 2) return;
    this.notices = [];
    this.checkoutFeedback = "";
    if (this.queue.length >= this.saved.limit || this.saved.full(this.identity)) {
      this.tell("Too many bag changes are still waiting. Try again shortly.");
      return this.render();
    }
    const edit = {
      id: navigationId(),
      action,
      variantId,
      item,
      label: `${item.name} · ${item.variant}`,
      expected: action === "remove" ? actual.quantity : undefined,
      at: Math.max(Date.now(), (this.queue.at(-1)?.at ?? 0) + 1),
      timeouts: 0,
    };
    // Saved before it is sent, so a reload at any point after this resends it.
    edit.saved = this.saved.save(this.identity, edit);
    this.queue.push(edit);
    this.own.add(edit.id);
    if (this.own.size > 64) this.own.delete(this.own.values().next().value);
    this.feedback = "Saving your bag…";
    this.render();
    return this.send(edit);
  }

  render() {
    this.publish({
      confirmed: this.bag,
      items: this.projected(),
      pending: new Set(this.queue.map(({ variantId }) => variantId)),
      unsaved: this.queue.some((edit) => !edit.saved),
      checkout: this.checkout,
      checkoutEnabled: this.checkoutEnabled,
      checkoutPending: this.checkoutPending,
      releasing: this.releasing,
      feedback: this.checkoutFeedback || this.notice() || this.feedback || "",
      cue: this.cue,
      changed: this.changed,
    });
  }
}
