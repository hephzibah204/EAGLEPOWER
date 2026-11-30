// Staff attendance reminders for Eagle Power Schools (added 2026-11-30).
//
// Twice every school day (Monday to Friday), at 09:00 and 13:00 Africa/Lagos,
// every teacher who has NOT marked their staff attendance on the portal for
// that day receives a WhatsApp reminder from the school bot.
//
// The recipient list is NEVER cached and NEVER read from the bot's local
// snapshot: each run fetches the portal's production endpoint
// /api/executive/attendance-reminder-data at send time. The 13:00 run
// therefore re-checks live attendance, and any teacher who clocked in after
// the 09:00 reminder (or at any point before 13:00) is already marked on
// the second fetch and is not reminded again.
//
// Auth: the shared service key in env ATTENDANCE_REMINDER_KEY, sent as the
// x-attendance-reminder-key header; the portal checks it against its D1
// service_keys table and fails closed.

import fs from 'node:fs';
import path from 'node:path';

const PORTAL_BASE = (process.env.PORTAL_BASE_URL || 'https://eaglepowerschools.com.ng').replace(/\/$/, '');
const STATE_FILE = path.join(process.env.DATA_DIR || '/data', 'attendance-reminder-state.json');
export const REMINDER_SLOTS = [9, 13]; // Africa/Lagos hours
const SCHOOL_DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'];

export function lagosParts(date = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Africa/Lagos', weekday: 'short', year: 'numeric', month: '2-digit',
      day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
    }).formatToParts(date).map(p => [p.type, p.value])
  );
  return {
    iso: `${parts.year}-${parts.month}-${parts.day}`,
    weekday: parts.weekday,
    hour: parseInt(parts.hour, 10) % 24,
    minute: parseInt(parts.minute, 10),
  };
}

export function isSchoolDay(weekday) {
  return SCHOOL_DAYS.includes(weekday);
}

// Which slot is due at `date`, given the set of already-fired "YYYY-MM-DD#H"
// keys? A slot is due for the whole of its Lagos hour on a school day, so a
// bot restart inside the hour still fires exactly once.
export function dueSlot(date, fired) {
  const p = lagosParts(date);
  if (!isSchoolDay(p.weekday)) return null;
  for (const slot of REMINDER_SLOTS) {
    if (p.hour === slot && !fired.has(`${p.iso}#${slot}`)) return slot;
  }
  return null;
}

export function nextRuns(from = new Date(), count = 4) {
  const runs = [];
  const cursor = new Date(from.getTime());
  cursor.setMinutes(0, 0, 0);
  for (let i = 0; i < 24 * 9 && runs.length < count; i++) {
    cursor.setHours(cursor.getHours() + 1);
    const p = lagosParts(cursor);
    if (isSchoolDay(p.weekday) && REMINDER_SLOTS.includes(p.hour)) {
      runs.push({ date: p.iso, weekday: p.weekday, slot: p.hour, at: cursor.toISOString() });
    }
  }
  return runs;
}

export async function fetchReminderData(dateIso) {
  const key = process.env.ATTENDANCE_REMINDER_KEY || '';
  if (key.length < 32) {
    console.warn('[Attendance Reminder] ATTENDANCE_REMINDER_KEY is not configured on the bot.');
    return null;
  }
  try {
    const res = await fetch(`${PORTAL_BASE}/api/executive/attendance-reminder-data?date=${encodeURIComponent(dateIso)}`, {
      headers: { 'x-attendance-reminder-key': key },
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) {
      console.warn(`[Attendance Reminder] Portal endpoint returned HTTP ${res.status}.`);
      return null;
    }
    const data = await res.json();
    return data?.success ? data : null;
  } catch (err) {
    console.warn('[Attendance Reminder] Failed to fetch reminder data:', err.message);
    return null;
  }
}

export function reminderText(teacher, slot, dateIso) {
  const dayLabel = new Date(`${dateIso}T12:00:00Z`).toLocaleDateString('en-GB', {
    weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC',
  });
  const greeting = slot === 9 ? 'Good morning' : 'Good afternoon';
  const lead = slot === 9
    ? 'This is a reminder that your staff attendance for today has not been marked yet.'
    : 'This is a second reminder that your staff attendance for today is still not marked.';
  return `🦅 *EAGLE POWER SCHOOLS, AWKA*\n\n${greeting}, ${teacher.name}.\n\n${lead}\n\nPlease open the portal and clock in under *My Attendance*:\nhttps://eaglepowerschools.com.ng\n\n📅 ${dayLabel}\n\nThank you.`;
}

// Split a day's data into the two reminder lists, using each marked
// teacher's real clock-in time (stored as a UTC ISO timestamp):
// - the 09:00 list is everyone who had not marked before 09:00 Lagos;
// - the 13:00 list is everyone who had still not marked by 13:00 Lagos;
// - excludedAt13 names the teachers the 13:00 run must NOT remind because
//   they marked between 09:00 and 13:00.
export function simulateSlots(data) {
  const lagosHourFloat = (isoTs) => {
    if (!isoTs) return null;
    const p = lagosParts(new Date(isoTs));
    return p.hour + p.minute / 60;
  };
  const before9 = [], between9and13 = [], after13 = [], noTime = [];
  for (const m of data.marked || []) {
    const h = lagosHourFloat(m.clock_in);
    if (h === null) noTime.push(m);
    else if (h < 9) before9.push(m);
    else if (h < 13) between9and13.push(m);
    else after13.push(m);
  }
  const names = (arr) => arr.map(x => x.name);
  return {
    date: data.date,
    teachers_total: data.teachers_total,
    marked_before_9: names(before9),
    marked_9_to_13: names(between9and13),
    marked_after_13: names(after13),
    marked_without_time: names(noTime),
    list_9am: [...names(data.unmarked || []), ...names(between9and13), ...names(after13), ...names(noTime)],
    list_1pm: [...names(data.unmarked || []), ...names(after13)],
    excluded_at_1pm_because_marked_after_9am: names(between9and13),
    no_phone: names(data.no_phone || []),
  };
}

function loadState() {
  try {
    const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    return { fired: new Set(raw.fired || []), lastRuns: raw.lastRuns || [] };
  } catch (_) {
    return { fired: new Set(), lastRuns: [] };
  }
}

function saveState(state) {
  try {
    const fired = [...state.fired].filter(k => k >= `${new Date(Date.now() - 14 * 86400000).toISOString().slice(0, 10)}#`);
    fs.writeFileSync(STATE_FILE, JSON.stringify({ fired, lastRuns: state.lastRuns.slice(-20) }, null, 2));
  } catch (err) {
    console.warn('[Attendance Reminder] Could not persist state:', err.message);
  }
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

export async function runAttendanceReminder({ slot, date, sock, dryRun = false }) {
  const data = await fetchReminderData(date);
  if (!data) return { success: false, reason: 'Production reminder data unavailable; nothing sent.' };
  const base = {
    success: true, date, slot, dryRun,
    teachers_total: data.teachers_total,
    marked_count: (data.marked || []).length,
    recipient_count: (data.unmarked || []).length,
    no_phone: (data.no_phone || []).map(t => t.name),
  };
  if (dryRun) return { ...base, would_send_to: (data.unmarked || []).map(t => ({ name: t.name, phone: t.phone })) };
  if (!sock) return { success: false, reason: 'WhatsApp socket not ready; nothing sent.' };
  const sent = [], failed = [];
  for (const t of data.unmarked || []) {
    try {
      await sock.sendMessage(`${t.phone}@s.whatsapp.net`, { text: reminderText(t, slot, date) });
      sent.push(t.name);
    } catch (err) {
      failed.push({ name: t.name, error: err.message });
    }
    await sleep(800);
  }
  return { ...base, sent, failed };
}

export function startAttendanceReminderScheduler(getSocket) {
  const state = loadState();
  let inFlight = false;
  const tick = async () => {
    if (inFlight) return;
    const slot = dueSlot(new Date(), state.fired);
    if (slot === null) return;
    inFlight = true;
    try {
      const { iso } = lagosParts();
      const result = await runAttendanceReminder({ slot, date: iso, sock: getSocket() });
      if (result.success) {
        state.fired.add(`${iso}#${slot}`);
        state.lastRuns.push({ date: iso, slot, at: new Date().toISOString(), sent: result.sent?.length ?? 0, failed: result.failed?.length ?? 0 });
        saveState(state);
        console.log(`[Attendance Reminder] ${iso} ${slot}:00 run complete: ${result.sent?.length ?? 0} sent, ${result.failed?.length ?? 0} failed.`);
      } else {
        // Leave the slot unfired so a later tick inside the same hour retries.
        console.warn(`[Attendance Reminder] ${iso} ${slot}:00 run did not complete: ${result.reason}`);
      }
    } finally {
      inFlight = false;
    }
  };
  setInterval(() => { tick().catch(err => console.warn('[Attendance Reminder] tick error:', err.message)); }, 60 * 1000);
  setTimeout(() => { tick().catch(() => {}); }, 30 * 1000);
  console.log('[Attendance Reminder] Scheduler active: Mon-Fri 09:00 and 13:00 Africa/Lagos.');
  return {
    status: () => ({
      enabled: true,
      lagos_now: lagosParts(),
      next_runs: nextRuns(),
      last_runs: loadState().lastRuns.slice(-5),
    }),
  };
}
