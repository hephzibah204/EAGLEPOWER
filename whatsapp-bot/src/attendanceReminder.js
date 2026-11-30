// Staff attendance reminders for Eagle Power Schools (added 2026-11-30,
// spec corrected the same day to cover BOTH kinds of attendance).
//
// Three runs every school day (Monday to Friday), all Africa/Lagos:
//   07:55  PERSONAL attendance: every teacher who has not yet clocked in
//          under My Attendance on the portal gets a reminder.
//   09:00  STUDENT attendance: every form teacher whose class register is
//          not yet marked gets a reminder.
//   13:00  STUDENT attendance again, with the recipient list re-fetched
//          live at send time, so a teacher who marked the register after
//          the 09:00 reminder is NOT reminded again.
//
// Recipient lists are NEVER cached and NEVER read from the bot's local
// snapshot: each run fetches the portal's production endpoint
// /api/executive/attendance-reminder-data at send time and uses the real
// phone numbers from the live roster.
//
// Auth: the shared service key in env ATTENDANCE_REMINDER_KEY, sent as the
// x-attendance-reminder-key header; the portal checks it against its D1
// service_keys table and fails closed.

import fs from 'node:fs';
import path from 'node:path';

const PORTAL_BASE = (process.env.PORTAL_BASE_URL || 'https://eaglepowerschools.com.ng').replace(/\/$/, '');
const STATE_FILE = path.join(process.env.DATA_DIR || '/data', 'attendance-reminder-state.json');
const SCHOOL_DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'];

export const REMINDER_RUNS = [
  { key: 'personal-0755', kind: 'personal', hour: 7, minute: 55, label: '07:55' },
  { key: 'register-0900', kind: 'register', hour: 9, minute: 0, label: '09:00' },
  { key: 'register-1300', kind: 'register', hour: 13, minute: 0, label: '13:00' },
];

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

// Which run is due at `date`, given the set of already-fired
// "YYYY-MM-DD#run-key" keys? A run is due from its scheduled Lagos time
// until one hour later on a school day, so a bot restart inside that
// window still fires it exactly once.
export function dueRun(date, fired) {
  const p = lagosParts(date);
  if (!isSchoolDay(p.weekday)) return null;
  const nowMinutes = p.hour * 60 + p.minute;
  for (const run of REMINDER_RUNS) {
    const start = run.hour * 60 + run.minute;
    if (nowMinutes >= start && nowMinutes < start + 60 && !fired.has(`${p.iso}#${run.key}`)) return run;
  }
  return null;
}

export function nextRuns(from = new Date(), count = 6) {
  const runs = [];
  const cursor = new Date(from.getTime());
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + (5 - (cursor.getMinutes() % 5 || 5)) % 60, 0, 0); // align to a 5-minute boundary
  for (let i = 0; i < 288 * 9 && runs.length < count; i++) {
    cursor.setMinutes(cursor.getMinutes() + 5);
    const p = lagosParts(cursor);
    if (!isSchoolDay(p.weekday)) continue;
    const run = REMINDER_RUNS.find(r => r.hour === p.hour && r.minute === p.minute);
    if (run) runs.push({ date: p.iso, weekday: p.weekday, run: run.key, kind: run.kind, label: run.label, at: cursor.toISOString() });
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

const dayLabel = (dateIso) => new Date(`${dateIso}T12:00:00Z`).toLocaleDateString('en-GB', {
  weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC',
});

export function personalText(teacher, dateIso) {
  return `🦅 *EAGLE POWER SCHOOLS, AWKA*\n\nGood morning, ${teacher.name}.\n\nThis is a reminder that you have not yet clocked in for today. Please open the portal and mark your attendance under *My Attendance*:\nhttps://eaglepowerschools.com.ng\n\n📅 ${dayLabel(dateIso)}\n\nThank you.`;
}

export function registerText(teacher, classNames, run, dateIso) {
  const afternoon = run.hour >= 12;
  const greeting = afternoon ? 'Good afternoon' : 'Good morning';
  const classes = classNames.join(', ');
  const noun = classNames.length > 1 ? 'class registers' : 'class register';
  const lead = afternoon
    ? `This is a second reminder that the ${noun} for ${classes} ${classNames.length > 1 ? 'have' : 'has'} still not been marked for today.`
    : `This is a reminder that the ${noun} for ${classes} ${classNames.length > 1 ? 'have' : 'has'} not been marked yet for today.`;
  return `🦅 *EAGLE POWER SCHOOLS, AWKA*\n\n${greeting}, ${teacher.name}.\n\n${lead}\n\nPlease open the portal and mark your class attendance:\nhttps://eaglepowerschools.com.ng\n\n📅 ${dayLabel(dateIso)}\n\nThank you.`;
}

// Group the register section's unmarked classes by teacher, so a teacher
// with two unmarked classes gets ONE message naming both.
export function groupRegisterRecipients(register) {
  const byPhone = new Map();
  for (const u of register?.unmarked || []) {
    const t = u.teacher;
    if (!t?.phone) continue;
    if (!byPhone.has(t.phone)) byPhone.set(t.phone, { teacher: t, classes: [] });
    byPhone.get(t.phone).classes.push(u.class_name);
  }
  return [...byPhone.values()];
}

// Lagos time of a recorded timestamp as an hour float ON the data's date.
// A register saved the next morning for yesterday's date (a real pattern:
// Primary 1's Friday register was saved Saturday 09:35) must count as
// "not marked in time" for that date, not as a 09:35 marking.
const lagosHourFloat = (isoTs, dateIso) => {
  if (!isoTs) return null;
  const p = lagosParts(new Date(isoTs));
  if (dateIso && p.iso > dateIso) return 99; // marked after the day ended
  if (dateIso && p.iso < dateIso) return -1; // marked before the day began
  return p.hour + p.minute / 60;
};

// Full-day simulation from one fetch, using the real recorded times:
// - personal 07:55 list: teachers who had not clocked in before 07:55.
// - register 09:00 list: classes whose register was not marked before 09:00.
// - register 13:00 list: classes still unmarked at 13:00; the excluded list
//   names the classes saved from a second reminder by marking in between.
export function simulateDay(data) {
  const personal = data.personal || {};
  const pBefore = [], pAfter = [], pNoTime = [];
  for (const m of personal.marked || []) {
    const h = lagosHourFloat(m.clock_in, data.date);
    if (h === null) pNoTime.push(m.name);
    else if (h < 7 + 55 / 60) pBefore.push(m.name);
    else pAfter.push(m.name);
  }
  const personalList755 = [...(personal.unmarked || []).map(t => t.name), ...pAfter, ...pNoTime];

  const register = data.register || {};
  const rBefore9 = [], r9to13 = [], rAfter13 = [];
  for (const m of register.marked || []) {
    const h = lagosHourFloat(m.first_marked, data.date);
    const label = `${m.class_name} (${m.teacher?.name || 'no teacher'})`;
    if (h === null || h >= 13) rAfter13.push(label);
    else if (h < 9) rBefore9.push(label);
    else r9to13.push(label);
  }
  const unmarkedLabels = (register.unmarked || []).map(u => `${u.class_name} (${u.teacher?.name})`);
  return {
    date: data.date,
    personal: {
      teachers_total: personal.teachers_total,
      marked_before_0755: pBefore,
      list_0755: personalList755,
      no_phone: (personal.no_phone || []).map(t => t.name),
    },
    register: {
      classes_total: register.classes_total,
      classes_assigned: register.classes_assigned,
      classes_unassigned: register.classes_unassigned || [],
      marked_before_9: rBefore9,
      marked_9_to_13: r9to13,
      list_9am: [...unmarkedLabels, ...r9to13, ...rAfter13],
      list_1pm: [...unmarkedLabels, ...rAfter13],
      excluded_at_1pm_because_marked_after_9am: r9to13,
      teacher_no_phone: (register.teacher_no_phone || []).map(u => `${u.class_name} (${u.teacher?.name})`),
    },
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
    const cutoff = `${new Date(Date.now() - 14 * 86400000).toISOString().slice(0, 10)}#`;
    const fired = [...state.fired].filter(k => k >= cutoff);
    fs.writeFileSync(STATE_FILE, JSON.stringify({ fired, lastRuns: state.lastRuns.slice(-20) }, null, 2));
  } catch (err) {
    console.warn('[Attendance Reminder] Could not persist state:', err.message);
  }
}

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

export async function runAttendanceReminder({ run, date, sock, dryRun = false }) {
  const data = await fetchReminderData(date);
  if (!data) return { success: false, reason: 'Production reminder data unavailable; nothing sent.' };
  let recipients;
  if (run.kind === 'personal') {
    recipients = (data.personal?.unmarked || []).map(t => ({ teacher: t, classes: null }));
  } else {
    recipients = groupRegisterRecipients(data.register);
  }
  const base = {
    success: true, date, run: run.key, kind: run.kind, dryRun,
    recipient_count: recipients.length,
    recipients: recipients.map(r => ({ name: r.teacher.name, phone: r.teacher.phone, classes: r.classes })),
  };
  if (run.kind === 'register') {
    base.classes_unassigned = data.register?.classes_unassigned || [];
    base.teacher_no_phone = (data.register?.teacher_no_phone || []).map(u => u.class_name);
  } else {
    base.no_phone = (data.personal?.no_phone || []).map(t => t.name);
  }
  if (dryRun) return base;
  if (!sock) return { success: false, reason: 'WhatsApp socket not ready; nothing sent.' };
  const sent = [], failed = [];
  for (const r of recipients) {
    const text = run.kind === 'personal'
      ? personalText(r.teacher, date)
      : registerText(r.teacher, r.classes, run, date);
    try {
      await sock.sendMessage(`${r.teacher.phone}@s.whatsapp.net`, { text });
      sent.push(r.teacher.name);
    } catch (err) {
      failed.push({ name: r.teacher.name, error: err.message });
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
    const run = dueRun(new Date(), state.fired);
    if (!run) return;
    inFlight = true;
    try {
      const { iso } = lagosParts();
      const result = await runAttendanceReminder({ run, date: iso, sock: getSocket() });
      if (result.success) {
        state.fired.add(`${iso}#${run.key}`);
        state.lastRuns.push({ date: iso, run: run.key, kind: run.kind, at: new Date().toISOString(), sent: result.sent?.length ?? 0, failed: result.failed?.length ?? 0 });
        saveState(state);
        console.log(`[Attendance Reminder] ${iso} ${run.key} complete: ${result.sent?.length ?? 0} sent, ${result.failed?.length ?? 0} failed.`);
      } else {
        // Leave the run unfired so a later tick inside its window retries.
        console.warn(`[Attendance Reminder] ${iso} ${run.key} did not complete: ${result.reason}`);
      }
    } finally {
      inFlight = false;
    }
  };
  setInterval(() => { tick().catch(err => console.warn('[Attendance Reminder] tick error:', err.message)); }, 60 * 1000);
  setTimeout(() => { tick().catch(() => {}); }, 30 * 1000);
  console.log('[Attendance Reminder] Scheduler active: Mon-Fri 07:55 personal, 09:00 + 13:00 class register (Africa/Lagos).');
  return {
    status: () => ({
      enabled: true,
      lagos_now: lagosParts(),
      next_runs: nextRuns(),
      last_runs: loadState().lastRuns.slice(-5),
    }),
  };
}
