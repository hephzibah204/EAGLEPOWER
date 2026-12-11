// WhatsApp usage meter for Eagle Power Schools.
//
// Every outbound WhatsApp message the bot sends for the school is counted
// at ₦10 per message. Usage runs in cycles of 500 messages: when a cycle
// is used up, the school leadership is alerted that an upgrade is due and
// to contact the developer for payment. While a cycle stays unpaid,
// a follow-up alert goes out every further 250 messages. Payment is
// recorded through the key-protected /message-usage/reset endpoint,
// which closes the cycle and opens the next one.
//
// State persists in the bot data dir (whatsapp-usage.json) so the count
// survives restarts and redeploys. Alert sends are counted like every
// other outbound message (Abiodun, 2026-12-11: any bot response coming
// from the server must be counted - no exceptions).

import fs from "fs";
import path from "path";

export const PRICE_PER_MESSAGE = 10;
export const CYCLE_LIMIT = 500;
const FOLLOW_UP_EVERY = 250;

const STATE_FILE = path.join(process.env.DATA_DIR || "/data", "whatsapp-usage.json");

let state = null;
let alertSender = null;

function freshCycle(cycleNo, carried) {
  return {
    cycle: cycleNo,
    cycleStartedAt: new Date().toISOString(),
    count: 0,
    totalAllTime: carried.totalAllTime || 0,
    payments: carried.payments || [],
    alertsSent: [],
    lastMessageAt: null,
  };
}

function load() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
      if (parsed && typeof parsed.count === "number" && typeof parsed.cycle === "number") {
        return parsed;
      }
    }
  } catch (err) {
    console.warn("[Usage Meter] Could not read state file:", err.message);
  }
  return freshCycle(1, {});
}

function save() {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  } catch (err) {
    console.warn("[Usage Meter] Could not persist state:", err.message);
  }
}

// Idempotent: reconnects call this again with a fresh raw sender; the
// loaded count is never reset by re-init.
export function initUsageMeter(sendAlert) {
  if (!state) {
    state = load();
    save();
    console.log(`[Usage Meter] Cycle ${state.cycle}: ${state.count}/${CYCLE_LIMIT} messages used (₦${PRICE_PER_MESSAGE} each).`);
  }
  if (typeof sendAlert === "function") alertSender = sendAlert;
}

function naira(n) {
  return "₦" + Number(n).toLocaleString("en-NG");
}

function alertText(count) {
  const amount = count * PRICE_PER_MESSAGE;
  return (
    "*Eagle Power Schools: WhatsApp Service Notice*\n\n" +
    `Your school has sent *${count} WhatsApp messages* through the school portal in the current cycle, at ${naira(PRICE_PER_MESSAGE)} per message (${naira(amount)} in total).\n\n` +
    "Your current message block is used up. Please upgrade your WhatsApp messaging plan to keep enjoying uninterrupted service. Kindly contact the developer for payment and activation of your next block.\n\n" +
    "Thank you."
  );
}

function maybeAlert() {
  const c = state.count;
  const due =
    c === CYCLE_LIMIT ||
    (c > CYCLE_LIMIT && (c - CYCLE_LIMIT) % FOLLOW_UP_EVERY === 0);
  if (!due) return;
  state.alertsSent.push({ at: new Date().toISOString(), count: c, amount: c * PRICE_PER_MESSAGE });
  save();
  if (alertSender) {
    alertSender(alertText(c)).catch((err) =>
      console.warn("[Usage Meter] Alert dispatch failed:", err.message)
    );
  }
}

// Call after every successful outbound send (the socket wrapper in
// index.js does this). Failed sends are not counted.
export function recordOutboundMessage() {
  if (!state) return;
  state.count += 1;
  state.totalAllTime += 1;
  state.lastMessageAt = new Date().toISOString();
  save();
  maybeAlert();
}

export function getUsage() {
  if (!state) state = load();
  return {
    cycle: state.cycle,
    cycleStartedAt: state.cycleStartedAt,
    messagesUsed: state.count,
    cycleLimit: CYCLE_LIMIT,
    messagesRemaining: Math.max(0, CYCLE_LIMIT - state.count),
    pricePerMessage: PRICE_PER_MESSAGE,
    amountNaira: state.count * PRICE_PER_MESSAGE,
    totalAllTime: state.totalAllTime,
    lastMessageAt: state.lastMessageAt,
    alertsSent: state.alertsSent,
    payments: state.payments,
    upgradeDue: state.count >= CYCLE_LIMIT,
  };
}

export function usageReportLine() {
  const u = getUsage();
  if (u.upgradeDue) {
    return `\n\n*WhatsApp Usage:* ${u.messagesUsed} messages sent this cycle (${naira(u.amountNaira)} at ${naira(PRICE_PER_MESSAGE)} per message). Upgrade due: please contact the developer for payment.`;
  }
  return `\n\n*WhatsApp Usage:* ${u.messagesUsed} of ${u.cycleLimit} messages used this cycle (${naira(u.amountNaira)} at ${naira(PRICE_PER_MESSAGE)} per message).`;
}

// Records a payment and opens the next cycle. Called only from the
// key-protected endpoint after the developer confirms payment.
export function resetUsageCycle(note) {
  if (!state) state = load();
  const closed = {
    cycle: state.cycle,
    messagesUsed: state.count,
    amountNaira: state.count * PRICE_PER_MESSAGE,
    paidAt: new Date().toISOString(),
    note: note || "Payment confirmed by developer",
  };
  state = freshCycle(state.cycle + 1, {
    totalAllTime: state.totalAllTime,
    payments: [...(state.payments || []), closed],
  });
  save();
  console.log(`[Usage Meter] Cycle ${closed.cycle} closed at ${closed.messagesUsed} messages (${naira(closed.amountNaira)}). Cycle ${state.cycle} opened.`);
  return getUsage();
}
