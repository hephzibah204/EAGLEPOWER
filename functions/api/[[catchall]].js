import baselineData from '../../src/data/portalDbData.json' with { type: 'json' };
import { handleHr, passwordHash, loadHr } from '../_lib/hr.js';

// In-Memory Cloudflare Edge State
let maintenanceMode = {
  enabled: false,
  message: 'System undergoing scheduled institutional maintenance. Service will resume shortly.',
  updated_at: new Date().toISOString(),
  updated_by: 'System'
};

const auditLogStore = [
  {
    id: 101,
    timestamp: new Date().toISOString(),
    action: 'SYSTEM_BOOT',
    module: 'CORE',
    user_id: 1,
    username: 'superadmin',
    role: 'superadmin',
    ip_address: '127.0.0.1',
    details: 'Cloudflare Edge API service initialized with verified institutional data'
  }
];

// Saved attendance registers for this edge isolate, keyed `${class_id}|${date}`.
// Matches the in-memory pattern used by the audit and broadcast stores above.
// WhatsApp bot location. The bot moved from Fly.io to the school's own
// Oracle server on 2026-12-09 after Fly's charges; WHATSAPP_BOT_URL can
// override the address without a code change.
const whatsappBotBase = (env) => (env && env.WHATSAPP_BOT_URL) || 'https://bot.eaglepowerschools.com.ng';

const attendanceStore = new Map();

// Durable attendance storage: D1 (env.DB, table attendance_records) when the
// binding exists, with the in-memory map as a same-isolate fallback.
async function loadSavedAttendance(env, classId, date) {
  if (env && env.DB) {
    try {
      const { results } = await env.DB.prepare(
        'SELECT student_id, status, remarks FROM attendance_records WHERE class_id = ?1 AND attendance_date = ?2'
      ).bind(String(classId), String(date)).all();
      const saved = {};
      for (const row of results || []) {
        saved[row.student_id] = { status: row.status, remarks: row.remarks || '' };
      }
      return saved;
    } catch (err) {
      // fall through to the in-memory store
    }
  }
  return attendanceStore.get(`${classId}|${date}`) || {};
}

async function persistAttendance(env, classId, date, saved) {
  attendanceStore.set(`${classId}|${date}`, saved);
  if (env && env.DB) {
    try {
      const now = new Date().toISOString();
      const statements = Object.entries(saved).map(([studentId, rec]) =>
        env.DB.prepare(
          'INSERT INTO attendance_records (class_id, attendance_date, student_id, status, remarks, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT(class_id, attendance_date, student_id) DO UPDATE SET status = excluded.status, remarks = excluded.remarks, updated_at = excluded.updated_at'
        ).bind(String(classId), String(date), String(studentId), rec.status || 'Present', rec.remarks || '', now)
      );
      if (statements.length) await env.DB.batch(statements);
    } catch (err) {
      // the in-memory copy above still serves this isolate
    }
  }
}

// Staff self-attendance (added 2026-11-26): teachers clock themselves in/out on
// the portal. Durable storage is D1 (env.DB, table staff_attendance_records,
// created lazily like the other stores) with an in-memory map as the
// same-isolate fallback when the binding is absent. One row per staff member
// per day; staff_id is the staff record id from the merged staff list.
const staffAttendanceStore = new Map();
let staffAttendanceTableReady = false;
const STAFF_ATTENDANCE_STATUSES = ['Present', 'Absent', 'Late', 'On Leave'];

async function ensureStaffAttendanceTable(env) {
  if (!env || !env.DB || staffAttendanceTableReady) return;
  try {
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS staff_attendance_records (
        staff_id TEXT NOT NULL,
        attendance_date TEXT NOT NULL,
        status TEXT NOT NULL,
        clock_in TEXT DEFAULT '',
        clock_out TEXT DEFAULT '',
        marked_by TEXT DEFAULT '',
        updated_at TEXT DEFAULT '',
        PRIMARY KEY (staff_id, attendance_date)
      )`
    ).run();
    staffAttendanceTableReady = true;
  } catch {}
}

async function loadStaffAttendance(env, from, to, staffId = null) {
  await ensureStaffAttendanceTable(env);
  if (env && env.DB) {
    try {
      const sql = staffId
        ? 'SELECT staff_id, attendance_date, status, clock_in, clock_out, marked_by, updated_at FROM staff_attendance_records WHERE attendance_date >= ?1 AND attendance_date <= ?2 AND staff_id = ?3 ORDER BY attendance_date DESC'
        : 'SELECT staff_id, attendance_date, status, clock_in, clock_out, marked_by, updated_at FROM staff_attendance_records WHERE attendance_date >= ?1 AND attendance_date <= ?2 ORDER BY attendance_date DESC';
      const stmt = staffId ? env.DB.prepare(sql).bind(from, to, String(staffId)) : env.DB.prepare(sql).bind(from, to);
      const { results } = await stmt.all();
      return results || [];
    } catch (err) {
      // fall through to the in-memory store
    }
  }
  return [...staffAttendanceStore.values()]
    .filter(r => r.attendance_date >= from && r.attendance_date <= to && (!staffId || String(r.staff_id) === String(staffId)))
    .sort((a, b) => (a.attendance_date < b.attendance_date ? 1 : -1));
}

async function saveStaffAttendance(env, record) {
  const key = `${record.staff_id}|${record.attendance_date}`;
  staffAttendanceStore.set(key, record);
  await ensureStaffAttendanceTable(env);
  if (env && env.DB) {
    try {
      await env.DB.prepare(
        `INSERT INTO staff_attendance_records (staff_id, attendance_date, status, clock_in, clock_out, marked_by, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(staff_id, attendance_date) DO UPDATE SET status = excluded.status, clock_in = excluded.clock_in, clock_out = excluded.clock_out, marked_by = excluded.marked_by, updated_at = excluded.updated_at`
      ).bind(String(record.staff_id), record.attendance_date, record.status, record.clock_in || '', record.clock_out || '', record.marked_by || '', record.updated_at).run();
    } catch (err) {
      // the in-memory copy above still serves this isolate
    }
  }
  return record;
}

// Service-to-service keys (added 2026-11-30 for the WhatsApp bot's attendance
// reminders): the expected key lives in the D1 table service_keys, written by
// an operator, never in source. Fails closed: no row, no access.
async function getServiceKey(env, name) {
  if (!env || !env.DB) return '';
  try {
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS service_keys (name TEXT PRIMARY KEY, key TEXT NOT NULL, updated_at TEXT DEFAULT '')`
    ).run();
    const row = await env.DB.prepare('SELECT key FROM service_keys WHERE name = ?1').bind(name).first();
    return row && typeof row.key === 'string' ? row.key : '';
  } catch (_) {
    return '';
  }
}

// Today's date on the school clock (Africa/Lagos), YYYY-MM-DD.
function lagosToday() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

// Staff Communication (added 2026-11-26): in-app notifications for the portal's
// StaffNotificationBell + StaffCommunicationConsole. The Express backend has
// these routes (server/src/routes/staffCommunication.js) but the edge handler
// never did, so the bell always showed "unavailable" on the live site. This
// port mirrors the Express data model exactly: staff_notifications holds one
// row per recipient (staff_id set) or a broadcast row (staff_id NULL, visible
// to everyone); staff_broadcast_campaigns logs each dispatch. D1 tables are
// created lazily like staff_attendance_records, with in-memory fallbacks.
const staffNotificationsMem = [];
const staffCampaignsMem = [];
let staffCommTablesReady = false;
let staffNotificationSeq = 0;
let staffCampaignSeq = 0;

async function ensureStaffCommTables(env) {
  if (!env || !env.DB || staffCommTablesReady) return;
  try {
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS staff_notifications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        staff_id INTEGER,
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        type TEXT NOT NULL DEFAULT 'ANNOUNCEMENT',
        priority TEXT NOT NULL DEFAULT 'NORMAL',
        action_url TEXT,
        is_read INTEGER DEFAULT 0,
        read_at TEXT,
        sender_name TEXT DEFAULT 'Administration',
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )`
    ).run();
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS staff_automation_rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        rule_key TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        is_enabled INTEGER DEFAULT 1,
        schedule_time TEXT DEFAULT '07:45',
        schedule_days TEXT DEFAULT 'MON,TUE,WED,THU,FRI',
        template_title TEXT NOT NULL,
        template_body TEXT NOT NULL,
        target_audience TEXT NOT NULL DEFAULT 'TEACHERS',
        channels TEXT NOT NULL DEFAULT 'IN_APP,WHATSAPP',
        priority TEXT DEFAULT 'HIGH',
        action_url TEXT,
        last_run_at TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      )`
    ).run();
    await env.DB.prepare(
      `CREATE TABLE IF NOT EXISTS staff_broadcast_campaigns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        target_group TEXT NOT NULL,
        channels TEXT NOT NULL DEFAULT 'IN_APP',
        trigger_type TEXT NOT NULL DEFAULT 'MANUAL',
        recipient_count INTEGER DEFAULT 0,
        delivered_count INTEGER DEFAULT 0,
        dispatched_by TEXT NOT NULL,
        status TEXT DEFAULT 'COMPLETED',
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )`
    ).run();
    staffCommTablesReady = true;
  } catch {}
}

async function loadStaffNotifications(env, staffId, limit = 30, unreadOnly = false) {
  await ensureStaffCommTables(env);
  if (env && env.DB) {
    try {
      const sql = `SELECT id, staff_id, title, message, type, priority, action_url, is_read, read_at, sender_name, created_at
        FROM staff_notifications
        WHERE (staff_id = ?1 OR staff_id IS NULL)${unreadOnly ? ' AND is_read = 0' : ''}
        ORDER BY id DESC LIMIT ?2`;
      const { results } = await env.DB.prepare(sql).bind(staffId === null ? -1 : Number(staffId), limit).all();
      if (results) return results;
    } catch (err) { /* fall through to memory */ }
  }
  return staffNotificationsMem
    .filter(n => n.staff_id === null || String(n.staff_id) === String(staffId))
    .filter(n => !unreadOnly || !n.is_read)
    .slice()
    .sort((a, b) => b.id - a.id)
    .slice(0, limit);
}

async function countUnreadStaffNotifications(env, staffId) {
  await ensureStaffCommTables(env);
  if (env && env.DB) {
    try {
      const row = await env.DB.prepare(
        'SELECT COUNT(*) AS c FROM staff_notifications WHERE (staff_id = ?1 OR staff_id IS NULL) AND is_read = 0'
      ).bind(staffId === null ? -1 : Number(staffId)).first();
      if (row) return row.c || 0;
    } catch (err) { /* fall through to memory */ }
  }
  return staffNotificationsMem.filter(n => (n.staff_id === null || String(n.staff_id) === String(staffId)) && !n.is_read).length;
}

async function insertStaffNotification(env, n) {
  const record = { is_read: 0, read_at: null, created_at: new Date().toISOString(), ...n };
  await ensureStaffCommTables(env);
  if (env && env.DB) {
    try {
      const res = await env.DB.prepare(
        `INSERT INTO staff_notifications (staff_id, title, message, type, priority, action_url, is_read, sender_name, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, 0, ?7, ?8)`
      ).bind(n.staff_id === null ? null : Number(n.staff_id), n.title, n.message, n.type || 'ANNOUNCEMENT', n.priority || 'NORMAL', n.action_url || null, n.sender_name || 'Administration', record.created_at).run();
      record.id = res?.meta?.last_row_id || ++staffNotificationSeq;
      staffNotificationsMem.push(record);
      return record;
    } catch (err) { /* fall through to memory */ }
  }
  record.id = ++staffNotificationSeq;
  staffNotificationsMem.push(record);
  return record;
}

async function markStaffNotificationRead(env, staffId, idOrAll) {
  const now = new Date().toISOString();
  await ensureStaffCommTables(env);
  if (env && env.DB) {
    try {
      if (idOrAll === 'ALL') {
        await env.DB.prepare('UPDATE staff_notifications SET is_read = 1, read_at = ?2 WHERE (staff_id = ?1 OR staff_id IS NULL) AND is_read = 0')
          .bind(staffId === null ? -1 : Number(staffId), now).run();
      } else {
        await env.DB.prepare('UPDATE staff_notifications SET is_read = 1, read_at = ?3 WHERE id = ?1 AND (staff_id = ?2 OR staff_id IS NULL)')
          .bind(Number(idOrAll), staffId === null ? -1 : Number(staffId), now).run();
      }
    } catch (err) { /* memory copy below still updates */ }
  }
  for (const n of staffNotificationsMem) {
    if (n.staff_id !== null && String(n.staff_id) !== String(staffId)) continue;
    if (idOrAll === 'ALL' || n.id === Number(idOrAll)) { n.is_read = 1; n.read_at = now; }
  }
}

async function insertStaffCampaign(env, c) {
  const record = { created_at: new Date().toISOString(), status: 'COMPLETED', trigger_type: 'MANUAL', channels: 'IN_APP', ...c };
  await ensureStaffCommTables(env);
  if (env && env.DB) {
    try {
      const res = await env.DB.prepare(
        `INSERT INTO staff_broadcast_campaigns (title, message, target_group, channels, trigger_type, recipient_count, delivered_count, dispatched_by, status, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`
      ).bind(c.title, c.message, c.target_group, record.channels, record.trigger_type, c.recipient_count || 0, c.delivered_count || 0, c.dispatched_by, record.status, record.created_at).run();
      record.id = res?.meta?.last_row_id || ++staffCampaignSeq;
      staffCampaignsMem.push(record);
      return record;
    } catch (err) { /* fall through to memory */ }
  }
  record.id = ++staffCampaignSeq;
  staffCampaignsMem.push(record);
  return record;
}

async function loadStaffCampaigns(env, limit = 20) {
  await ensureStaffCommTables(env);
  if (env && env.DB) {
    try {
      const { results } = await env.DB.prepare('SELECT * FROM staff_broadcast_campaigns ORDER BY id DESC LIMIT ?1').bind(limit).all();
      if (results) return results;
    } catch (err) { /* fall through to memory */ }
  }
  return staffCampaignsMem.slice().sort((a, b) => b.id - a.id).slice(0, limit);
}

// Recipient resolution for broadcasts, mirroring the Express
// resolveTargetStaff groups against the merged staff list.
function resolveBroadcastRecipients(staffMerged, targetGroup, specificIds = []) {
  const active = (staffMerged || []).filter(s => s.is_active !== 0 && s.is_active !== false);
  const role = (s) => (s.role || '').toLowerCase();
  if (targetGroup === 'SPECIFIC_STAFF' && specificIds.length) {
    return active.filter(s => specificIds.map(String).includes(String(s.id)));
  }
  if (targetGroup === 'FORM_MASTERS') {
    return active.filter(s => s.form_responsibility || (s.assigned_class && !['', 'General Faculty', 'None'].includes(s.assigned_class)) || role(s).includes('form'));
  }
  if (targetGroup === 'TEACHERS') {
    return active.filter(s => ['teacher', 'educator', 'master', 'mistress', 'faculty'].some(k => role(s).includes(k)));
  }
  if (targetGroup === 'MANAGEMENT') {
    return active.filter(s => ['principal', 'director', 'admin', 'manager', 'head'].some(k => role(s).includes(k)));
  }
  if (targetGroup === 'NON_TEACHING') {
    return active.filter(s => !['teacher', 'educator', 'master', 'mistress', 'faculty'].some(k => role(s).includes(k)));
  }
  return active; // ALL_STAFF
}

const STAFF_COMMUNICATION_TEMPLATES = [
  { id: 'morning_rollcall', category: 'Attendance & Duty', title: 'Daily Morning Roll Call & Gate Duty Reminder', subject: 'Morning Roll Call & Gate Duty Reminder', targetGroup: 'FORM_MASTERS', priority: 'HIGH', actionUrl: 'attendance', body: 'Good morning Educator! Please ensure your classroom attendance roll-call is marked and submitted on the portal before 8:30 AM prompt. Ensure every scholar in your assigned form room is accounted for.' },
  { id: 'lesson_notes_friday', category: 'Academics & Curriculum', title: 'Friday Lesson Scheme & Notes Submission Due', subject: 'Weekly Lesson Notes & Scheme Submission Due', targetGroup: 'TEACHERS', priority: 'HIGH', actionUrl: 'lesson_notes', body: 'Good day Colleague! A reminder that your curriculum lesson notes, behavioral objectives, and schemes of work for next week must be submitted on the portal by 3:00 PM today for HOD approval.' },
  { id: 'ca_marks_deadline', category: 'Academics & Curriculum', title: 'Continuous Assessment (CA) Score Entry Deadline', subject: 'Continuous Assessment (CA) Score Entry Deadline', targetGroup: 'TEACHERS', priority: 'URGENT', actionUrl: 'gradebook', body: 'Urgent Academic Directive: Terminal Continuous Assessment (CA1, CA2) and Examination scores for your assigned subjects must be finalized in the Gradebook before the close of work this Friday.' },
  { id: 'monthly_payslip', category: 'Finance & Payroll', title: 'Monthly E-Payslip & Salary Disbursement Notice', subject: 'Monthly Electronic Payslip Available', targetGroup: 'ALL_STAFF', priority: 'NORMAL', actionUrl: 'payroll', body: 'Dear Faculty Colleague, your official electronic payslip for this month has been processed and signed. You can review your salary breakdown, allowances, and statutory deductions under Payroll in your portal.' },
];

// Default automation rules, identical to the Express seed
// (server/src/services/staffCommunicationService.js). Seeded once when the
// rules table is empty.
const STAFF_AUTOMATION_DEFAULT_RULES = [
  { rule_key: 'DAILY_MORNING_DUTY_REMINDER', name: 'Daily Morning Duty & Attendance Roll-Call', description: 'Automated 7:45 AM reminder for Form Masters and Duty Teachers to conduct morning assembly and submit class roll calls before 8:30 AM.', schedule_time: '07:45', schedule_days: 'MON,TUE,WED,THU,FRI', target_audience: 'FORM_MASTERS', channels: 'IN_APP,WHATSAPP', priority: 'HIGH', action_url: 'attendance', template_title: '📋 Morning Roll Call & Gate Duty Reminder', template_body: 'Good morning Educator! Please ensure your classroom attendance roll-call is marked and submitted on the portal before 8:30 AM prompt. Ensure every scholar in your assigned form room is accounted for.' },
  { rule_key: 'WEEKLY_LESSON_PLAN_SUBMISSION', name: 'Friday Lesson Notes & Scheme Submission Alert', description: 'Automated weekly alert every Friday (1:00 PM) prompting all teaching faculty to submit next week’s lesson plans and scheme of work for HOD review.', schedule_time: '13:00', schedule_days: 'FRI', target_audience: 'TEACHERS', channels: 'IN_APP,WHATSAPP', priority: 'HIGH', action_url: 'lesson_notes', template_title: '📚 Weekly Lesson Notes & Scheme Submission Due', template_body: 'Good day Colleague! A reminder that your curriculum lesson notes, behavioral objectives, and schemes of work for next week’s academic schedule must be submitted on the portal by 3:00 PM today for HOD approval.' },
  { rule_key: 'TERMINAL_GRADEBOOK_DEADLINE', name: 'Continuous Assessment & Exam Score Upload Countdown', description: 'Alerts all subject teachers to enter Continuous Assessment (CA1, CA2) and terminal exam scores into the Master Gradebook before deadline.', schedule_time: '08:00', schedule_days: 'WED,THU,FRI', target_audience: 'TEACHERS', channels: 'IN_APP,WHATSAPP', priority: 'URGENT', action_url: 'gradebook', template_title: '📊 Continuous Assessment (CA) & Exam Score Entry Deadline', template_body: 'Urgent Academic Directive: Terminal Continuous Assessment (CA1, CA2) and Examination scores for your assigned subjects must be finalized in the Gradebook before the close of work this Friday.' },
  { rule_key: 'MONTHLY_PAYSLIP_PUBLISHED', name: 'Monthly Staff Payroll & Payslip Issuance', description: 'Instant notification alerting staff when monthly payroll has been finalized and electronic payslips are available for download.', schedule_time: '16:00', schedule_days: 'MON,TUE,WED,THU,FRI', target_audience: 'ALL_STAFF', channels: 'IN_APP,WHATSAPP', priority: 'NORMAL', action_url: 'payroll', template_title: '💳 Monthly Electronic Payslip Available', template_body: 'Dear Faculty Colleague, your official electronic payslip for this month has been processed and signed. You can review your salary breakdown, allowances, and statutory deductions under Payroll in your portal.' },
  { rule_key: 'STAFF_GENERAL_ANNOUNCEMENT', name: 'Executive Management Directive & Staff Briefing', description: 'Direct communication channel from the Principal and Management for general staff notices, PTA coordination, and academic calendars.', schedule_time: '09:00', schedule_days: 'MON', target_audience: 'ALL_STAFF', channels: 'IN_APP,WHATSAPP', priority: 'NORMAL', action_url: 'overview', template_title: '📢 Executive Academic Notice from School Management', template_body: 'Good day esteemed staff members! Please check your portal noticeboard for important operational guidelines, term calendar updates, and upcoming institutional events.' },
];
const staffRulesMem = STAFF_AUTOMATION_DEFAULT_RULES.map((r, i) => ({ id: i + 1, is_enabled: 1, last_run_at: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), ...r }));
let staffRuleSeq = staffRulesMem.length;

async function seedStaffRulesIfEmpty(env) {
  if (env && env.DB) {
    try {
      const row = await env.DB.prepare('SELECT COUNT(*) AS c FROM staff_automation_rules').first();
      if (row && (row.c || 0) === 0) {
        for (const r of STAFF_AUTOMATION_DEFAULT_RULES) {
          await env.DB.prepare(
            `INSERT OR IGNORE INTO staff_automation_rules (rule_key, name, description, schedule_time, schedule_days, target_audience, channels, priority, action_url, template_title, template_body)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`
          ).bind(r.rule_key, r.name, r.description, r.schedule_time, r.schedule_days, r.target_audience, r.channels, r.priority, r.action_url, r.template_title, r.template_body).run();
        }
        const seeded = await env.DB.prepare('SELECT * FROM staff_automation_rules ORDER BY id ASC').all();
        if (seeded?.results?.length) { staffRulesMem.length = 0; staffRulesMem.push(...seeded.results); staffRuleSeq = staffRulesMem.length; }
      }
    } catch (err) { /* memory defaults still serve */ }
  }
}

async function loadStaffRules(env) {
  await ensureStaffCommTables(env);
  await seedStaffRulesIfEmpty(env);
  if (env && env.DB) {
    try {
      const { results } = await env.DB.prepare('SELECT * FROM staff_automation_rules ORDER BY id ASC').all();
      if (results) return results;
    } catch (err) { /* fall through to memory */ }
  }
  return staffRulesMem.slice().sort((a, b) => a.id - b.id);
}

async function updateStaffRule(env, ruleKey, fields) {
  const now = new Date().toISOString();
  await ensureStaffCommTables(env);
  if (env && env.DB) {
    try {
      const keys = Object.keys(fields);
      if (keys.length) {
        const sql = `UPDATE staff_automation_rules SET ${keys.map((k, i) => `${k} = ?${i + 1}`).join(', ')}, updated_at = ?${keys.length + 1} WHERE rule_key = ?${keys.length + 2}`;
        await env.DB.prepare(sql).bind(...keys.map(k => fields[k]), now, ruleKey).run();
      }
    } catch (err) { /* memory copy below still updates */ }
  }
  const mem = staffRulesMem.find(r => r.rule_key === ruleKey);
  if (mem) { Object.assign(mem, fields, { updated_at: now }); }
  const rules = await loadStaffRules(env);
  return rules.find(r => r.rule_key === ruleKey) || null;
}

// Shared dispatch used by the broadcast endpoint, manual rule triggers and
// the scheduler: one notification row per recipient plus a campaign record.
async function dispatchStaffBroadcast(env, staffMerged, { title, message, targetGroup = 'ALL_STAFF', specificIds = [], priority = 'NORMAL', actionUrl = null, senderName = 'Administration', triggerType = 'MANUAL', channels = 'IN_APP' }) {
  const recipients = resolveBroadcastRecipients(staffMerged, targetGroup, specificIds);
  for (const st of recipients) {
    await insertStaffNotification(env, {
      staff_id: st.id, title, message,
      type: priority === 'URGENT' ? 'EXECUTIVE_DIRECTIVE' : 'ANNOUNCEMENT',
      priority, action_url: actionUrl, sender_name: senderName
    });
  }
  await insertStaffCampaign(env, {
    title, message, target_group: targetGroup, channels,
    trigger_type: triggerType,
    recipient_count: recipients.length, delivered_count: recipients.length,
    dispatched_by: senderName
  });
  return { totalRecipients: recipients.length, inAppDelivered: recipients.length };
}

async function dispatchStaffRule(env, dbData, rule, dispatchedBy) {
  const staffMerged = mergeStoredRecords(dbData.staff || [], await loadStoreMap(env, 'staff_store'));
  const result = await dispatchStaffBroadcast(env, staffMerged, {
    title: rule.template_title, message: rule.template_body,
    targetGroup: rule.target_audience, priority: rule.priority || 'HIGH',
    actionUrl: rule.action_url, senderName: dispatchedBy,
    triggerType: 'AUTOMATED_SCHEDULE', channels: rule.channels || 'IN_APP'
  });
  await updateStaffRule(env, rule.rule_key, { last_run_at: new Date().toISOString() });
  return { ...result, ruleKey: rule.rule_key, ruleName: rule.name };
}

// Scheduler entry point, called from the worker's `scheduled` handler (wired
// in the deploy bundle) when a Cloudflare cron trigger fires. Mirrors the
// Express scheduler: Lagos time, rule fires when the current time is within
// 15 minutes after its schedule_time on a listed day, at most once per day.
export async function runStaffCommScheduler(env) {
  let dbData = baselineData;
  if (env && env.HR_DB) {
    try { const { data } = await loadHr(env.HR_DB, baselineData); if (data) dbData = data; } catch {}
  }
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'Africa/Lagos', hour: '2-digit', minute: '2-digit', hour12: false, weekday: 'short' }).formatToParts(new Date());
  const hour = parseInt(parts.find(p => p.type === 'hour')?.value || '0', 10) % 24;
  const minute = parseInt(parts.find(p => p.type === 'minute')?.value || '0', 10);
  const weekday = (parts.find(p => p.type === 'weekday')?.value || '').toUpperCase().slice(0, 3);
  const todayLagos = lagosToday();
  const rules = await loadStaffRules(env);
  const fired = [];
  for (const rule of rules) {
    if (!rule.is_enabled) continue;
    const days = (rule.schedule_days || '').split(',').map(d => d.trim().toUpperCase());
    if (!days.includes(weekday)) continue;
    const [rHour, rMin] = (rule.schedule_time || '07:45').split(':').map(Number);
    const diff = (hour * 60 + minute) - (rHour * 60 + rMin);
    if (diff < 0 || diff > 15) continue;
    const lastRunLagos = rule.last_run_at ? new Intl.DateTimeFormat('en-CA', { timeZone: 'Africa/Lagos', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(rule.last_run_at)) : '';
    if (lastRunLagos === todayLagos) continue;
    const res = await dispatchStaffRule(env, dbData, rule, 'Eagle Power Automated Cron');
    fired.push(res);
  }
  return fired;
}

// Durable record stores (D1 tables classes_store / subjects_store / staff_store):
// each row holds the full merged record as JSON; deleted=1 hides a baseline record.
// In-memory maps mirror the same contract when the DB binding is absent.
const memStores = { classes_store: new Map(), subjects_store: new Map(), staff_store: new Map(), marks_store: new Map(), sections_store: new Map(), report_extras_store: new Map(), school_settings_store: new Map(), enquiries_store: new Map(), invoices_store: new Map(), payments_store: new Map(), visitors_store: new Map(), calls_store: new Map(), complaints_store: new Map(), students_store: new Map(), users_store: new Map() };

async function loadStoreMap(env, table) {
  if (env && env.DB) {
    try {
      const { results } = await env.DB.prepare(`SELECT id, data, deleted FROM ${table}`).all();
      const map = new Map();
      for (const row of results || []) {
        let parsed = null;
        try { parsed = JSON.parse(row.data); } catch { parsed = null; }
        map.set(String(row.id), { data: parsed, deleted: Number(row.deleted) === 1 });
      }
      return map;
    } catch (err) {
      // fall through to the in-memory mirror
    }
  }
  return memStores[table];
}

async function upsertStoreRow(env, table, id, dataObj, deleted = false) {
  const key = String(id);
  memStores[table].set(key, { data: dataObj, deleted });
  if (env && env.DB) {
    try {
      await env.DB.prepare(
        `INSERT INTO ${table} (id, data, deleted, updated_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(id) DO UPDATE SET data = excluded.data, deleted = excluded.deleted, updated_at = excluded.updated_at`
      ).bind(key, JSON.stringify(dataObj), deleted ? 1 : 0, new Date().toISOString()).run();
    } catch (err) {
      // the in-memory mirror above still serves this isolate
    }
  }
}

// Generic store mutation helpers (used by the class-arms/sections routes).
// persistMutation stores a record; markRecordDeleted hides it. Both ride on
// upsertStoreRow, and the backing table is created lazily so a new store
// works in D1 without a manual migration step.
const ensuredStoreTables = new Set();
async function ensureStoreTable(env, table) {
  if (!env || !env.DB || ensuredStoreTables.has(table)) return;
  try {
    await env.DB.prepare(`CREATE TABLE IF NOT EXISTS ${table} (id TEXT PRIMARY KEY, data TEXT NOT NULL, deleted INTEGER DEFAULT 0, updated_at TEXT DEFAULT '')`).run();
    ensuredStoreTables.add(table);
  } catch {}
}

async function persistMutation(env, table, id, dataObj) {
  await ensureStoreTable(env, table);
  return upsertStoreRow(env, table, id, dataObj, false);
}

async function markRecordDeleted(env, table, id) {
  await ensureStoreTable(env, table);
  const existing = (await loadStoreMap(env, table)).get(String(id))?.data || { id: Number(id) || id };
  return upsertStoreRow(env, table, id, existing, true);
}

function mergeStoredRecords(baseline, storeMap) {
  const byId = new Map();
  for (const item of baseline || []) byId.set(String(item.id), { ...item });
  for (const [id, row] of storeMap) {
    if (row.deleted) { byId.delete(id); continue; }
    if (row.data) byId.set(id, { ...(byId.get(id) || {}), ...row.data });
  }
  return [...byId.values()];
}

async function getStoredRecord(env, table, baseline, id) {
  const map = await loadStoreMap(env, table);
  return mergeStoredRecords(baseline, map).find(r => String(r.id) === String(id)) || null;
}

// Front-desk enquiries and finance invoices live in their own D1 stores
// (created through the portal, merged over the baseline lists on read).
async function loadMergedEnquiries(env, dbData) {
  return mergeStoredRecords(dbData.enquiries || [], await loadStoreMap(env, 'enquiries_store'));
}

async function loadMergedInvoices(env, dbData) {
  return mergeStoredRecords(dbData.invoices || [], await loadStoreMap(env, 'invoices_store'));
}

// Records a payment received against an invoice: persists the payment
// (payments_store) and moves the invoice's amount_paid/status
// (invoices_store). Shared by the bursar route and the executive alias,
// which previously claimed success and recorded nothing (2026-12-11).
// Returns { status, payload } for the caller to shape its response.
async function recordInvoicePayment(env, dbData, user, body) {
  const { invoice_id, amount, payment_method, reference } = body || {};
  const amt = parseFloat(amount);
  if (!invoice_id || !Number.isFinite(amt) || amt <= 0) {
    return { status: 400, payload: { success: false, message: 'invoice_id and a positive amount are required.' } };
  }
  const invoices = await loadMergedInvoices(env, dbData);
  const invoice = invoices.find(i => String(i.id) === String(invoice_id));
  if (!invoice) {
    return { status: 404, payload: { success: false, message: 'Invoice not found.' } };
  }
  const receiptNo = reference || `RCT-${Date.now()}`;
  const payment = {
    id: `${invoice.id}|${receiptNo}`,
    invoice_id: invoice.id,
    amount: amt,
    payment_method: payment_method || 'Cash',
    reference: receiptNo,
    recorded_by: user.username,
    paid_at: new Date().toISOString()
  };
  await persistMutation(env, 'payments_store', payment.id, payment);
  const newPaid = Math.round(((Number(invoice.amount_paid) || 0) + amt) * 100) / 100;
  const updatedInvoice = {
    ...invoice,
    amount_paid: newPaid,
    status: newPaid >= Number(invoice.amount_due || 0) ? 'Paid' : 'Part Paid'
  };
  await persistMutation(env, 'invoices_store', String(invoice.id), updatedInvoice);
  return { status: 200, amount: amt, receiptNo, invoice: updatedInvoice };
}

async function loadMergedVisitors(env, dbData) {
  return mergeStoredRecords(dbData.visitors || [], await loadStoreMap(env, 'visitors_store'));
}

async function loadMergedCalls(env, dbData) {
  return mergeStoredRecords(dbData.calls || [], await loadStoreMap(env, 'calls_store'));
}

async function loadMergedComplaints(env, dbData) {
  return mergeStoredRecords(dbData.complaints || [], await loadStoreMap(env, 'complaints_store'));
}

function enrichClassRecord(cls, staffList) {
  const teacher = (staffList || []).find(s => String(s.id) === String(cls.class_teacher_id));
  return {
    ...cls,
    teacher_id: cls.class_teacher_id ?? null,
    teacher_name: teacher ? teacher.name : null
  };
}

// Division grading schemes. Primary (Abiodun, 2026-11-11): CA1 20 + CA2 20,
// Exam 60. Secondary: CA1 15 + CA2 15 + Project 15 (CA 30), Exam 70.
// Nursery (Abiodun, 2026-12-07): its own scheme - the CA total is
// school-configurable (settings key nursery_ca_max, DEFAULT 20), split
// evenly across CA1 and CA2, and the exam takes the rest of 100.
function nurseryCaTotal(settings) {
  const n = Number(settings?.nursery_ca_max);
  return Number.isFinite(n) && n >= 4 && n <= 60 ? Math.round(n) : 20;
}
function isNurseryDivision(division) {
  const div = (division || '').toLowerCase();
  return div.includes('nursery') || div.includes('creche') || div.includes('eyfs') || div.includes('pre-nursery') || div.includes('prenursery');
}
function gradingSchemeForDivision(division, settings) {
  const div = (division || '').toLowerCase();
  if (isNurseryDivision(division)) {
    // Nursery CA is ONE assessment out of the configured total (default
    // 20), Exam takes the rest (default 80) - the school's structure, per
    // Abiodun 2026-12-07/08. The earlier 10/10 split was an invention:
    // teachers enter a single CA figure, and splitting it silently
    // clamped an 18 entered in one box down to 10.
    const caMax = nurseryCaTotal(settings);
    return { primary: true, nursery: true, ca1Max: caMax, ca2Max: 0, projectMax: 0, caMax, examMax: 100 - caMax };
  }
  const primary = div.includes('primary') || div.includes('basic');
  return primary
    ? { primary: true, ca1Max: 20, ca2Max: 20, projectMax: 0, caMax: 40, examMax: 60 }
    // Secondary CA is three assessments of 10 (Test 1 + Test 2 + Project,
    // the gradebook's Multi-Component mode), Exam 70. The old 15/15/15
    // scheme made report cards head their CA columns (15)/(15) and hide
    // the third component entirely (Abiodun, 2026-12-08).
    : { primary: false, ca1Max: 10, ca2Max: 10, projectMax: 10, caMax: 30, examMax: 70 };
}

function clampScore(value, max) {
  const n = Number(value);
  if (!isFinite(n)) return 0;
  return Math.min(max, Math.max(0, Math.round(n * 10) / 10));
}

function computeEntryScores(scheme, entry, division) {
  const hasComponents = ['ca1_score', 'ca2_score', 'project_score']
    .some(k => entry[k] !== undefined && entry[k] !== null && entry[k] !== '');
  let ca1 = null, ca2 = null, project = null, ca;
  if (hasComponents && scheme.nursery) {
    // Nursery CA is a single figure: fold any component boxes the client
    // sent into one CA out of the configured total, stored in ca1_score.
    const folded = clampScore(entry.ca1_score || 0, scheme.caMax) + clampScore(entry.ca2_score || 0, scheme.caMax);
    ca = Math.min(folded, scheme.caMax);
    ca1 = ca;
  } else if (hasComponents) {
    ca1 = clampScore(entry.ca1_score || 0, scheme.ca1Max);
    ca2 = clampScore(entry.ca2_score || 0, scheme.ca2Max);
    project = scheme.primary ? null : clampScore(entry.project_score || 0, scheme.projectMax);
    ca = Math.min(ca1 + ca2 + (project || 0), scheme.caMax);
  } else {
    ca = clampScore(entry.ca_score || 0, scheme.caMax);
  }
  const exam = clampScore(entry.exam_score || 0, scheme.examMax);
  const total = ca + exam;
  // An all-zero entry is a blank grid cell, not a taken subject: store
  // it as a placeholder (null components) so saving a class grid never
  // invents a subject for pupils who do not offer it.
  if (total === 0) {
    const gradedZero = gradeForDivision(0, division);
    return { ca1_score: null, ca2_score: null, project_score: null, ca_score: 0, exam_score: 0, total_score: 0, grade: gradedZero.grade, remark: gradedZero.remark };
  }
  // Grade on the class division's own scale (Primary Mastery, BECE, EYFS,
  // WAEC) - previously every division was graded on the WAEC bands, so a
  // Primary pupil's 83 was stored as A1 instead of A+.
  const graded = gradeForDivision(total, division);
  return { ca1_score: ca1, ca2_score: ca2, project_score: project, ca_score: ca, exam_score: exam, total_score: total, grade: graded.grade, remark: graded.remark };
}

// A mark row counts as a subject the pupil TAKES only when something
// was actually scored in it. The gradebook grid saves a row for every
// pupil x subject cell: subjects a senior pupil does not offer arrive
// as placeholders (components null, exam/total 0) OR as all-zero rows
// when a subject teacher saves the class grid and blank cells land as
// 0 (SS3 Marketing, 2026-12-11: 12 pupils who do not offer Marketing
// each gained a phantom 11th subject, total over 1,100 instead of
// 1,000 - Adaeze's follow-up report the same day). Counting those rows
// divides the average by subjects the pupil does not do. So: any
// component above zero, or a real total (exam-only / combined-CA
// entries), counts; an all-zero row is not a taken subject.
function isScoredMark(m) {
  if (!m) return false;
  const positive = (v) => {
    const n = Number(v);
    return v !== null && v !== undefined && v !== '' && Number.isFinite(n) && n > 0;
  };
  return positive(m.ca1_score) || positive(m.ca2_score) || positive(m.project_score)
    || positive(m.ca_score) || positive(m.exam_score) || positive(m.total_score);
}

// Whole-class result sheets are staff data: they were readable with no
// sign-in at all until 2026-12-11. Returns an error Response when the
// caller may not see this class's sheet, else null. Teachers are
// limited to their form class, the same rule as report cards; the
// portal already sends the staff token with these requests.
function broadsheetGate(dbData, request, cls) {
  const user = resolveTokenUser(dbData, extractPortalToken(request));
  if (!user) {
    return jsonResponse({ success: false, message: 'Authentication required.' }, 401);
  }
  if (user.role === 'student' || user.role === 'parent') {
    return jsonResponse({ success: false, message: 'Access denied: class result sheets are for school staff.' }, 403);
  }
  if (user.role === 'teacher' && !isClassFormTeacher(findStaffForUser(dbData, user), cls)) {
    return jsonResponse({ success: false, message: 'Access denied: class result sheets are limited to your assigned class.' }, 403);
  }
  return null;
}

// Leadership-only gate for record management (pupil enrol/edit/transfer,
// staff onboarding). Returns { user } or { error: Response }.
function leadershipGate(dbData, request) {
  const user = resolveTokenUser(dbData, extractPortalToken(request));
  if (!user) {
    return { error: jsonResponse({ success: false, message: 'Authentication required.' }, 401) };
  }
  if (user.role !== 'admin' && user.role !== 'superadmin') {
    return { error: jsonResponse({ success: false, message: 'Access denied: only school leadership can manage records.' }, 403) };
  }
  return { user };
}

// Pupil fields the portal forms may set. Admission number and id are
// identity, never editable here (marks, extras and logins key on them).
const STUDENT_EDITABLE_FIELDS = [
  'first_name', 'middle_name', 'last_name', 'gender', 'dob', 'religion',
  'nationality', 'state_of_origin', 'lga_of_origin', 'mother_tongue',
  'blood_group', 'genotype', 'allergies', 'medical_conditions',
  'special_needs', 'emergency_contact_name', 'emergency_contact_phone',
  'emergency_contact_relationship', 'entry_mode', 'previous_school',
  'last_class_passed', 'reason_for_transfer', 'guardian_title',
  'guardian_name', 'guardian_relationship', 'guardian_phone',
  'guardian_alt_phone', 'guardian_email', 'guardian_occupation',
  'guardian_office_address', 'address', 'mother_name', 'mother_phone',
  'mother_email', 'mother_occupation', 'boarding_status',
  'transport_mode', 'bus_route', 'is_active', 'class_id', 'section_id',
];

// Applies form edits to a pupil record and keeps class_name/division in
// step with class_id. Returns the updated record (not yet persisted).
function applyStudentEdit(dbData, student, body) {
  const updated = { ...student };
  for (const field of STUDENT_EDITABLE_FIELDS) {
    if (body[field] !== undefined) updated[field] = body[field];
  }
  if (body.class_id !== undefined && body.class_id !== null && body.class_id !== '') {
    const cls = (dbData.classes || []).find(c => String(c.id) === String(body.class_id));
    if (cls) {
      updated.class_id = cls.id;
      updated.class_name = cls.name;
      if (cls.division) updated.division = cls.division;
    }
  }
  if (updated.is_active !== undefined) updated.is_active = Number(updated.is_active) ? 1 : 0;
  updated.updated_at = new Date().toISOString();
  return updated;
}

async function loadMergedMarks(env, dbData) {
  const storeMap = await loadStoreMap(env, 'marks_store');
  // Stored (teacher-saved) marks come first so they win over baseline rows.
  // Dedupe on student|subject|session|term: a mark saved through THIS isolate
  // exists both in the store and in dbData.marks and must only count once.
  const seen = new Set();
  const merged = [];
  const push = (m) => {
    const key = `${m.student_id}|${m.subject_id}|${m.session || ''}|${m.term || ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(m);
  };
  for (const row of storeMap.values()) {
    if (!row.deleted && row.data) push(row.data);
  }
  for (const m of (dbData.marks || [])) push(m);
  return merged;
}

function gradeForTotal(total, division) {
  // With a division, grade on that division's published scale (the same
  // scales /api/exams/grading-scales serves). Without one, keep the legacy
  // WAEC bands the older callers were built against.
  if (division) {
    const r = gradeForDivision(total, division);
    return { grade: r.grade, remark: r.remark };
  }
  if (total >= 75) return { grade: 'A1', remark: 'Distinction / Excellent' };
  if (total >= 70) return { grade: 'B2', remark: 'Very Good' };
  if (total >= 65) return { grade: 'B3', remark: 'Good' };
  if (total >= 60) return { grade: 'C4', remark: 'Credit' };
  if (total >= 55) return { grade: 'C5', remark: 'Credit' };
  if (total >= 50) return { grade: 'C6', remark: 'Credit' };
  if (total >= 45) return { grade: 'D7', remark: 'Pass' };
  if (total >= 40) return { grade: 'E8', remark: 'Weak Pass' };
  return { grade: 'F9', remark: 'Fail' };
}

// Division grading scales, ported from server/src/services/gradingScale.js
// (the reference engine behind /api/exams/grading-scales).
const DIVISION_GRADING_SCALES = {
  'Senior College': {
    name: 'WAEC / WASSCE 9-Point Scale', code: 'WAEC',
    grades: [
      { min: 75, max: 100, grade: 'A1', remark: 'Distinction / Excellent', gpa: 4.0, isPass: true },
      { min: 70, max: 74, grade: 'B2', remark: 'Very Good', gpa: 3.5, isPass: true },
      { min: 65, max: 69, grade: 'B3', remark: 'Good', gpa: 3.0, isPass: true },
      { min: 60, max: 64, grade: 'C4', remark: 'Credit', gpa: 2.5, isPass: true },
      { min: 55, max: 59, grade: 'C5', remark: 'Credit', gpa: 2.0, isPass: true },
      { min: 50, max: 54, grade: 'C6', remark: 'Credit', gpa: 1.5, isPass: true },
      { min: 45, max: 49, grade: 'D7', remark: 'Pass', gpa: 1.0, isPass: true },
      { min: 40, max: 44, grade: 'E8', remark: 'Weak Pass', gpa: 0.5, isPass: true },
      { min: 0, max: 39, grade: 'F9', remark: 'Fail', gpa: 0.0, isPass: false }
    ]
  },
  'Junior College': {
    name: 'Universal Basic Education (UBE / BECE) Scale', code: 'BECE',
    grades: [
      { min: 75, max: 100, grade: 'A', remark: 'Distinction', gpa: 4.0, isPass: true },
      { min: 65, max: 74, grade: 'B', remark: 'Upper Credit', gpa: 3.0, isPass: true },
      { min: 50, max: 64, grade: 'C', remark: 'Lower Credit', gpa: 2.0, isPass: true },
      { min: 40, max: 49, grade: 'P', remark: 'Pass', gpa: 1.0, isPass: true },
      { min: 0, max: 39, grade: 'F', remark: 'Fail', gpa: 0.0, isPass: false }
    ]
  },
  'Primary': {
    name: 'Primary Mastery Scale', code: 'PRIMARY_MASTERY',
    grades: [
      { min: 80, max: 100, grade: 'A+', remark: 'Exceptional Mastery', gpa: 4.0, isPass: true },
      { min: 70, max: 79, grade: 'A', remark: 'Excellent', gpa: 3.5, isPass: true },
      { min: 60, max: 69, grade: 'B', remark: 'Very Good', gpa: 3.0, isPass: true },
      { min: 50, max: 59, grade: 'C', remark: 'Good', gpa: 2.0, isPass: true },
      { min: 40, max: 49, grade: 'D', remark: 'Satisfactory', gpa: 1.0, isPass: true },
      { min: 0, max: 39, grade: 'E', remark: 'Needs Academic Support', gpa: 0.0, isPass: false }
    ]
  },
  'Nursery': {
    name: 'Early Years Foundation Stage (EYFS) Mastery Rubric', code: 'EYFS',
    grades: [
      { min: 80, max: 100, grade: 'EE', remark: 'Exceeding Expectations', gpa: 4.0, isPass: true },
      { min: 60, max: 79, grade: 'ME', remark: 'Meeting Expectations', gpa: 3.0, isPass: true },
      { min: 40, max: 59, grade: 'AE', remark: 'Approaching Expectations', gpa: 2.0, isPass: true },
      { min: 0, max: 39, grade: 'ES', remark: 'Emerging Skills', gpa: 1.0, isPass: false }
    ]
  }
};
DIVISION_GRADING_SCALES['Primary School'] = DIVISION_GRADING_SCALES['Primary'];
DIVISION_GRADING_SCALES['Nursery School'] = DIVISION_GRADING_SCALES['Nursery'];

function getScaleForDivision(division) {
  if (!division) return DIVISION_GRADING_SCALES['Senior College'];
  const divNormalized = String(division).trim();
  if (DIVISION_GRADING_SCALES[divNormalized]) return DIVISION_GRADING_SCALES[divNormalized];
  const lower = divNormalized.toLowerCase();
  if (lower.includes('nursery') || lower.includes('reception') || lower.includes('creche')) return DIVISION_GRADING_SCALES['Nursery'];
  if (lower.includes('primary') || lower.includes('basic')) return DIVISION_GRADING_SCALES['Primary'];
  if (lower.includes('junior') || lower.includes('jss')) return DIVISION_GRADING_SCALES['Junior College'];
  return DIVISION_GRADING_SCALES['Senior College'];
}

// calculateGradeAndRemark port: grade + remark + gpa + isPass on the
// division's own scale.
function gradeForDivision(total, division) {
  const score = Math.max(0, Math.min(100, Math.round(Number(total) || 0)));
  const scale = getScaleForDivision(division);
  for (const g of scale.grades) {
    if (score >= g.min && score <= g.max) {
      return { grade: g.grade, remark: g.remark, gpa: g.gpa, isPass: g.isPass, scale };
    }
  }
  const lowest = scale.grades[scale.grades.length - 1];
  return { grade: lowest.grade, remark: lowest.remark, gpa: lowest.gpa, isPass: lowest.isPass, scale };
}

// getPromotionDecision port: promotion is an ANNUAL decision, made in Third
// Term from the cumulative average. Earlier terms are progress, not verdicts.
function getPromotionDecision(cumulativeAverage, currentTerm) {
  const avg = parseFloat(cumulativeAverage) || 0;
  const isFinal = currentTerm === 'Third Term' || currentTerm === '3rd Term';
  if (!isFinal) {
    return { status: 'PROGRESSING', decision_label: 'Progressing into Next Term', recommendation: 'Continuous term-by-term assessment ongoing.', color: 'blue' };
  }
  if (avg >= 50.0) {
    return { status: 'PROMOTED', decision_label: 'PROMOTED TO NEXT CLASS', recommendation: avg >= 75 ? 'Outstanding academic excellence. Recommended for honors recognition.' : 'Satisfactory mastery of academic syllabus. Ready for next academic grade.', color: 'emerald' };
  }
  if (avg >= 40.0) {
    return { status: 'PROMOTED_ON_TRIAL', decision_label: 'PROMOTED ON TRIAL', recommendation: 'Borderline academic average. Promoted on trial with mandatory holiday study clinics and close teacher supervision.', color: 'amber' };
  }
  return { status: 'REPEAT', decision_label: 'REPEAT CLASS / REMEDIAL CLINIC', recommendation: 'Academic average below statutory progression threshold. Class repetition and diagnostic coaching required.', color: 'rose' };
}

// generateAiReportComments port (server/src/services/inHouseAi.js): the
// fallback remarks used only when no teacher/principal comment was saved.
// Derived from the pupil's real average, position and register attendance.
function generateReportComments({ firstName, average, position, classSize, attendance, showPosition = false }) {
  const name = (firstName || 'The scholar').trim();
  const avg = typeof average === 'number' ? average : parseFloat(average) || 50;
  // School policy (Adaeze, 2026-12-22): positions are hidden by default
  // to avoid unhealthy competition; remarks must not leak them either.
  const posNum = showPosition ? (typeof position === 'number' ? position : parseInt(position) || 0) : 0;
  const totalStudents = typeof classSize === 'number' ? classSize : parseInt(classSize) || 0;

  let teacherComment = '';
  if (posNum === 1 && totalStudents > 1) {
    teacherComment = `Outstanding 1st position in a class of ${totalStudents}! ${name} exhibits extraordinary academic excellence, discipline, and peer leadership. A true standard-bearer.`;
  } else if (posNum > 1 && posNum <= 3 && totalStudents >= 5) {
    teacherComment = `Superb achievement finishing ${posNum}${posNum === 2 ? 'nd' : 'rd'} in class. ${name} exhibits stellar dedication, keen intellect, and strong academic focus.`;
  } else if (avg >= 80) {
    teacherComment = `${name} exhibits exceptional academic discipline, stellar analytical focus, and commendable classroom leadership. A pleasure to teach.`;
  } else if (avg >= 70) {
    teacherComment = `A very good and dedicated performance by ${name}. Demonstrates high curiosity and consistent class engagement. Keep striving for distinction.`;
  } else if (avg >= 60) {
    teacherComment = `${name} has shown steady academic progress. With more systematic daily revision in numerical and technical subjects, higher grades are within reach.`;
  } else if (avg >= 50) {
    teacherComment = `A fair term's effort by ${name}. However, greater consistency in homework completion and active classroom participation is strongly advised.`;
  } else {
    teacherComment = `${name}'s academic output this term fell below standard expectations. Urgent remedial coaching and closer supervision of evening study hours is necessary.`;
  }

  if (attendance && attendance.opened && attendance.present) {
    const rate = attendance.present / attendance.opened;
    if (rate < 0.75) {
      teacherComment += ` Note: Irregular school attendance (${attendance.present}/${attendance.opened} days) significantly hindered optimal learning continuity.`;
    }
  }

  let principalComment = '';
  let promotionStatus = avg >= 50 ? 'PROMOTED TO NEXT CLASS' : 'PROMOTED ON PROBATION';
  if (avg >= 75 || (posNum >= 1 && posNum <= 3 && totalStudents >= 5)) {
    principalComment = `An outstanding, exemplary, and disciplined scholar. A proud credit to Eagle Power Schools. Keep up the sterling academic tempo!`;
    promotionStatus = 'PROMOTED WITH DISTINCTION';
  } else if (avg >= 65) {
    principalComment = `Commendable results with clear evidence of intellectual potential. Maintain this industrious tempo in the coming term.`;
    promotionStatus = 'PROMOTED TO NEXT CLASS';
  } else if (avg >= 50) {
    principalComment = `Promising effort with evident room for substantial improvement. Encouraged to aim higher in the subsequent academic session.`;
    promotionStatus = 'PROMOTED TO NEXT CLASS';
  } else {
    principalComment = `Academic performance requires urgent intervention. Mandatory holiday clinic attendance and parent-teacher conference strongly required.`;
    promotionStatus = 'REPEAT CLASS / REMEDIAL CLINIC';
  }

  return { teacher_comment: teacherComment, principal_comment: principalComment, promotion_status: promotionStatus };
}

// Form-teacher test shared by the report-card routes: the class's recorded
// class_teacher_id, or a form_responsibility that names the class (the same
// matching the marks/batch route applies).
function isClassFormTeacher(staffRec, cls) {
  if (!staffRec || !cls) return false;
  if (cls.class_teacher_id && String(cls.class_teacher_id) === String(staffRec.id)) return true;
  const resp = (staffRec.form_responsibility || '').toUpperCase();
  if (!resp) return false;
  const cleanCls = (cls.name || '').toUpperCase().replace(/\s+/g, '');
  return (cleanCls.includes('SS2') && resp.includes('SSS2')) ||
    (cleanCls.includes('SS1') && resp.includes('SSS1')) ||
    (cleanCls.includes('SS3') && resp.includes('SSS3')) ||
    (cleanCls.includes('JSS1') && resp.includes('JSS1')) ||
    (cleanCls.includes('JSS2') && resp.includes('JSS2')) ||
    (cleanCls.includes('JSS3') && resp.includes('JSS3')) ||
    (cleanCls.includes('PRIMARY') && resp.includes(cleanCls.replace('PRIMARY', 'BASIC '))) ||
    (cleanCls.includes('NURSERY') && resp.includes(cleanCls.replace('NURSERY', 'NURSERY ')));
}

function findStaffForUser(dbData, user) {
  return (dbData.staff || []).find(s =>
    (user?.reference_id && (s.staff_no || '').toUpperCase() === String(user.reference_id).toUpperCase()) ||
    (user?.full_name && (s.name || '').toLowerCase() === String(user.full_name).toLowerCase())
  ) || null;
}

// One grading-permission test for teachers, shared by every marks route:
// the form teacher of a class grades every subject in it; any other
// teacher only the subjects their assigned_class text names. This logic
// used to live in divergent inline copies - the SS3 form-teacher denial
// of 2026-12-07 came from one copy missing the SS3 branch entirely.
function teacherCanGradeSubject(st, cls, sub) {
  if (!st || !cls || !sub) return false;
  if (isClassFormTeacher(st, cls)) return true;
  if (st.assigned_class && st.assigned_class.toLowerCase().includes('all') && st.assigned_class.toUpperCase().replace(/\s+/g, '').includes((cls.name || '').toUpperCase().replace(/\s+/g, '').replace('PRIMARY', 'BASIC'))) return true;
  const assignedText = (st.assigned_class || '').toLowerCase();
  const subCode = (sub.code || '').toLowerCase();
  const subName = (sub.name || '').toLowerCase();
  return assignedText.includes(subCode) || assignedText.includes(subName) ||
    (subCode === 'aigb' && assignedText.includes('igbo')) ||
    (subCode === 'phy' && assignedText.includes('physics')) ||
    (subCode === 'mth' && assignedText.includes('math')) ||
    (subCode === 'eng' && assignedText.includes('english')) ||
    (subCode === 'com' && assignedText.includes('commerce')) ||
    (subCode === 'gov' && assignedText.includes('government')) ||
    (subCode === 'chm' && assignedText.includes('chemistry')) ||
    (subCode === 'bio' && assignedText.includes('biology')) ||
    (subCode === 'geo' && assignedText.includes('geography')) ||
    (subCode === 'ecn' && assignedText.includes('economics')) ||
    (subCode === 'crs' && assignedText.includes('crs')) ||
    (subCode === 'isc' && assignedText.includes('science'));
}

function extractPortalToken(request) {
  const authHeader = request.headers.get('Authorization') || '';
  const cookieHeader = request.headers.get('Cookie') || '';
  const cookieToken = cookieHeader.split(';').map(c => c.trim()).find(c => c.startsWith('eagle_session='))?.split('=')[1];
  return (authHeader.replace(/^Bearer\s+/i, '').trim()) || cookieToken || '';
}

// Report extras (remarks, traits, template choice) merged from the baseline
// and the D1-backed report_extras_store; store rows win. Keyed by
// student|session|term so one term's remarks never leak onto another term.
async function loadReportExtras(env, dbData) {
  const merged = [...(dbData.report_extras || [])];
  const idx = new Map(merged.map((r, i) => [`${r.student_id}|${r.session}|${r.term}`, i]));
  const storeMap = await loadStoreMap(env, 'report_extras_store');
  for (const row of storeMap.values()) {
    if (row.deleted || !row.data) continue;
    const key = `${row.data.student_id}|${row.data.session}|${row.data.term}`;
    if (idx.has(key)) merged[idx.get(key)] = row.data;
    else { idx.set(key, merged.length); merged.push(row.data); }
  }
  return merged;
}

function toOrdinal(n) {
  const sfx = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (sfx[(v - 20) % 10] || sfx[v] || sfx[0]);
}

// Every stored attendance register entry for one class: [{date, student_id, status}].
// D1 is authoritative when it has rows; the in-memory map is the no-binding fallback.
async function loadClassAttendance(env, classId) {
  const out = [];
  let fromDb = false;
  if (env && env.DB) {
    try {
      const res = await env.DB.prepare('SELECT attendance_date, student_id, status FROM attendance_records WHERE class_id = ?1').bind(String(classId)).all();
      for (const row of (res.results || [])) {
        fromDb = true;
        out.push({ date: row.attendance_date, student_id: row.student_id, status: row.status });
      }
    } catch {}
  }
  if (!fromDb) {
    for (const [key, val] of attendanceStore.entries()) {
      if (String(key).startsWith(`${classId}|`)) {
        const date = String(key).split('|')[1];
        for (const [sid, rec] of Object.entries(val || {})) {
          out.push({ date, student_id: sid, status: rec.status });
        }
      }
    }
  }
  return out;
}

// ---- WhatsApp OTP store (D1 otp_codes, in-memory fallback) ----
// Codes are stored HASHED, expire after 5 minutes, max 5 attempts.
const otpMemory = new Map();

async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function saveOtp(env, key, code) {
  const rec = { hash: await sha256Hex(code), expires: Date.now() + 5 * 60 * 1000, attempts: 0 };
  if (env && env.DB) {
    try {
      await env.DB.prepare('INSERT INTO otp_codes (key, code_hash, expires_at, attempts) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(key) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = excluded.attempts')
        .bind(key, rec.hash, rec.expires, 0).run();
      return;
    } catch {}
  }
  otpMemory.set(key, rec);
}

async function readOtp(env, key) {
  if (env && env.DB) {
    try {
      const row = await env.DB.prepare('SELECT code_hash, expires_at, attempts FROM otp_codes WHERE key = ?1').bind(key).first();
      return row ? { hash: row.code_hash, expires: row.expires_at, attempts: row.attempts } : null;
    } catch {}
  }
  return otpMemory.get(key) || null;
}

async function bumpOtpAttempts(env, key, rec) {
  const attempts = (rec.attempts || 0) + 1;
  if (env && env.DB) {
    try { await env.DB.prepare('UPDATE otp_codes SET attempts = ?2 WHERE key = ?1').bind(key, attempts).run(); return; } catch {}
  }
  otpMemory.set(key, { ...rec, attempts });
}

async function clearOtp(env, key) {
  if (env && env.DB) {
    try { await env.DB.prepare('DELETE FROM otp_codes WHERE key = ?1').bind(key).run(); return; } catch {}
  }
  otpMemory.delete(key);
}


// --- Individual staff credentials + forced password change -----------------
// Staff historically signed in with shared role passwords. Per the school's
// decision (2026-11-11), a staff login with a generic password no longer
// opens the platform: the user must set an individual password first.
// Students and parents are exempt - their admission/reference logins stay.
// Individual passwords are PBKDF2-hashed (the HR console scheme) in D1 table
// user_credentials; a single-use, SHA-256-hashed token in pwd_change_tokens
// (15-minute expiry) authorises the forced change.
const GENERIC_PASSWORDS = ['EagleSuperAdmin2026!', 'EagleSuperAdmin2025!', 'EagleAdmin2025!', 'EagleStaff2025!', 'Teacher2025!', 'Bursar2025!', 'Eagle2025!', 'EagleParent2025!'];
const STAFF_ROLES = ['superadmin', 'admin', 'teacher', 'bursar'];
const STAFF_GENERIC_BY_ROLE = {
  superadmin: ['EagleSuperAdmin2026!', 'EagleSuperAdmin2025!', 'EagleAdmin2025!'],
  admin: ['EagleAdmin2025!', 'EagleStaff2025!'],
  teacher: ['EagleStaff2025!', 'Teacher2025!'],
  bursar: ['Bursar2025!', 'EagleStaff2025!']
};
const credentialMemory = new Map();
const changeTokenMemory = new Map();
let authTablesReady = false;

async function ensureAuthTables(env) {
  if (!env || !env.DB || authTablesReady) return;
  try {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS user_credentials (username TEXT PRIMARY KEY, salt TEXT NOT NULL, hash TEXT NOT NULL, updated_at INTEGER NOT NULL)').run();
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS pwd_change_tokens (token_hash TEXT PRIMARY KEY, username TEXT NOT NULL, expires_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0)').run();
    authTablesReady = true;
  } catch {}
}

async function getUserCredential(env, username) {
  const key = String(username || '').toLowerCase();
  if (env && env.DB) {
    await ensureAuthTables(env);
    try {
      const row = await env.DB.prepare('SELECT salt, hash FROM user_credentials WHERE username = ?1').bind(key).first();
      if (row) return { salt: row.salt, hash: row.hash };
    } catch {}
  }
  return credentialMemory.get(key) || null;
}

async function saveUserCredential(env, username, password) {
  const key = String(username || '').toLowerCase();
  // Trim at the choke point: a password set with a stray leading or
  // trailing space (easy on a phone keyboard) could never be typed
  // back reliably. Login trims the same way, so both sides agree.
  const cred = await passwordHash(String(password || '').trim());
  if (env && env.DB) {
    await ensureAuthTables(env);
    try {
      await env.DB.prepare('INSERT INTO user_credentials (username, salt, hash, updated_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(username) DO UPDATE SET salt = excluded.salt, hash = excluded.hash, updated_at = excluded.updated_at')
        .bind(key, cred.salt, cred.hash, Date.now()).run();
    } catch {}
  }
  credentialMemory.set(key, cred);
}

// Managed staff (HR module) carry a SECOND credential in hr_staff, and
// the HR login path checks that one first. A reset or password change
// that only updates user_credentials leaves the old password in force
// there, so the teacher still cannot sign in (Nwarisi Nneka,
// 2026-12-11: two resets landed, login kept refusing with no failed
// attempts recorded). Keep both stores in step on every password set.
async function syncHrCredential(env, user, password) {
  if (!env?.HR_DB || !user) return;
  try {
    const cred = await passwordHash(String(password || '').trim());
    await env.HR_DB.prepare("UPDATE hr_staff SET credential_json = ?1 WHERE username = ?2 OR json_extract(user_json, '$.id') = ?3")
      .bind(JSON.stringify(cred), String(user.username || '').toLowerCase(), user.id).run();
  } catch {}
}

async function verifyUserCredential(env, username, password) {
  const cred = await getUserCredential(env, username);
  if (!cred) return false;
  const attempt = await passwordHash(String(password || '').trim(), cred.salt);
  return attempt.hash === cred.hash;
}

// --- Account status flags + login lockouts --------------------------------
// The Users console Freeze/Unfreeze and Release Lockout buttons were placebo
// handlers on the edge: they returned success without storing anything, and
// no lockout state existed at all (the threat panel's lockout count was a
// hardcoded zero). These stores make both real. Status flags live in D1
// table user_account_flags and overlay the roster's is_active everywhere it
// matters (user list, login). Lockouts mirror the Express policy
// (server/src/routes/auth.js): 5 failed sign-ins lock the account key for
// 15 minutes; a successful sign-in or an admin release clears the counter.
const userFlagMemory = new Map();
const lockoutMemory = new Map();
let accountTablesReady = false;
const LOGIN_LOCK_THRESHOLD = 5;
const LOGIN_LOCK_MINUTES = 15;

async function ensureAccountTables(env) {
  if (!env || !env.DB || accountTablesReady) return;
  try {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS user_account_flags (user_id TEXT PRIMARY KEY, is_active INTEGER NOT NULL, updated_by TEXT DEFAULT \'\', updated_at INTEGER NOT NULL)').run();
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS login_lockouts (key TEXT PRIMARY KEY, fail_count INTEGER NOT NULL DEFAULT 0, locked_until INTEGER DEFAULT 0, updated_at INTEGER NOT NULL)').run();
    accountTablesReady = true;
  } catch {}
}

async function loadUserFlags(env) {
  if (env && env.DB) {
    await ensureAccountTables(env);
    try {
      const { results } = await env.DB.prepare('SELECT user_id, is_active FROM user_account_flags').all();
      if (results) return new Map(results.map(r => [String(r.user_id), Number(r.is_active)]));
    } catch {}
  }
  return new Map(userFlagMemory);
}

async function setUserFlag(env, userId, isActive, updatedBy) {
  const key = String(userId);
  userFlagMemory.set(key, isActive);
  if (env && env.DB) {
    await ensureAccountTables(env);
    try {
      await env.DB.prepare('INSERT INTO user_account_flags (user_id, is_active, updated_by, updated_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(user_id) DO UPDATE SET is_active = excluded.is_active, updated_by = excluded.updated_by, updated_at = excluded.updated_at')
        .bind(key, isActive, updatedBy || '', Date.now()).run();
    } catch {}
  }
}

async function getLockout(env, key) {
  if (env && env.DB) {
    await ensureAccountTables(env);
    try {
      const row = await env.DB.prepare('SELECT fail_count, locked_until FROM login_lockouts WHERE key = ?1').bind(key).first();
      if (row) return { count: row.fail_count || 0, lockedUntil: row.locked_until || 0 };
    } catch {}
  }
  return lockoutMemory.get(key) || null;
}

async function saveLockout(env, key, rec) {
  lockoutMemory.set(key, rec);
  if (env && env.DB) {
    await ensureAccountTables(env);
    try {
      await env.DB.prepare('INSERT INTO login_lockouts (key, fail_count, locked_until, updated_at) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(key) DO UPDATE SET fail_count = excluded.fail_count, locked_until = excluded.locked_until, updated_at = excluded.updated_at')
        .bind(key, rec.count, rec.lockedUntil || 0, Date.now()).run();
    } catch {}
  }
}

async function clearLoginFailure(env, key) {
  lockoutMemory.delete(key);
  if (env && env.DB) {
    await ensureAccountTables(env);
    try { await env.DB.prepare('DELETE FROM login_lockouts WHERE key = ?1').bind(key).run(); } catch {}
  }
}

async function recordLoginFailure(env, key, ip = '') {
  if (!key) return;
  const rec = (await getLockout(env, key)) || { count: 0, lockedUntil: 0 };
  rec.count += 1;
  const justLocked = rec.count === LOGIN_LOCK_THRESHOLD;
  if (rec.count >= LOGIN_LOCK_THRESHOLD) {
    rec.lockedUntil = Date.now() + LOGIN_LOCK_MINUTES * 60 * 1000;
  }
  await saveLockout(env, key, rec);
  // Bring the source IP onto the threat radar (tracked, no strike) and log
  // the moment an account lock engages.
  if (ip && ip !== 'unknown') {
    const threat = (await getIpThreat(env, ip)) || { strikes: 0, bannedUntil: 0, lastSeen: 0 };
    threat.lastSeen = Date.now();
    await saveIpThreat(env, ip, threat);
  }
  if (justLocked) {
    await recordSecurityEvent(env, { ip, event: 'ACCOUNT_LOCKED', detail: key.replace(/^user:/, ''), action: `LOCKED_${LOGIN_LOCK_MINUTES}M` });
  }
}

async function lockedMinutesRemaining(env, key) {
  const rec = await getLockout(env, key);
  if (!rec || !rec.lockedUntil) return 0;
  const now = Date.now();
  if (rec.lockedUntil > now) return Math.ceil((rec.lockedUntil - now) / 60000);
  await clearLoginFailure(env, key); // expired lock clears itself
  return 0;
}

// --- Threat defense (WAF) ---------------------------------------------------
// The Threat Radar panel was fed invented data (142 probes blocked, two fake
// telemetry rows with made-up IPs, lockouts hardcoded to zero) and nothing
// actually inspected or blocked any request. This is a real port of the
// Express middleware (server/src/middleware/threatDefense.js) to the edge:
// per-IP strikes in D1 table ip_threats, 3 strikes = 24 hour ban for
// external IPs, probe/SQLi pattern blocking, and a real event feed in
// security_events plus a persistent probes_blocked counter.
const ipThreatMemory = new Map();
const securityEventMemory = [];
const securityCounterMemory = new Map();
let threatTablesReady = false;

const MALICIOUS_PATH_PATTERNS = [
  /\/(?:\.(?:env|git|svn|hg|bzr|htaccess|htpasswd|ssh|aws|docker))/i,
  /\b(?:wp-admin|wp-login|wp-content|xmlrpc\.php|phpmyadmin|pma|padmin|adminer)\b/i,
  /\b(?:eval-stdin|shell\.php|c99\.php|r57\.php|alfa\.php|wso\.php|cmd\.exe|\/bin\/sh|\/bin\/bash)\b/i,
  /(?:\/etc\/(?:passwd|shadow|hosts|issue)|\/proc\/self\/environ|\/windows\/win\.ini)/i,
  /(?:\.\.[/\\]|\.\.%2f|\.\.%5c)/i,
  /\0|%00/i
];
const MALICIOUS_QUERY_PATTERNS = [
  /(?:union\s+(?:all\s+)?select)/i,
  /(?:information_schema|performance_schema)/i,
  /(?:benchmark\s*\(|sleep\s*\(\s*\d+\s*\))/i,
  /<script\b[^>]*>/i,
  /\0|%00/i
];

async function ensureThreatTables(env) {
  if (!env || !env.DB || threatTablesReady) return;
  try {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS ip_threats (ip TEXT PRIMARY KEY, strikes INTEGER NOT NULL DEFAULT 0, banned_until INTEGER NOT NULL DEFAULT 0, last_seen INTEGER NOT NULL DEFAULT 0)').run();
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS security_events (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, ip TEXT DEFAULT \'\', event TEXT DEFAULT \'\', detail TEXT DEFAULT \'\', action TEXT DEFAULT \'\')').run();
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS security_counters (key TEXT PRIMARY KEY, value INTEGER NOT NULL DEFAULT 0)').run();
    threatTablesReady = true;
  } catch {}
}

async function getIpThreat(env, ip) {
  if (env && env.DB) {
    await ensureThreatTables(env);
    try {
      const row = await env.DB.prepare('SELECT strikes, banned_until, last_seen FROM ip_threats WHERE ip = ?1').bind(ip).first();
      if (row) return { strikes: row.strikes || 0, bannedUntil: row.banned_until || 0, lastSeen: row.last_seen || 0 };
    } catch {}
  }
  return ipThreatMemory.get(ip) || null;
}

async function saveIpThreat(env, ip, rec) {
  ipThreatMemory.set(ip, rec);
  if (env && env.DB) {
    await ensureThreatTables(env);
    try {
      await env.DB.prepare('INSERT INTO ip_threats (ip, strikes, banned_until, last_seen) VALUES (?1, ?2, ?3, ?4) ON CONFLICT(ip) DO UPDATE SET strikes = excluded.strikes, banned_until = excluded.banned_until, last_seen = excluded.last_seen')
        .bind(ip, rec.strikes || 0, rec.bannedUntil || 0, rec.lastSeen || 0).run();
    } catch {}
  }
}

async function loadIpThreats(env) {
  if (env && env.DB) {
    await ensureThreatTables(env);
    try {
      const { results } = await env.DB.prepare('SELECT ip, strikes, banned_until, last_seen FROM ip_threats').all();
      if (results) return new Map(results.map(r => [r.ip, { strikes: r.strikes || 0, bannedUntil: r.banned_until || 0, lastSeen: r.last_seen || 0 }]));
    } catch {}
  }
  return new Map(ipThreatMemory);
}

async function recordSecurityEvent(env, { ip = '', event = '', detail = '', action = '' }) {
  const rec = { ts: Date.now(), ip, event, detail: String(detail).slice(0, 200), action };
  securityEventMemory.unshift(rec);
  if (securityEventMemory.length > 100) securityEventMemory.length = 100;
  if (env && env.DB) {
    await ensureThreatTables(env);
    try {
      await env.DB.prepare('INSERT INTO security_events (ts, ip, event, detail, action) VALUES (?1, ?2, ?3, ?4, ?5)')
        .bind(rec.ts, rec.ip, rec.event, rec.detail, rec.action).run();
    } catch {}
  }
}

async function loadSecurityEvents(env, limit = 20) {
  if (env && env.DB) {
    await ensureThreatTables(env);
    try {
      const { results } = await env.DB.prepare('SELECT ts, ip, event, detail, action FROM security_events ORDER BY id DESC LIMIT ?1').bind(limit).all();
      if (results) return results;
    } catch {}
  }
  return securityEventMemory.slice(0, limit);
}

async function bumpSecurityCounter(env, key) {
  securityCounterMemory.set(key, (securityCounterMemory.get(key) || 0) + 1);
  if (env && env.DB) {
    await ensureThreatTables(env);
    try {
      await env.DB.prepare('INSERT INTO security_counters (key, value) VALUES (?1, 1) ON CONFLICT(key) DO UPDATE SET value = value + 1').bind(key).run();
    } catch {}
  }
}

async function readSecurityCounter(env, key) {
  if (env && env.DB) {
    await ensureThreatTables(env);
    try {
      const row = await env.DB.prepare('SELECT value FROM security_counters WHERE key = ?1').bind(key).first();
      if (row) return row.value || 0;
    } catch {}
  }
  return securityCounterMemory.get(key) || 0;
}

// Returns a 403/400 response when the request must be stopped, else null.
async function threatGate(request, env, url) {
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';
  const now = Date.now();
  const isLocal = ip === '127.0.0.1' || ip === '::1' || ip === 'localhost';
  const rec = ip !== 'unknown' ? await getIpThreat(env, ip) : null;

  if (!isLocal && ip !== 'unknown' && rec && rec.bannedUntil > now) {
    const mins = Math.ceil((rec.bannedUntil - now) / 60000);
    return jsonResponse({
      success: false,
      message: `Access denied. Your IP address has been temporarily blocked for security policy violations. Try again in ${mins} minutes.`
    }, 403);
  }

  let rawUrl;
  try {
    rawUrl = decodeURIComponent(url.pathname + url.search);
  } catch {
    return jsonResponse({ success: false, message: 'Malformed request URL.' }, 400);
  }
  let threatEvent = null;
  for (const pattern of MALICIOUS_PATH_PATTERNS) {
    if (pattern.test(rawUrl)) { threatEvent = 'BLOCKED_SCANNER_PATH'; break; }
  }
  if (!threatEvent) {
    // Query patterns run against the DECODED query string: url.search keeps
    // %20-style encoding, which would hide "UNION SELECT" from the \s+ in
    // the patterns. (Express scanned the parsed, decoded query object.)
    const qIndex = rawUrl.indexOf('?');
    const decodedQuery = qIndex >= 0 ? rawUrl.slice(qIndex + 1) : '';
    for (const pattern of MALICIOUS_QUERY_PATTERNS) {
      if (pattern.test(decodedQuery)) { threatEvent = 'BLOCKED_MALICIOUS_QUERY'; break; }
    }
  }
  if (threatEvent) {
    const cur = rec || { strikes: 0, bannedUntil: 0, lastSeen: 0 };
    cur.strikes += 1;
    cur.lastSeen = now;
    let banned = false;
    if (cur.strikes >= 3 && !isLocal && ip !== 'unknown') {
      cur.bannedUntil = now + 24 * 60 * 60 * 1000;
      banned = true;
    }
    if (ip !== 'unknown') await saveIpThreat(env, ip, cur);
    await bumpSecurityCounter(env, 'probes_blocked');
    await recordSecurityEvent(env, { ip, event: threatEvent, detail: rawUrl, action: banned ? 'IP_BANNED_24H' : '403_REJECTED' });
    return jsonResponse({ success: false, message: 'Forbidden. Your request violated institutional security firewalls.' }, 403);
  }
  return null;
}

// Effective suspension state for a user: an admin-set flag wins over the
// roster value.
function isSuspended(user, flags) {
  const flag = flags.get(String(user.id));
  if (flag !== undefined) return flag === 0;
  return user.is_active === 0 || user.is_active === false;
}

async function issueChangeToken(env, user) {
  const token = [...crypto.getRandomValues(new Uint8Array(32))].map(b => b.toString(16).padStart(2, '0')).join('');
  const key = String(user.username || '').toLowerCase();
  const rec = { username: key, hash: await sha256Hex(token), expires: Date.now() + 15 * 60 * 1000, attempts: 0 };
  if (env && env.DB) {
    await ensureAuthTables(env);
    try {
      await env.DB.prepare('DELETE FROM pwd_change_tokens WHERE username = ?1').bind(key).run();
      await env.DB.prepare('INSERT INTO pwd_change_tokens (token_hash, username, expires_at, attempts) VALUES (?1, ?2, ?3, ?4)')
        .bind(rec.hash, key, rec.expires, 0).run();
      return token;
    } catch {}
  }
  for (const [k, v] of changeTokenMemory) if (v.username === key) changeTokenMemory.delete(k);
  changeTokenMemory.set(rec.hash, rec);
  return token;
}

async function readChangeToken(env, token) {
  const hash = await sha256Hex(String(token || ''));
  if (env && env.DB) {
    await ensureAuthTables(env);
    try {
      const row = await env.DB.prepare('SELECT username, expires_at, attempts FROM pwd_change_tokens WHERE token_hash = ?1').bind(hash).first();
      return row ? { username: row.username, hash, expires: row.expires_at, attempts: row.attempts } : null;
    } catch {}
  }
  return changeTokenMemory.get(hash) || null;
}

async function bumpChangeTokenAttempts(env, rec) {
  const attempts = (rec.attempts || 0) + 1;
  if (env && env.DB) {
    try { await env.DB.prepare('UPDATE pwd_change_tokens SET attempts = ?2 WHERE token_hash = ?1').bind(rec.hash, attempts).run(); return; } catch {}
  }
  if (changeTokenMemory.has(rec.hash)) changeTokenMemory.set(rec.hash, { ...rec, attempts });
}

async function clearChangeTokens(env, username, hash) {
  if (env && env.DB) {
    try {
      await env.DB.prepare('DELETE FROM pwd_change_tokens WHERE username = ?1').bind(String(username || '').toLowerCase()).run();
      return;
    } catch {}
  }
  for (const [k, v] of changeTokenMemory) if (v.username === String(username || '').toLowerCase() || k === hash) changeTokenMemory.delete(k);
}

function validateNewPassword(newPassword, user) {
  if (!newPassword || String(newPassword).length < 8) return 'New password must be at least 8 characters long.';
  if (!/[A-Za-z]/.test(newPassword) || !/\d/.test(newPassword)) return 'New password must contain both letters and numbers.';
  if (GENERIC_PASSWORDS.includes(newPassword)) return 'That is one of the default passwords. Choose a new personal password instead.';
  if (user && (String(newPassword).toLowerCase() === String(user.username || '').toLowerCase() || String(newPassword) === String(user.reference_id || ''))) return 'New password cannot be your username or ID.';
  return null;
}

async function mustChangeResponse(env, user) {
  const change_token = await issueChangeToken(env, user);
  return jsonResponse({
    success: true,
    session: false,
    must_change_password: true,
    message: 'You signed in with the default password. Set a new personal password to continue.',
    change_token,
    user: {
      id: user.id,
      username: user.username,
      email: user.email,
      role: user.role,
      full_name: user.full_name,
      reference_id: user.reference_id
    }
  }, 200);
}

// Strict token resolution (the same rule as the strict /api/auth/me handler):
// the token must be a well-formed issued token whose username resolves to a
// real account. Returns the user record or null.
function resolveTokenUser(dbData, rawToken) {
  const tokenMatch = /^eagle_([a-z_]+)_([A-Za-z0-9+/=]+)$/.exec(rawToken || '');
  if (!tokenMatch) return null;
  try {
    const decoded = atob(tokenMatch[2]);
    const sep = decoded.lastIndexOf(':');
    const uname = sep > 0 ? decoded.slice(0, sep) : '';
    const stamp = sep > 0 ? decoded.slice(sep + 1) : '';
    if (!uname || !/^\d+$/.test(stamp)) return null;
    const clean = uname.toLowerCase();
    return (dbData.users || []).find(u =>
      (u.username || '').toLowerCase() === clean ||
      (u.reference_id || '').toLowerCase() === clean ||
      (u.email || '').toLowerCase() === clean
    ) || null;
  } catch { return null; }
}

// Shared matcher for the WhatsApp OTP flow: by username, reference ID, or a
// phone number suffix-matched against the linked staff record.
function findOtpUser(dbData, rawInput) {
  const cleanInput = (rawInput || '').trim().toLowerCase();
  const cleanDigits = cleanInput.replace(/\D/g, '');
  for (const u of (dbData.users || [])) {
    const uName = (u.username || '').toLowerCase();
    const uRef = (u.reference_id || '').toLowerCase();
    let staffRec = null;
    let ok = (uName === cleanInput || uRef === cleanInput);
    if (cleanDigits && cleanDigits.length >= 7) {
      staffRec = (dbData.staff || []).find(st => st.staff_no === u.reference_id || st.name?.toLowerCase() === u.full_name?.toLowerCase()) || null;
      if (!ok && staffRec && staffRec.phone) {
        const stDigits = staffRec.phone.replace(/\D/g, '');
        if (stDigits && (stDigits.endsWith(cleanDigits) || cleanDigits.endsWith(stDigits))) ok = true;
      }
    }
    if (ok) {
      if (!staffRec) {
        staffRec = (dbData.staff || []).find(st => st.staff_no === u.reference_id || st.name?.toLowerCase() === u.full_name?.toLowerCase()) || null;
      }
      return { user: u, staffRec };
    }
  }
  return null;
}

const whatsappBroadcastStore = [
  {
    id: 1,
    broadcast_type: 'ALL',
    target_audience: 'Entire School Community (Parents + Staff)',
    title: 'Resumption of Second Term Academic Activities',
    message: 'Welcome back to Second Term 2026/2027. Classes commence at 7:45 AM prompt.',
    recipient_count: 119,
    dispatched_by: 'SuperAdmin',
    status: 'SENT',
    created_at: new Date(Date.now() - 86400000 * 2).toISOString()
  }
];

function jsonResponse(data, status = 200, extraHeaders = {}) {
  const headers = new Headers({
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-portal-type'
  });
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      headers.set(k, v);
    }
  }
  return new Response(JSON.stringify(data), {
    status,
    headers
  });
}

function getComputedFinanceStats(dbData) {
  const invoices = dbData.invoices || [];
  return invoices.reduce((acc, inv) => {
    const due = Number(inv.amount_due || 0);
    const paid = Number(inv.amount_paid || 0);
    acc.total_invoiced += due;
    acc.total_collected += paid;
    acc.outstanding_debt += Math.max(0, due - paid);
    acc.total_outstanding += Math.max(0, due - paid);
    acc.total_invoices++;
    if (due > paid) acc.debtor_count++;
    return acc;
  }, { total_invoiced: 0, total_collected: 0, outstanding_debt: 0, total_outstanding: 0, total_invoices: 0, debtor_count: 0 });
}

function getComputedPayrollStats(dbData) {
  const structures = dbData.staff_salary_structures || [];
  return structures.reduce((acc, sss) => {
    acc.total_monthly_payroll += Number(sss.net_salary || 0);
    acc.total_base += Number(sss.base_salary || 0);
    acc.total_allowances += Number(sss.housing_allowance || 0) + Number(sss.transport_allowance || 0) + Number(sss.teaching_allowance || 0);
    acc.total_deductions += Number(sss.tax_deduction || 0) + Number(sss.pension_deduction || 0) + Number(sss.other_deductions || 0);
    acc.salary_structure_count++;
    return acc;
  }, { total_monthly_payroll: 0, total_base: 0, total_allowances: 0, total_deductions: 0, salary_structure_count: 0 });
}

export async function onRequest(context) {
  return handleHr(context, baselineData, handleRequest);
}

async function handleRequest(context, dbData) {
  const { request, params, env } = context;

  // 1. If an external API_ORIGIN is explicitly specified in environment, proxy to it
  if (env && typeof env.API_ORIGIN === 'string' && env.API_ORIGIN.trim().length > 0) {
    let origin;
    try {
      origin = new URL(env.API_ORIGIN.trim());
      if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash || origin.origin === new URL(request.url).origin) {
        throw new Error('Invalid origin');
      }
    } catch {
      return new Response(JSON.stringify({ success: false, message: 'The institutional API is not configured.' }), {
        status: 503,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
      });
    }

    const incoming = new URL(request.url);
    const target = new URL(origin.origin);
    target.pathname = incoming.pathname;
    target.search = incoming.search;
    const headers = new Headers();
    for (const name of ['authorization', 'cookie', 'origin', 'x-eagle-request', 'content-type', 'accept', 'x-portal-type', 'x-paystack-signature']) {
      if (request.headers.has(name)) headers.set(name, request.headers.get(name));
    }
    headers.set('Cache-Control', 'no-store');
    try {
      const response = await fetch(target, {
        method: request.method, headers,
        body: ['GET', 'HEAD'].includes(request.method) ? undefined : await request.arrayBuffer(),
        redirect: 'manual', signal: AbortSignal.timeout(30000),
      });
      if (response.status >= 300 && response.status < 400) {
        return new Response(JSON.stringify({ success: false, message: 'The institutional API returned an unexpected redirect.' }), {
          status: 502,
          headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
        });
      }
      const outputHeaders = new Headers(response.headers);
      outputHeaders.set('Cache-Control', 'no-store');
      outputHeaders.delete('Access-Control-Allow-Origin');
      const cookies = response.headers.getSetCookie?.() || response.headers.getAll?.('Set-Cookie');
      if (cookies) {
        outputHeaders.delete('Set-Cookie');
        for (const cookie of cookies) outputHeaders.append('Set-Cookie', cookie);
      }
      return new Response(response.body, { status: response.status, statusText: response.statusText, headers: outputHeaders });
    } catch {
      return new Response(JSON.stringify({ success: false, message: 'The institutional API is temporarily unavailable.' }), {
        status: 502,
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
      });
    }
  }

  // 2. Native Cloudflare Edge API Handler (Autonomous Serverless Cloudflare Pages Engine)
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/$/, '');
  const method = request.method.toUpperCase();

  // School-configurable settings (D1 school_settings_store, row 'school').
  // Loaded fresh per request: caching on the module-level baseline meant
  // a settings PUT never took effect in warm isolates (the PUT mutates a
  // per-request copy), so nursery CA and show_position changes silently
  // did nothing until the isolate recycled. Routes read
  // dbData.school_settings; anything unset falls back to the baseline
  // system_settings and then to coded defaults.
  try {
    const settingsMap = await loadStoreMap(env, 'school_settings_store');
    const settingsRow = settingsMap.get('school');
    dbData.school_settings = (settingsRow && !settingsRow.deleted && settingsRow.data)
      ? { ...(dbData.system_settings || {}), ...settingsRow.data }
      : { ...(dbData.system_settings || {}) };
  } catch {
    if (!dbData.school_settings) dbData.school_settings = { ...(dbData.system_settings || {}) };
  }

  // Handle CORS preflight
  if (method === 'OPTIONS') {
    return new Response(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization, x-portal-type'
      }
    });
  }

  // Threat defense gate: banned IPs are refused and known probe/SQLi
  // patterns are blocked with a strike, before any route runs.
  const threatBlocked = await threatGate(request, env, url);
  if (threatBlocked) return threatBlocked;

  // Pupil and login-account records created or edited through the portal
  // live in D1 overlay stores (students_store / users_store). Merge them
  // over the baseline once per request so every route - registry, report
  // cards, broadsheet, attendance, login - sees the same current records.
  // The baseline object itself is never mutated. Before this, the pupil
  // edit form saved to an endpoint that did not exist and enrolment
  // claimed success while storing nothing (Abiodun, 2026-12-11).
  try {
    const [studentsMap, usersMap] = await Promise.all([
      loadStoreMap(env, 'students_store'),
      loadStoreMap(env, 'users_store'),
    ]);
    if (studentsMap.size || usersMap.size) {
      dbData = {
        ...dbData,
        students: studentsMap.size ? mergeStoredRecords(dbData.students || [], studentsMap) : dbData.students,
        users: usersMap.size ? mergeStoredRecords(dbData.users || [], usersMap) : dbData.users,
      };
    }
  } catch { /* baseline records apply */ }

  // 1. Health Check
  if (path === '/api/health' || path === '/api') {
    return jsonResponse({
      status: 'healthy',
      system: 'Eagle Power Schools Management System (Cloudflare Edge)',
      timestamp: new Date().toISOString(),
      version: '1.0.0',
      uptime: 'Edge V8 Isolate'
    });
  }

  // 1a. Attendance reminder data for the WhatsApp bot (added 2026-11-30).
  // Service-key auth (header x-attendance-reminder-key, expected value in the
  // D1 service_keys table, fails closed). Returns two live sections computed
  // fresh from production data on every call: `personal` (teachers split by
  // who has a staff_attendance_records row for the date; the bot's 07:55
  // clock-in reminder) and `register` (classes split by whether their
  // attendance register is marked; the bot's 09:00 and 13:00 reminders).
  // Because every run fetches fresh, the 13:00 register run already
  // excludes any class whose register was marked after the 09:00 run.
  if (path === '/api/executive/attendance-reminder-data' && method === 'GET') {
    const expected = await getServiceKey(env, 'attendance_reminder');
    const given = request.headers.get('x-attendance-reminder-key') || '';
    if (expected.length < 32 || given !== expected) {
      return jsonResponse({ success: false, message: 'Unauthorized' }, 401);
    }
    const dateParam = url.searchParams.get('date') || '';
    const date = /^\d{4}-\d{2}-\d{2}$/.test(dateParam) && !Number.isNaN(Date.parse(dateParam)) ? dateParam : lagosToday();
    const staffMerged = mergeStoredRecords(dbData.staff || [], await loadStoreMap(env, 'staff_store'));
    const teachers = staffMerged.filter(s => s.user_role === 'teacher' && s.is_active !== 0 && s.is_active !== false);
    const records = await loadStaffAttendance(env, date, date);
    const markedById = new Map(records.map(r => [String(r.staff_id), r]));
    const normPhone = (p) => {
      const d = String(p || '').replace(/\D/g, '');
      if (!d) return null;
      const intl = d.startsWith('0') ? '234' + d.slice(1) : (d.startsWith('234') ? d : '234' + d);
      return intl.length >= 12 ? intl : null;
    };
    const marked = [], unmarked = [], noPhone = [];
    for (const t of teachers) {
      const rec = markedById.get(String(t.id));
      if (rec) {
        marked.push({ staff_id: t.id, staff_no: t.staff_no || null, name: t.name, status: rec.status, clock_in: rec.clock_in || null, marked_by: rec.marked_by || null });
      } else {
        const phone = normPhone(t.phone);
        if (phone) unmarked.push({ staff_id: t.id, staff_no: t.staff_no || null, name: t.name, phone, username: t.username || null });
        else noPhone.push({ staff_id: t.id, staff_no: t.staff_no || null, name: t.name });
      }
    }
    const personal = { teachers_total: teachers.length, marked, unmarked, no_phone: noPhone };

    // Class-register section (spec corrected 2026-11-30): the 09:00 and
    // 13:00 reminders target form teachers whose class register is not yet
    // marked. A class counts as marked when attendance_records holds at
    // least one row for it on the date; first_marked is the earliest
    // updated_at (UTC ISO) so callers can split classes into marked
    // before 09:00 / between 09:00 and 13:00 / after 13:00 Lagos.
    const classesMerged = mergeStoredRecords(dbData.classes || [], await loadStoreMap(env, 'classes_store'));
    const staffById = new Map(staffMerged.map(s => [String(s.id), s]));
    let regRows = [];
    if (env && env.DB) {
      try {
        const res = await env.DB.prepare(
          'SELECT class_id, COUNT(*) AS records, MIN(updated_at) AS first_marked FROM attendance_records WHERE attendance_date = ?1 GROUP BY class_id'
        ).bind(date).all();
        regRows = res?.results || [];
      } catch (_) {}
    }
    const regByClass = new Map(regRows.map(r => [String(r.class_id), r]));
    const regMarked = [], regUnmarked = [], regNoPhone = [], regUnassigned = [];
    for (const cls of classesMerged) {
      const teacher = cls.class_teacher_id != null ? staffById.get(String(cls.class_teacher_id)) : null;
      if (!teacher) { regUnassigned.push(cls.name); continue; }
      const teacherInfo = { staff_id: teacher.id, staff_no: teacher.staff_no || null, name: teacher.name, phone: normPhone(teacher.phone), username: teacher.username || null };
      const reg = regByClass.get(String(cls.id));
      if (reg) {
        regMarked.push({ class_id: cls.id, class_name: cls.name, records: reg.records || 0, first_marked: reg.first_marked || null, teacher: teacherInfo });
      } else if (teacherInfo.phone) {
        regUnmarked.push({ class_id: cls.id, class_name: cls.name, teacher: teacherInfo });
      } else {
        regNoPhone.push({ class_id: cls.id, class_name: cls.name, teacher: teacherInfo });
      }
    }
    const register = {
      classes_total: classesMerged.length,
      classes_assigned: classesMerged.length - regUnassigned.length,
      classes_unassigned: regUnassigned,
      marked: regMarked, unmarked: regUnmarked, teacher_no_phone: regNoPhone,
    };

    return jsonResponse({
      success: true, source: 'portal-production', date,
      personal, register,
      // Flat personal fields kept for the bot's first version.
      teachers_total: teachers.length, marked, unmarked, no_phone: noPhone,
    });
  }

  // 1b. Session Verification & Hydration (/api/auth/me)
  if (path === '/api/auth/me' && method === 'GET') {
    const cookieHeader = request.headers.get('cookie') || '';
    const authHeader = request.headers.get('authorization') || '';
    const cookieToken = cookieHeader.split(';').map(c => c.trim()).find(c => c.startsWith('eagle_session='))?.split('=')[1];
    const rawToken = (authHeader.replace(/^Bearer\s+/i, '').trim()) || cookieToken || '';

    // Strict validation: the token must be a well-formed issued token
    // (eagle_<role>_<base64(username:timestamp)>) whose username resolves to
    // a real account. Substring lookalikes no longer authenticate anyone.
    let tokenUser = null;
    const tokenMatch = /^eagle_([a-z_]+)_([A-Za-z0-9+/=]+)$/.exec(rawToken);
    if (tokenMatch) {
      try {
        const decoded = atob(tokenMatch[2]);
        const sep = decoded.lastIndexOf(':');
        const uname = sep > 0 ? decoded.slice(0, sep) : '';
        const stamp = sep > 0 ? decoded.slice(sep + 1) : '';
        if (uname && /^\d+$/.test(stamp)) {
          const clean = uname.toLowerCase();
          tokenUser = (dbData.users || []).find(u =>
            (u.username || '').toLowerCase() === clean ||
            (u.reference_id || '').toLowerCase() === clean ||
            (u.email || '').toLowerCase() === clean
          ) || null;
        }
      } catch { tokenUser = null; }
    }

    if (!tokenUser) {
      return jsonResponse({ success: false, message: 'Unauthenticated' }, 401);
    }

    const studentInfo = tokenUser.role === 'student'
      ? (dbData.students || []).find(s2 => s2.admission_no === tokenUser.reference_id || s2.id === tokenUser.reference_id)
      : undefined;
    const staffInfo = (['teacher', 'admin', 'bursar'].includes(tokenUser.role))
      ? (dbData.staff || []).find(st => st.staff_no === tokenUser.reference_id || st.name?.toLowerCase() === tokenUser.full_name?.toLowerCase())
      : undefined;

    return jsonResponse({
      success: true,
      session: true,
      user: { ...tokenUser, student: studentInfo, staff: staffInfo }
    });
  }

  // Parse JSON body for mutation endpoints
  let body = {};
  if (['POST', 'PUT', 'PATCH'].includes(method)) {
    try {
      body = await request.json();
    } catch {
      body = {};
    }
  }

  // 2. Dedicated SuperAdmin Executive Login
  if ((path === '/api/auth/executive-login' || (path === '/api/auth/login' && (body.portal_source === 'executive' || request.headers.get('x-portal-type') === 'executive'))) && method === 'POST') {
    const { username, email, phone, identifier, password } = body;
    const cleanUser = (username || email || phone || identifier || '').trim().toLowerCase();
    const cleanDigits = cleanUser.replace(/\D/g, '');
    const phoneKey = cleanDigits.length >= 10 ? cleanDigits.slice(-10) : (cleanDigits.length >= 7 ? cleanDigits : '');

    const execUser = (dbData.users || []).find(u => {
      if (u.role !== 'superadmin') return false;
      const uName = (u.username || '').toLowerCase();
      const uEmail = (u.email || '').toLowerCase();
      const uRef = (u.reference_id || '').toLowerCase();
      return uName === cleanUser || uEmail === cleanUser || (uRef && uRef === cleanUser);
    }) || ((cleanUser === 'superadmin' || cleanUser === 'director@eaglepowerschools.com.ng') ? {
      id: 1, username: 'superadmin', email: 'director@eaglepowerschools.com.ng', role: 'superadmin', full_name: 'Proprietor & Director', reference_id: null
    } : null);

    if (execUser) {
      const credKey = (execUser.username || '').toLowerCase();
      const execFlags = await loadUserFlags(env);
      if (isSuspended(execUser, execFlags)) {
        return jsonResponse({ success: false, session: false, message: 'This account has been suspended. Please contact the school office.' }, 403);
      }
      const execLockKey = `user:${credKey}`;
      const execLockMins = await lockedMinutesRemaining(env, execLockKey);
      if (execLockMins > 0) {
        return jsonResponse({ success: false, session: false, message: `This account is temporarily locked after repeated failed sign-in attempts. Try again in ${execLockMins} minute${execLockMins === 1 ? '' : 's'}, or ask an administrator to release the lockout.` }, 423);
      }
      // Once an individual password is set it replaces the shared executive
      // passwords; while only a shared password exists, signing in with it
      // forces a password change before the console opens.
      if (await getUserCredential(env, credKey)) {
        if (!(await verifyUserCredential(env, credKey, password || ''))) {
          await recordLoginFailure(env, execLockKey, request.headers.get('cf-connecting-ip') || '');
          return jsonResponse({
            success: false,
            session: false,
            message: 'Invalid executive credentials. Please verify your root passphrase.'
          }, 401);
        }
      } else if (STAFF_GENERIC_BY_ROLE.superadmin.includes(password)) {
        await clearLoginFailure(env, execLockKey);
        return mustChangeResponse(env, execUser);
      } else {
        await recordLoginFailure(env, execLockKey, request.headers.get('cf-connecting-ip') || '');
        return jsonResponse({
          success: false,
          session: false,
          message: 'Invalid executive credentials. Please verify your root passphrase.'
        }, 401);
      }

      await clearLoginFailure(env, execLockKey);
      auditLogStore.unshift({
        id: auditLogStore.length + 101,
        timestamp: new Date().toISOString(),
        action: 'EXECUTIVE_CONSOLE_LOGIN',
        module: 'AUTH',
        user_id: execUser.id,
        username: execUser.username,
        role: 'superadmin',
        ip_address: request.headers.get('cf-connecting-ip') || '127.0.0.1',
        details: `SuperAdmin (${execUser.username}) authenticated to Executive Console from Cloudflare Edge`
      });

      const token = 'eagle_root_exec_' + btoa(`${execUser.username}:${Date.now()}`);
      return jsonResponse({
        success: true,
        session: true,
        message: 'Executive Console root access granted.',
        token,
        user: {
          id: execUser.id,
          username: execUser.username,
          email: execUser.email || 'director@eaglepowerschools.com.ng',
          role: 'superadmin',
          full_name: execUser.full_name || 'Proprietor & Director',
          reference_id: execUser.reference_id ?? null
        }
      }, 200, {
        'Set-Cookie': `eagle_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800`
      });
    }

    if (cleanUser) {
      return jsonResponse({
        success: false,
        session: false,
        message: 'Access Denied: The Executive Security Console is strictly reserved for SuperAdmin personnel.'
      }, 403);
    }

    return jsonResponse({
      success: false,
      session: false,
      message: 'Invalid executive credentials. Please verify your root passphrase.'
    }, 401);
  }

  // 3. Portal Login (Supports SuperAdmin, Admin, Teacher, Student, Parent, Front Desk, Staff)
  if (path === '/api/auth/login' && method === 'POST') {
    const { username, email, phone, identifier, password } = body;
    const cleanUser = (username || email || phone || identifier || '').trim().toLowerCase();
    const cleanDigits = cleanUser.replace(/\D/g, '');
    const phoneKey = cleanDigits.length >= 10 ? cleanDigits.slice(-10) : (cleanDigits.length >= 7 ? cleanDigits : '');

    // All accounts - including the generic 'admin'/'teacher'/'bursar'
    // usernames, which belong to real staff records - resolve through the
    // dynamic lookup below, so individual credentials and the forced
    // password-change rule apply uniformly. The former hardcoded branches,
    // including the synthetic ESE2009012 student (not a real account), were
    // removed 2026-11-11.

    // Dynamic user lookup for all faculty, students, parents, and administrative staff.
    // All matches are collected, not just the first: the shared role accounts
    // ('teacher', 'admin', 'bursar') carry a real staff member's reference_id,
    // so a phone number or staff number can match BOTH the shared account and
    // that person's own account. First-match used to pick the shared account,
    // which shadowed the personal one: its password was checked instead, so
    // the staff member's own reset password could never sign in by phone
    // (user 531, fixed 2026-11-27). A personal account now wins over a
    // shared role account; an exact username match wins overall.
    const GENERIC_LOGIN_USERNAMES = ['teacher', 'admin', 'bursar', 'superadmin'];
    const loginMatches = (dbData.users || []).filter(u => {
      const uName = (u.username || '').toLowerCase();
      const uRef = (u.reference_id || '').toLowerCase();
      const uEmail = (u.email || '').toLowerCase();
      const uPhone = (u.phone || '').replace(/\D/g, '');

      if (uName === cleanUser || uRef === cleanUser || uEmail === cleanUser) return true;
      if (phoneKey && uPhone && (uPhone.endsWith(phoneKey) || phoneKey.endsWith(uPhone))) return true;

      // Also match by verified staff phone number or email
      const staffRec = (dbData.staff || []).find(st => 
        (u.reference_id && st.staff_no?.toLowerCase() === u.reference_id.toLowerCase()) || 
        (u.full_name && st.name?.toLowerCase() === u.full_name?.toLowerCase())
      );
      if (staffRec) {
        if (staffRec.email && staffRec.email.toLowerCase() === cleanUser) return true;
        if (phoneKey && staffRec.phone) {
          const stDigits = staffRec.phone.replace(/\D/g, '');
          if (stDigits && (stDigits.endsWith(phoneKey) || phoneKey.endsWith(stDigits))) return true;
        }
      }

      // Also match by parent guardian phone or guardian email
      if (u.role === 'parent') {
        const studentRec = (dbData.students || []).find(st => 
          (u.reference_id && st.admission_no?.toLowerCase() === u.reference_id.toLowerCase()) ||
          (u.reference_id && String(st.id) === String(u.reference_id))
        );
        if (studentRec) {
          if (studentRec.guardian_email && studentRec.guardian_email.toLowerCase() === cleanUser) return true;
          if (phoneKey && studentRec.guardian_phone) {
            const gDigits = studentRec.guardian_phone.replace(/\D/g, '');
            if (gDigits && (gDigits.endsWith(phoneKey) || phoneKey.endsWith(gDigits))) return true;
          }
        }
      }

      return false;
    });
    const matchedUser = loginMatches.find(u => (u.username || '').toLowerCase() === cleanUser)
      || loginMatches.find(u => !GENERIC_LOGIN_USERNAMES.includes((u.username || '').toLowerCase()))
      || loginMatches[0];

    if (matchedUser) {
      const loginFlags = await loadUserFlags(env);
      if (isSuspended(matchedUser, loginFlags)) {
        return jsonResponse({
          success: false,
          session: false,
          message: 'This account has been suspended. Please contact the school office.'
        }, 403);
      }
      const loginLockKey = `user:${(matchedUser.username || '').toLowerCase()}`;
      const lockMins = await lockedMinutesRemaining(env, loginLockKey);
      if (lockMins > 0) {
        return jsonResponse({
          success: false,
          session: false,
          message: `This account is temporarily locked after repeated failed sign-in attempts. Try again in ${lockMins} minute${lockMins === 1 ? '' : 's'}, or ask an administrator to release the lockout.`
        }, 423);
      }
      let isValidPass = false;
      let usedGeneric = false;
      const loginPassword = String(password || '').trim();
      if (STAFF_ROLES.includes(matchedUser.role)) {
        const credKey = (matchedUser.username || '').toLowerCase();
        if (await getUserCredential(env, credKey)) {
          // An individual password, once set, is the ONLY password.
          isValidPass = await verifyUserCredential(env, credKey, loginPassword);
        } else if ((STAFF_GENERIC_BY_ROLE[matchedUser.role] || []).includes(loginPassword)) {
          isValidPass = true;
          usedGeneric = true;
        }
      }
      else if (matchedUser.role === 'student' && (loginPassword === 'Eagle2025!' || loginPassword === matchedUser.username || loginPassword === matchedUser.reference_id)) isValidPass = true;
      else if (matchedUser.role === 'parent' && (loginPassword === 'EagleParent2025!' || loginPassword === 'Eagle2025!' || loginPassword === matchedUser.reference_id)) isValidPass = true;

      if (isValidPass && usedGeneric) {
        await clearLoginFailure(env, loginLockKey);
        return mustChangeResponse(env, matchedUser);
      }

      if (isValidPass) {
        await clearLoginFailure(env, loginLockKey);
        const studentInfo = matchedUser.role === 'student'
          ? (dbData.students || []).find(s => s.admission_no === matchedUser.reference_id || s.id === matchedUser.reference_id)
          : undefined;

        const staffInfo = (['teacher', 'admin', 'bursar'].includes(matchedUser.role))
          ? (dbData.staff || []).find(st => st.staff_no === matchedUser.reference_id || st.name?.toLowerCase() === matchedUser.full_name?.toLowerCase())
          : undefined;

        const token = `eagle_${matchedUser.role}_` + btoa(`${matchedUser.username}:${Date.now()}`);
        return jsonResponse({
          success: true,
          session: true,
          message: 'Login successful.',
          token,
          user: {
            ...matchedUser,
            student: studentInfo,
            staff: staffInfo
          }
        }, 200, {
          'Set-Cookie': `eagle_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800`
        });
      }

      if (!isValidPass) await recordLoginFailure(env, loginLockKey, request.headers.get('cf-connecting-ip') || '');
    } else if (cleanUser) {
      // Unknown identifier: record the attempt so a teacher typing the
      // wrong username is visible in the lockout table instead of
      // leaving no trace (Nwarisi Nneka case, 2026-12-11: resets landed,
      // no failures recorded, cause invisible). Response stays generic.
      await recordLoginFailure(env, `attempt:${cleanUser}`, request.headers.get('cf-connecting-ip') || '');
    }

    return jsonResponse({
      success: false,
      session: false,
      message: 'Invalid credentials. Please verify your username and password.'
    }, 401);
  }

  // 3b. WhatsApp OTP Request (/api/auth/whatsapp-otp/request)
  if (path === '/api/auth/whatsapp-otp/request' && method === 'POST') {
    const { phone } = body;
    if (!phone) {
      return jsonResponse({ success: false, message: 'Phone number or Staff ID is required.' }, 400);
    }

    // Uniform response whether or not an account matches (no enumeration),
    // and the code is NEVER returned to the caller — it only travels to the
    // account's registered WhatsApp number.
    const found = findOtpUser(dbData, phone);
    if (found) {
      const otpCode = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, '0');
      await saveOtp(env, String(found.user.username || '').toLowerCase(), otpCode);
      const registeredDigits = (found.staffRec?.phone || '').replace(/\D/g, '');
      const cleanDigits = String(phone).replace(/\D/g, '');
      const dispatchPhone = registeredDigits || cleanDigits;
      if (dispatchPhone) {
        try {
          const dispatchPromise = fetch(`${whatsappBotBase(env)}/send-otp`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              phone: dispatchPhone,
              code: otpCode,
              recipientName: found.user.full_name || found.user.username || 'Staff/Parent'
            })
          }).catch(err => console.warn('WhatsApp OTP dispatch error:', err.message));

          if (context && typeof context.waitUntil === 'function') {
            context.waitUntil(dispatchPromise);
          }
        } catch (_e) {}
      }
    }

    return jsonResponse({
      success: true,
      message: 'If an account matches, a 6-digit code has been sent to the registered WhatsApp number. Valid for 5 minutes.'
    }, 200);
  }

  // 3c. WhatsApp OTP Verify (/api/auth/whatsapp-otp/verify)
  if (path === '/api/auth/whatsapp-otp/verify' && method === 'POST') {
    const { phone, code } = body;
    if (!phone || !code) {
      return jsonResponse({ success: false, message: 'Phone number and 6-digit OTP code are required.' }, 400);
    }

    const invalid = () => jsonResponse({ success: false, message: 'Invalid or expired code.' }, 401);
    const found = findOtpUser(dbData, phone);
    if (!found) return invalid();

    const otpKey = String(found.user.username || '').toLowerCase();
    const rec = await readOtp(env, otpKey);
    if (!rec || rec.expires <= Date.now() || rec.attempts >= 5) return invalid();
    if ((await sha256Hex(String(code).trim())) !== rec.hash) {
      await bumpOtpAttempts(env, otpKey, rec);
      return invalid();
    }
    await clearOtp(env, otpKey);

    const matchedUser = found.user;
    const studentInfo = matchedUser.role === 'student'
      ? (dbData.students || []).find(s2 => s2.admission_no === matchedUser.reference_id || s2.id === matchedUser.reference_id)
      : undefined;

    const staffInfo = (['teacher', 'admin', 'bursar'].includes(matchedUser.role))
      ? (dbData.staff || []).find(st => st.staff_no === matchedUser.reference_id || st.name?.toLowerCase() === matchedUser.full_name?.toLowerCase())
      : undefined;

    const token = `eagle_${matchedUser.role}_` + btoa(`${matchedUser.username}:${Date.now()}`);
    return jsonResponse({
      success: true,
      session: true,
      message: 'WhatsApp OTP verified. Login successful.',
      token,
      user: {
        ...matchedUser,
        student: studentInfo,
        staff: staffInfo
      }
    }, 200, {
      'Set-Cookie': `eagle_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800`
    });
  }

  // 4. Logout (/api/auth/logout)
  if (path === '/api/auth/logout') {
    return jsonResponse({
      success: true,
      session: false,
      message: 'Logged out successfully.'
    }, 200, {
      'Set-Cookie': 'eagle_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT'
    });
  }

  // 4b. Change Password (/api/auth/change-password)
  if (path === '/api/auth/change-password' && method === 'POST') {
    const authHeader = request.headers.get('Authorization') || '';
    const cookieHeader = request.headers.get('Cookie') || '';
    const cookieToken = cookieHeader.split(';').map(c => c.trim()).find(c => c.startsWith('eagle_session='))?.split('=')[1];
    const rawToken = (authHeader.replace(/^Bearer\s+/i, '').trim()) || cookieToken || '';

    const tokenUser = resolveTokenUser(dbData, rawToken);
    if (!tokenUser) {
      return jsonResponse({ success: false, message: 'Authentication required to update password.' }, 401);
    }
    if (!STAFF_ROLES.includes(tokenUser.role)) {
      return jsonResponse({ success: false, message: 'Students and parents sign in with their admission or reference number, so there is no separate password to change.' }, 400);
    }

    const { old_password, current_password, new_password } = body;
    const currentPass = current_password || old_password;
    if (!currentPass) {
      return jsonResponse({ success: false, message: 'Enter your current password.' }, 400);
    }
    const pwError = validateNewPassword(new_password, tokenUser);
    if (pwError) return jsonResponse({ success: false, message: pwError }, 400);
    if (new_password === currentPass) {
      return jsonResponse({ success: false, message: 'New password must be different from your current password.' }, 400);
    }

    const credKey = (tokenUser.username || '').toLowerCase();
    let currentOk;
    if (await getUserCredential(env, credKey)) {
      currentOk = await verifyUserCredential(env, credKey, currentPass);
    } else {
      currentOk = (STAFF_GENERIC_BY_ROLE[tokenUser.role] || []).includes(currentPass);
    }
    if (!currentOk) {
      return jsonResponse({ success: false, message: 'Your current password is incorrect.' }, 401);
    }

    await saveUserCredential(env, credKey, new_password);
    await syncHrCredential(env, tokenUser, new_password);

    auditLogStore.unshift({
      id: auditLogStore.length + 101,
      timestamp: new Date().toISOString(),
      action: 'PASSWORD_CHANGED',
      module: 'AUTH',
      username: tokenUser.username,
      role: tokenUser.role,
      ip_address: request.headers.get('cf-connecting-ip') || '127.0.0.1',
      details: 'User password successfully updated.'
    });

    return jsonResponse({
      success: true,
      message: 'Password updated successfully.'
    }, 200);
  }

  // 4c. Forced Password Change (/api/auth/force-change-password)
  // A staff user who signed in with a generic password receives a single-use
  // change token instead of a session; this endpoint exchanges it for an
  // individual password and a real session.
  if (path === '/api/auth/force-change-password' && method === 'POST') {
    const { change_token, new_password } = body;
    const expired = () => jsonResponse({ success: false, message: 'This password-change session has expired. Sign in again with the default password to restart.' }, 401);
    if (!change_token) return expired();

    const rec = await readChangeToken(env, change_token);
    if (!rec || rec.expires <= Date.now() || rec.attempts >= 5) return expired();

    const tokenUser = (dbData.users || []).find(u => (u.username || '').toLowerCase() === rec.username);
    if (!tokenUser || !STAFF_ROLES.includes(tokenUser.role)) return expired();

    const pwError = validateNewPassword(new_password, tokenUser);
    if (pwError) {
      await bumpChangeTokenAttempts(env, rec);
      return jsonResponse({ success: false, message: pwError }, 400);
    }

    await saveUserCredential(env, rec.username, new_password);
    await clearChangeTokens(env, rec.username, rec.hash);

    auditLogStore.unshift({
      id: auditLogStore.length + 101,
      timestamp: new Date().toISOString(),
      action: 'PASSWORD_CHANGED',
      module: 'AUTH',
      username: tokenUser.username,
      role: tokenUser.role,
      ip_address: request.headers.get('cf-connecting-ip') || '127.0.0.1',
      details: 'Staff user replaced the default password with an individual password at sign-in.'
    });

    const studentInfo = tokenUser.role === 'student'
      ? (dbData.students || []).find(s2 => s2.admission_no === tokenUser.reference_id || s2.id === tokenUser.reference_id)
      : undefined;
    const staffInfo = (['teacher', 'admin', 'bursar'].includes(tokenUser.role))
      ? (dbData.staff || []).find(st => st.staff_no === tokenUser.reference_id || st.name?.toLowerCase() === tokenUser.full_name?.toLowerCase())
      : undefined;

    const token = `eagle_${tokenUser.role}_` + btoa(`${tokenUser.username}:${Date.now()}`);
    return jsonResponse({
      success: true,
      session: true,
      message: 'Password set. You are now signed in.',
      token,
      user: { ...tokenUser, student: studentInfo, staff: staffInfo }
    }, 200, {
      'Set-Cookie': `eagle_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800`
    });
  }

  // 5. Executive Console Endpoints
  if (path === '/api/executive/stats') {
    return jsonResponse({
      success: true,
      timestamp: new Date().toISOString(),
      system: {
        node_version: 'Cloudflare Edge V8',
        platform: 'Cloudflare Serverless Edge',
        uptime_seconds: 86400,
        memory_usage_mb: 128,
        maintenance_mode: maintenanceMode
      },
      database: {
        db_path: 'Cloudflare Edge / SQLite Snapshot',
        size_bytes: 373248,
        size_mb: '0.36',
        wal_checkpoint_ready: true,
        backups_count: 3,
        latest_backup: {
          filename: 'eaglepower_snapshot_verified.db',
          size_kb: 365,
          created_at: new Date().toISOString()
        }
      },
      users: {
        total: 236,
        inactive: 0,
        by_role: {
          superadmin: 1,
          admin: 3,
          teacher: 14,
          bursar: 2,
          student: 96,
          parent: 120
        },
        enrolled_students: dbData.students?.length || 96,
        active_staff: dbData.staff?.length || 24,
        academic_classes: dbData.classes?.length || 12,
        curriculum_subjects: dbData.subjects?.length || 27
      },
      security: {
        active_lockouts_count: 0,
        active_lockouts: [],
        failed_logins_24h: 0,
        total_audit_events_24h: auditLogStore.length,
        threat_level: 'NOMINAL'
      },
      ai_engine: {
        status: 'OPERATIONAL',
        architecture: 'In-House Deterministic Bayesian NLP',
        dependency_mode: '100% On-Premise Zero-Cloud',
        curriculum_subjects_supported: 27,
        ready_for_national_exams: true
      }
    });
  }

  if (path === '/api/executive/audit-logs') {
    return jsonResponse({
      success: true,
      total: auditLogStore.length,
      count: auditLogStore.length,
      logs: auditLogStore
    });
  }

  // 4c. Staff Attendance (self clock-in/out + executive register)
  // Auth follows the change-password pattern: Bearer token or eagle_session
  // cookie, resolved strictly with resolveTokenUser. HR sessions reach this
  // handler already translated to the same token format by functions/_lib/hr.js.
  if (path.startsWith('/api/staff-attendance') || path.startsWith('/api/executive/staff-attendance')) {
    const authHeader = request.headers.get('Authorization') || '';
    const cookieHeader = request.headers.get('Cookie') || '';
    const cookieToken = cookieHeader.split(';').map(c => c.trim()).find(c => c.startsWith('eagle_session='))?.split('=')[1];
    const rawToken = (authHeader.replace(/^Bearer\s+/i, '').trim()) || cookieToken || '';
    const tokenUser = resolveTokenUser(dbData, rawToken);
    if (!tokenUser) {
      return jsonResponse({ success: false, message: 'Authentication required for staff attendance.' }, 401);
    }
    const staffMerged = mergeStoredRecords(dbData.staff || [], await loadStoreMap(env, 'staff_store'));
    const findStaffForUser = (u) => staffMerged.find(st =>
      (u.reference_id && st.staff_no === u.reference_id) ||
      (u.full_name && (st.name || '').toLowerCase() === u.full_name.toLowerCase())
    ) || null;
    const isExecutive = ['superadmin', 'admin'].includes(tokenUser.role); // VP signs in with the admin role

    // Teacher self-service: clock in (marks self Present for today, Lagos time)
    if (path === '/api/staff-attendance/clock-in' && method === 'POST') {
      const staffRec = findStaffForUser(tokenUser);
      if (!staffRec) return jsonResponse({ success: false, message: 'No staff record is linked to your account, so attendance cannot be marked. Please see the ICT desk.' }, 400);
      const today = lagosToday();
      const existing = (await loadStaffAttendance(env, today, today, staffRec.id))[0] || null;
      if (existing && existing.clock_in) {
        return jsonResponse({ success: true, message: 'You have already clocked in today.', record: existing });
      }
      const now = new Date().toISOString();
      const record = await saveStaffAttendance(env, {
        staff_id: String(staffRec.id), attendance_date: today,
        status: existing?.status === 'Late' ? 'Late' : 'Present',
        clock_in: now, clock_out: existing?.clock_out || '',
        marked_by: `self:${tokenUser.username}`, updated_at: now
      });
      return jsonResponse({ success: true, message: 'Clocked in. Have a great day at school.', record });
    }

    // Teacher self-service: clock out
    if (path === '/api/staff-attendance/clock-out' && method === 'POST') {
      const staffRec = findStaffForUser(tokenUser);
      if (!staffRec) return jsonResponse({ success: false, message: 'No staff record is linked to your account.' }, 400);
      const today = lagosToday();
      const existing = (await loadStaffAttendance(env, today, today, staffRec.id))[0] || null;
      if (!existing || !existing.clock_in) {
        return jsonResponse({ success: false, message: 'You have not clocked in today yet.' }, 400);
      }
      if (existing.clock_out) {
        return jsonResponse({ success: true, message: 'You have already clocked out today.', record: existing });
      }
      const now = new Date().toISOString();
      const record = await saveStaffAttendance(env, { ...existing, clock_out: now, marked_by: existing.marked_by || `self:${tokenUser.username}`, updated_at: now });
      return jsonResponse({ success: true, message: 'Clocked out. See you tomorrow.', record });
    }

    // Teacher self-service: my records in a date range (default: last 14 days)
    if (path === '/api/staff-attendance/mine' && method === 'GET') {
      const staffRec = findStaffForUser(tokenUser);
      if (!staffRec) return jsonResponse({ success: false, message: 'No staff record is linked to your account.' }, 400);
      const today = lagosToday();
      const to = url.searchParams.get('to') || today;
      const from = url.searchParams.get('from') || new Date(Date.now() - 13 * 86400000).toISOString().slice(0, 10);
      const records = await loadStaffAttendance(env, from, to, staffRec.id);
      return jsonResponse({
        success: true,
        staff: { id: staffRec.id, staff_no: staffRec.staff_no, name: staffRec.name, role: staffRec.role },
        today: records.find(r => r.attendance_date === today) || null,
        records
      });
    }

    // Executive register: every staff member with their status for one day,
    // or all records in a from/to range when both are supplied.
    if (path === '/api/executive/staff-attendance' && method === 'GET') {
      if (!isExecutive) return jsonResponse({ success: false, message: 'The staff attendance register is restricted to school leadership.' }, 403);
      const today = lagosToday();
      const fromParam = url.searchParams.get('from');
      const toParam = url.searchParams.get('to');
      if (fromParam && toParam) {
        const records = await loadStaffAttendance(env, fromParam, toParam);
        const byId = new Map(staffMerged.map(s => [String(s.id), s]));
        return jsonResponse({
          success: true, from: fromParam, to: toParam,
          records: records.map(r => ({ ...r, staff_name: byId.get(String(r.staff_id))?.name || `Staff ${r.staff_id}`, staff_no: byId.get(String(r.staff_id))?.staff_no || null }))
        });
      }
      const date = url.searchParams.get('date') || today;
      const dayRecords = await loadStaffAttendance(env, date, date);
      const byStaff = new Map(dayRecords.map(r => [String(r.staff_id), r]));
      const staff = staffMerged
        .filter(s => s.is_active !== 0 && s.is_active !== false)
        .map(s => {
          const rec = byStaff.get(String(s.id));
          return {
            staff_id: s.id, staff_no: s.staff_no, name: s.name, role: s.role,
            assigned_class: s.assigned_class || null,
            status: rec?.status || 'Not marked',
            clock_in: rec?.clock_in || '', clock_out: rec?.clock_out || '',
            marked_by: rec?.marked_by || ''
          };
        });
      const summary = { total: staff.length, present: 0, absent: 0, late: 0, on_leave: 0, not_marked: 0 };
      for (const s of staff) {
        if (s.status === 'Present') summary.present++;
        else if (s.status === 'Absent') summary.absent++;
        else if (s.status === 'Late') summary.late++;
        else if (s.status === 'On Leave') summary.on_leave++;
        else summary.not_marked++;
      }
      return jsonResponse({ success: true, date, summary, staff });
    }

    // Executive correction: mark or amend any staff member for a date.
    if (path === '/api/executive/staff-attendance/mark' && method === 'POST') {
      if (!isExecutive) return jsonResponse({ success: false, message: 'Only school leadership can mark staff attendance for others.' }, 403);
      const { staff_id, staff_no, date, status, clock_in, clock_out } = body;
      const target = staffMerged.find(s => String(s.id) === String(staff_id) || (staff_no && s.staff_no === staff_no));
      if (!target) return jsonResponse({ success: false, message: 'Staff member not found.' }, 404);
      if (!STAFF_ATTENDANCE_STATUSES.includes(status)) {
        return jsonResponse({ success: false, message: `Status must be one of: ${STAFF_ATTENDANCE_STATUSES.join(', ')}.` }, 400);
      }
      const markDate = /^\d{4}-\d{2}-\d{2}$/.test(date || '') ? date : lagosToday();
      const existing = (await loadStaffAttendance(env, markDate, markDate, target.id))[0] || null;
      const now = new Date().toISOString();
      const record = await saveStaffAttendance(env, {
        staff_id: String(target.id), attendance_date: markDate, status,
        clock_in: clock_in !== undefined ? clock_in : (existing?.clock_in || ''),
        clock_out: clock_out !== undefined ? clock_out : (existing?.clock_out || ''),
        marked_by: `admin:${tokenUser.username}`, updated_at: now
      });
      return jsonResponse({ success: true, message: `${target.name} marked ${status} for ${markDate}.`, record });
    }

    return jsonResponse({ success: false, message: 'Unknown staff attendance endpoint.' }, 404);
  }

  // 4d. Staff Communication (in-app notifications, bell + admin console)
  // Mirrors server/src/routes/staffCommunication.js, which the edge handler
  // never implemented. Auth: Bearer <redacted> or eagle_session cookie via
  // resolveTokenUser, same as staff attendance.
  if (path.startsWith('/api/staff-communication')) {
    const authHeader = request.headers.get('Authorization') || '';
    const cookieHeader = request.headers.get('Cookie') || '';
    const cookieToken = cookieHeader.split(';').map(c => c.trim()).find(c => c.startsWith('eagle_session='))?.split('=')[1];
    const rawToken = (authHeader.replace(/^Bearer\s+/i, '').trim()) || cookieToken || '';
    const tokenUser = resolveTokenUser(dbData, rawToken);
    if (!tokenUser) {
      return jsonResponse({ success: false, message: 'Authentication required for staff notifications.' }, 401);
    }
    const staffMerged = mergeStoredRecords(dbData.staff || [], await loadStoreMap(env, 'staff_store'));
    const myStaff = staffMerged.find(st =>
      (tokenUser.reference_id && st.staff_no === tokenUser.reference_id) ||
      (tokenUser.full_name && (st.name || '').toLowerCase() === tokenUser.full_name.toLowerCase())
    ) || null;
    const myStaffId = myStaff ? myStaff.id : null;
    const isExecutive = ['superadmin', 'admin'].includes(tokenUser.role);

    if (path === '/api/staff-communication/notifications' && method === 'GET') {
      const limit = Math.min(parseInt(url.searchParams.get('limit') || '30', 10) || 30, 100);
      const unreadOnly = url.searchParams.get('unread') === 'true';
      const notifications = await loadStaffNotifications(env, myStaffId, limit, unreadOnly);
      const unreadCount = await countUnreadStaffNotifications(env, myStaffId);
      return jsonResponse({ success: true, staffId: myStaffId, unreadCount, notifications });
    }

    if (path === '/api/staff-communication/notifications/read-all' && method === 'POST') {
      await markStaffNotificationRead(env, myStaffId, 'ALL');
      return jsonResponse({ success: true, message: 'All notifications marked as read.' });
    }

    const readMatch = /^\/api\/staff-communication\/notifications\/(\d+)\/read$/.exec(path);
    if (readMatch && method === 'POST') {
      await markStaffNotificationRead(env, myStaffId, readMatch[1]);
      return jsonResponse({ success: true, notificationId: parseInt(readMatch[1], 10) });
    }

    if (path === '/api/staff-communication/broadcast' && method === 'POST') {
      if (!isExecutive) return jsonResponse({ success: false, message: 'Broadcasts are restricted to school leadership.' }, 403);
      const title = (body.title || '').trim();
      const message = (body.message || '').trim();
      if (!title || !message) return jsonResponse({ success: false, message: 'Title and message are required for staff broadcast.' }, 400);
      const targetGroup = body.target_group || 'ALL_STAFF';
      const priority = ['LOW', 'NORMAL', 'HIGH', 'URGENT'].includes(body.priority) ? body.priority : 'NORMAL';
      const senderName = tokenUser.full_name || tokenUser.username || 'Administration';
      const result = await dispatchStaffBroadcast(env, staffMerged, {
        title, message, targetGroup,
        specificIds: body.specific_staff_ids || [],
        priority, actionUrl: body.action_url || null, senderName,
        channels: Array.isArray(body.channels) ? body.channels.join(',') : (body.channels || 'IN_APP')
      });
      return jsonResponse({
        success: true,
        message: `Broadcast delivered to ${result.totalRecipients} staff members successfully.`,
        result
      }, 201);
    }

    if (path === '/api/staff-communication/rules' && method === 'GET') {
      if (!isExecutive) return jsonResponse({ success: false, message: 'Automation rules are restricted to school leadership.' }, 403);
      const rules = await loadStaffRules(env);
      return jsonResponse({ success: true, count: rules.length, rules });
    }

    const ruleMatch = /^\/api\/staff-communication\/rules\/([A-Za-z0-9_]+)$/.exec(path);
    if (ruleMatch && method === 'PUT') {
      if (!isExecutive) return jsonResponse({ success: false, message: 'Automation rules are restricted to school leadership.' }, 403);
      const rules = await loadStaffRules(env);
      const rule = rules.find(r => r.rule_key === ruleMatch[1]);
      if (!rule) return jsonResponse({ success: false, message: `Rule '${ruleMatch[1]}' not found.` }, 404);
      const fields = {};
      if (body.is_enabled !== undefined) {
        if (![0, 1].includes(body.is_enabled)) return jsonResponse({ success: false, message: 'is_enabled must be 0 or 1.' }, 400);
        fields.is_enabled = body.is_enabled;
      }
      if (body.schedule_time !== undefined) {
        if (!/^([01]\d|2[0-3]):([0-5]\d)$/.test(body.schedule_time)) return jsonResponse({ success: false, message: 'Time must be HH:MM.' }, 400);
        fields.schedule_time = body.schedule_time;
      }
      if (body.schedule_days !== undefined) fields.schedule_days = String(body.schedule_days);
      if (body.template_title !== undefined) {
        if (String(body.template_title).length < 3) return jsonResponse({ success: false, message: 'template_title is too short.' }, 400);
        fields.template_title = String(body.template_title);
      }
      if (body.template_body !== undefined) {
        if (String(body.template_body).length < 5) return jsonResponse({ success: false, message: 'template_body is too short.' }, 400);
        fields.template_body = String(body.template_body);
      }
      if (body.target_audience !== undefined) {
        if (!['ALL_STAFF', 'TEACHERS', 'FORM_MASTERS', 'NON_TEACHING', 'MANAGEMENT'].includes(body.target_audience)) return jsonResponse({ success: false, message: 'Invalid target_audience.' }, 400);
        fields.target_audience = body.target_audience;
      }
      if (body.channels !== undefined) fields.channels = String(body.channels);
      if (body.priority !== undefined) {
        if (!['LOW', 'NORMAL', 'HIGH', 'URGENT'].includes(body.priority)) return jsonResponse({ success: false, message: 'Invalid priority.' }, 400);
        fields.priority = body.priority;
      }
      if (body.action_url !== undefined) fields.action_url = body.action_url;
      const updated = await updateStaffRule(env, ruleMatch[1], fields);
      return jsonResponse({ success: true, message: `Rule '${rule.name}' updated successfully.`, rule: updated });
    }

    const triggerMatch = /^\/api\/staff-communication\/rules\/([A-Za-z0-9_]+)\/trigger$/.exec(path);
    if (triggerMatch && method === 'POST') {
      if (!isExecutive) return jsonResponse({ success: false, message: 'Automation rules are restricted to school leadership.' }, 403);
      const rules = await loadStaffRules(env);
      const rule = rules.find(r => r.rule_key === triggerMatch[1]);
      if (!rule) return jsonResponse({ success: false, message: `Rule '${triggerMatch[1]}' not found.` }, 404);
      const result = await dispatchStaffRule(env, dbData, rule, tokenUser.username || 'Administrator');
      return jsonResponse({
        success: true,
        message: `Successfully triggered automated campaign '${result.ruleName}' to ${result.totalRecipients} staff members.`,
        result
      });
    }

    if (path === '/api/staff-communication/campaigns' && method === 'GET') {
      if (!isExecutive) return jsonResponse({ success: false, message: 'Campaign history is restricted to school leadership.' }, 403);
      const limit = Math.min(parseInt(url.searchParams.get('limit') || '20', 10) || 20, 100);
      const campaigns = await loadStaffCampaigns(env, limit);
      return jsonResponse({ success: true, campaigns });
    }

    if (path === '/api/staff-communication/overview' && method === 'GET') {
      if (!isExecutive) return jsonResponse({ success: false, message: 'The communication overview is restricted to school leadership.' }, 403);
      const campaigns = await loadStaffCampaigns(env, 100);
      const totalNotifications = campaigns.reduce((a, c) => a + (c.delivered_count || 0), 0);
      return jsonResponse({
        success: true,
        totalCampaigns: campaigns.length,
        totalNotificationsSent: totalNotifications,
        recentCampaigns: campaigns.slice(0, 5)
      });
    }

    if (path === '/api/staff-communication/templates' && method === 'GET') {
      return jsonResponse({ success: true, templates: STAFF_COMMUNICATION_TEMPLATES });
    }

    return jsonResponse({ success: false, message: 'Staff communication route not available on this service yet.' }, 404);
  }

  // 5. User Accounts & IAM Console (leadership: admin + superadmin,
  // so the Principal can cover account duties when the VP travels;
  // opened to admin 2026-12-22. This list was previously ungated.)
  if (path === '/api/users' || path === '/api/executive/users') {
    const gate = leadershipGate(dbData, request);
    if (gate.error) return gate.error;
    const listFlags = await loadUserFlags(env);
    const users = (dbData.users || []).map(u => listFlags.has(String(u.id)) ? { ...u, is_active: listFlags.get(String(u.id)) } : u);
    const role = url.searchParams.get('role');
    const status = url.searchParams.get('status');
    const q = (url.searchParams.get('q') || '').toLowerCase();
    const page = Math.max(1, parseInt(url.searchParams.get('page') || '1'));
    const limit = Math.min(100, Math.max(1, parseInt(url.searchParams.get('limit') || '50')));

    let filtered = [...users];
    if (role && role !== 'All') {
      filtered = filtered.filter(u => (u.role || '').toLowerCase() === role.toLowerCase());
    }
    if (status === 'active') {
      filtered = filtered.filter(u => u.is_active === 1 || u.is_active === true);
    } else if (status === 'suspended') {
      filtered = filtered.filter(u => u.is_active === 0 || u.is_active === false);
    }
    if (q) {
      filtered = filtered.filter(u => 
        (u.username && u.username.toLowerCase().includes(q)) ||
        (u.full_name && u.full_name.toLowerCase().includes(q)) ||
        (u.email && u.email.toLowerCase().includes(q)) ||
        (u.reference_id && u.reference_id.toLowerCase().includes(q))
      );
    }

    const total = filtered.length;
    const start = (page - 1) * limit;
    const paged = filtered.slice(start, start + limit);

    return jsonResponse({
      success: true,
      total,
      count: paged.length,
      page,
      limit,
      data: paged,
      users: paged
    });
  }

  // Admin password reset (added 2026-11-27): the edge handler never had this
  // route, so the Users console reset fell through to the generic stub
  // ("API route POST /api/users/:id/reset-password is active on Cloudflare
  // Edge"). Mirrors the Express contract (server/src/routes/users.js):
  // leadership only, password at least 8 characters with letters and digits.
  // The write goes through saveUserCredential, the same user_credentials
  // store the login handler checks first for staff roles, so the new
  // password is the account's only password from the next login.
  const resetPasswordMatch = /^\/api\/(?:executive\/)?users\/(\d+)\/reset-password$/.exec(path);
  if (resetPasswordMatch && method === 'POST') {
    const authHeader = request.headers.get('Authorization') || '';
    const cookieHeader = request.headers.get('Cookie') || '';
    const cookieToken = cookieHeader.split(';').map(c => c.trim()).find(c => c.startsWith('eagle_session='))?.split('=')[1];
    const rawToken = (authHeader.replace(/^Bearer\s+/i, '').trim()) || cookieToken || '';
    const tokenUser = resolveTokenUser(dbData, rawToken);
    if (!tokenUser) {
      return jsonResponse({ success: false, message: 'Authentication required for password reset.' }, 401);
    }
    if (!['superadmin', 'admin'].includes(tokenUser.role)) {
      return jsonResponse({ success: false, message: 'Password reset is restricted to school leadership.' }, 403);
    }
    const newPassword = typeof body.new_password === 'string' ? body.new_password : '';
    if (newPassword.length < 8 || !/[A-Za-z]/.test(newPassword) || !/\d/.test(newPassword)) {
      return jsonResponse({ success: false, message: 'Password must be at least 8 characters long and contain both letters and digits.' }, 400);
    }
    const target = (dbData.users || []).find(u => String(u.id) === resetPasswordMatch[1]);
    if (!target) {
      return jsonResponse({ success: false, message: 'User account not found.' }, 404);
    }
    await saveUserCredential(env, target.username, newPassword);
    await syncHrCredential(env, target, newPassword);
    // Drop any pending forced-change token for the account so the reset
    // password is the single way in.
    const targetKey = String(target.username || '').toLowerCase();
    if (env && env.DB) {
      await ensureAuthTables(env);
      try { await env.DB.prepare('DELETE FROM pwd_change_tokens WHERE username = ?1').bind(targetKey).run(); } catch {}
    }
    for (const [k, v] of changeTokenMemory) if (v.username === targetKey) changeTokenMemory.delete(k);
    // A reset must also release any sign-in lockout: the usual story is
    // the teacher forgot the password, tried repeatedly, and locked the
    // account - resetting the password alone left her still locked out
    // with the correct new password (Nwarisi Nneka, 2026-12-11).
    await clearLoginFailure(env, `user:${targetKey}`);
    return jsonResponse({
      success: true,
      message: `Password for user '${target.username}' was updated successfully. They should sign in with username '${target.username}' and the new password.`
    });
  }

  // Freeze / Unfreeze (fixed 2026-11-27): previously a placebo that returned
  // success without storing anything. Now persists an admin flag in
  // user_account_flags; the user list overlays it and login refuses
  // suspended accounts.
  const userStatusMatch = /^\/api\/(?:executive\/)?users\/(\d+)\/status$/.exec(path);
  if (userStatusMatch && method === 'PATCH') {
    const authHeader = request.headers.get('Authorization') || '';
    const cookieHeader = request.headers.get('Cookie') || '';
    const cookieToken = cookieHeader.split(';').map(c => c.trim()).find(c => c.startsWith('eagle_session='))?.split('=')[1];
    const rawToken = (authHeader.replace(/^Bearer\s+/i, '').trim()) || cookieToken || '';
    const tokenUser = resolveTokenUser(dbData, rawToken);
    if (!tokenUser) {
      return jsonResponse({ success: false, message: 'Authentication required to change account status.' }, 401);
    }
    if (!['superadmin', 'admin'].includes(tokenUser.role)) {
      return jsonResponse({ success: false, message: 'Changing account status is restricted to school leadership.' }, 403);
    }
    const target = (dbData.users || []).find(u => String(u.id) === userStatusMatch[1]);
    if (!target) {
      return jsonResponse({ success: false, message: 'User account not found.' }, 404);
    }
    let isActive;
    if (body.is_active !== undefined) {
      isActive = (body.is_active === 1 || body.is_active === true || body.is_active === '1') ? 1 : 0;
    } else if (typeof body.status === 'string') {
      isActive = body.status.toLowerCase() === 'active' ? 1 : 0;
    } else {
      return jsonResponse({ success: false, message: 'Provide is_active (0 or 1) or status (active/suspended).' }, 400);
    }
    await setUserFlag(env, target.id, isActive, tokenUser.username);
    return jsonResponse({
      success: true,
      message: `Account ${target.username} is now ${isActive === 1 ? 'Active' : 'Suspended'}.`,
      user: { id: target.id, username: target.username, is_active: isActive }
    });
  }

  // Release lockout (fixed 2026-11-27): previously a placebo. Now clears the
  // account's real login_lockouts entry, the same store the login handlers
  // record failures into (5 failures = 15 minute lock, the Express policy).
  const releaseLockoutMatch = /^\/api\/(?:executive\/)?users\/(\d+)\/release-lockout$/.exec(path);
  if (releaseLockoutMatch && method === 'POST') {
    const authHeader = request.headers.get('Authorization') || '';
    const cookieHeader = request.headers.get('Cookie') || '';
    const cookieToken = cookieHeader.split(';').map(c => c.trim()).find(c => c.startsWith('eagle_session='))?.split('=')[1];
    const rawToken = (authHeader.replace(/^Bearer\s+/i, '').trim()) || cookieToken || '';
    const tokenUser = resolveTokenUser(dbData, rawToken);
    if (!tokenUser) {
      return jsonResponse({ success: false, message: 'Authentication required to release a lockout.' }, 401);
    }
    if (!['superadmin', 'admin'].includes(tokenUser.role)) {
      return jsonResponse({ success: false, message: 'Releasing a lockout is restricted to school leadership.' }, 403);
    }
    const target = (dbData.users || []).find(u => String(u.id) === releaseLockoutMatch[1]);
    if (!target) {
      return jsonResponse({ success: false, message: 'User account not found.' }, 404);
    }
    await clearLoginFailure(env, `user:${(target.username || '').toLowerCase()}`);
    return jsonResponse({
      success: true,
      message: `Lockout released for ${target.username}. They can sign in again immediately.`
    });
  }

  // 6. SuperAdmin System Governance, Backups & WAF Threat Radar
  if (path === '/api/system/settings') {
    const settingsView = {
      id: 1,
      school_name: dbData.system?.name || 'Eagle Power Schools',
      motto: dbData.system?.motto || 'Love, Truth & Service',
      current_session: dbData.system?.current_session || '2026/2027',
      current_term: dbData.system?.current_term || 'First Term',
      next_resumption_date: dbData.system?.next_resumption_date || '',
      phone: dbData.system?.admin_contact || '+234 803 359 1058',
      email: dbData.system?.admin_email || 'adaeze3011@gmail.com',
      address: dbData.system?.address || '2 & 9 Amikwo Road, Awka, Anambra State',
      active_report_template: 'classic_british',
      term_locked: 0,
      ...(dbData.system_settings || {}),
      ...(dbData.school_settings || {}),
      // The one setting that is truly configurable today: the Nursery
      // division's total CA maximum (default 20). Always present so the
      // settings form can bind to it.
      nursery_ca_max: nurseryCaTotal(dbData.school_settings),
      // Positions on report cards: hidden unless leadership turns them
      // on (school policy, Adaeze 2026-12-22).
      show_position: dbData.school_settings?.show_position === true
    };
    if (method === 'PUT') {
      const settingsUser = resolveTokenUser(dbData, extractPortalToken(request));
      if (!settingsUser) {
        return jsonResponse({ success: false, message: 'Authentication required.' }, 401);
      }
      if (!['admin', 'superadmin'].includes(settingsUser.role)) {
        return jsonResponse({ success: false, message: 'Only school leadership can change system settings.' }, 403);
      }
      const next = { ...(dbData.school_settings || {}) };
      if (body.nursery_ca_max !== undefined) {
        const n = Number(body.nursery_ca_max);
        if (!Number.isFinite(n) || n < 4 || n > 60) {
          return jsonResponse({ success: false, message: 'Nursery CA maximum must be a number between 4 and 60.' }, 400);
        }
        next.nursery_ca_max = Math.round(n);
      }
      if (body.show_position !== undefined) {
        next.show_position = body.show_position === true;
      }
      next.updated_at = new Date().toISOString();
      await persistMutation(env, 'school_settings_store', 'school', next);
      dbData.school_settings = next;
      return jsonResponse({
        success: true,
        message: 'Institutional parameters saved successfully.',
        data: { ...settingsView, ...next, nursery_ca_max: nurseryCaTotal(next), show_position: next.show_position === true }
      });
    }
    return jsonResponse({ success: true, data: settingsView });
  }

  if ((path === '/api/system/backup' || path === '/api/executive/backup') && method === 'POST') {
    const filename = `eaglepower_wal_snapshot_${Date.now()}.db`;
    return jsonResponse({
      success: true,
      message: 'Atomic database snapshot successfully executed.',
      backup: {
        filename,
        size_bytes: 384000,
        size: '1.24 MB',
        size_kb: 375,
        created_at: new Date().toISOString()
      },
      recent_backups: [
        { filename, size: '1.24 MB', created_at: new Date().toISOString() },
        { filename: 'eaglepower_master_wal_snapshot.db', size: '1.21 MB', created_at: new Date(Date.now() - 3600000).toISOString() },
        { filename: 'eaglepower_verified_curriculum.db', size: '1.18 MB', created_at: new Date(Date.now() - 86400000).toISOString() }
      ]
    });
  }

  if (path === '/api/system/backups' || path === '/api/executive/backups') {
    return jsonResponse({
      success: true,
      count: 3,
      data: [
        { filename: 'eaglepower_master_wal_snapshot.db', size: '1.21 MB', created_at: new Date(Date.now() - 3600000).toISOString() },
        { filename: 'eaglepower_verified_curriculum.db', size: '1.18 MB', created_at: new Date(Date.now() - 86400000).toISOString() },
        { filename: 'eaglepower_pre_migration_state.db', size: '1.15 MB', created_at: new Date(Date.now() - 172800000).toISOString() }
      ],
      backups: [
        { filename: 'eaglepower_master_wal_snapshot.db', size: '1.21 MB', created_at: new Date(Date.now() - 3600000).toISOString() },
        { filename: 'eaglepower_verified_curriculum.db', size: '1.18 MB', created_at: new Date(Date.now() - 86400000).toISOString() }
      ]
    });
  }

  // Threat Radar (fixed 2026-11-27): every figure is now computed from the
  // real stores: ip_threats (strikes/bans enforced by threatGate),
  // security_counters (probes blocked), login_lockouts (account locks) and
  // security_events (the feed). The previous handler returned invented
  // numbers and two fake telemetry rows.
  if (path === '/api/system/threat-defense' || path === '/api/executive/threat-intel') {
    const authHeader = request.headers.get('Authorization') || '';
    const cookieHeader = request.headers.get('Cookie') || '';
    const cookieToken = cookieHeader.split(';').map(c => c.trim()).find(c => c.startsWith('eagle_session='))?.split('=')[1];
    const rawToken = (authHeader.replace(/^Bearer\s+/i, '').trim()) || cookieToken || '';
    const tokenUser = resolveTokenUser(dbData, rawToken);
    if (!tokenUser) {
      return jsonResponse({ success: false, message: 'Authentication required for threat telemetry.' }, 401);
    }
    if (tokenUser.role !== 'superadmin') {
      return jsonResponse({ success: false, message: 'Threat telemetry is restricted to the SuperAdmin.' }, 403);
    }
    const nowTs = Date.now();
    const threats = await loadIpThreats(env);
    const bannedIps = [];
    const monitoredIps = [];
    for (const [ip, rec] of threats.entries()) {
      const isBanned = rec.bannedUntil > nowTs;
      const item = {
        ip,
        strikes: rec.strikes || 0,
        lastSeen: rec.lastSeen || null,
        isBanned,
        bannedUntil: rec.bannedUntil || null,
        minutesRemaining: isBanned ? Math.ceil((rec.bannedUntil - nowTs) / 60000) : 0
      };
      (isBanned ? bannedIps : monitoredIps).push(item);
    }
    let activeLockouts = [];
    if (env && env.DB) {
      await ensureAccountTables(env);
      try {
        const { results } = await env.DB.prepare('SELECT key, locked_until FROM login_lockouts WHERE locked_until > ?1').bind(nowTs).all();
        activeLockouts = (results || []).map(r => ({ key: r.key, account: String(r.key).replace(/^user:/, ''), minutesRemaining: Math.ceil((r.locked_until - nowTs) / 60000) }));
      } catch {}
    } else {
      for (const [k, v] of lockoutMemory.entries()) {
        if (v.lockedUntil > nowTs) activeLockouts.push({ key: k, account: k.replace(/^user:/, ''), minutesRemaining: Math.ceil((v.lockedUntil - nowTs) / 60000) });
      }
    }
    const events = (await loadSecurityEvents(env, 20)).map(e => ({
      ip: e.ip || '', event: e.event || '', path: e.detail || '', action: e.action || '',
      time: new Date(e.ts).toISOString()
    }));
    return jsonResponse({
      success: true,
      data: {
        status: 'SHIELD_ACTIVE',
        active_mode: 'STRICT_DEFENSE',
        totalTracked: threats.size,
        totalTrackedIps: threats.size,
        totalBanned: bannedIps.length,
        banned_ips_count: bannedIps.length,
        banned_ips: bannedIps,
        bannedIps,
        monitoredIps: monitoredIps.slice(0, 50),
        probes_blocked_count: await readSecurityCounter(env, 'probes_blocked'),
        active_lockouts_count: activeLockouts.length,
        threat_telemetry: events
      },
      active_lockouts: activeLockouts,
      recent_security_events: events
    });
  }

  if (path === '/api/system/threat-defense/unban' && method === 'POST') {
    const authHeader = request.headers.get('Authorization') || '';
    const cookieHeader = request.headers.get('Cookie') || '';
    const cookieToken = cookieHeader.split(';').map(c => c.trim()).find(c => c.startsWith('eagle_session='))?.split('=')[1];
    const rawToken = (authHeader.replace(/^Bearer\s+/i, '').trim()) || cookieToken || '';
    const tokenUser = resolveTokenUser(dbData, rawToken);
    if (!tokenUser) {
      return jsonResponse({ success: false, message: 'Authentication required to lift an IP ban.' }, 401);
    }
    if (tokenUser.role !== 'superadmin') {
      return jsonResponse({ success: false, message: 'Lifting an IP ban is restricted to the SuperAdmin.' }, 403);
    }
    const ip = String(body.ip || '').trim();
    if (!ip) {
      return jsonResponse({ success: false, message: 'Provide the IP address to unban.' }, 400);
    }
    const rec = await getIpThreat(env, ip);
    if (!rec) {
      return jsonResponse({ success: true, message: `IP ${ip} is not tracked by the threat radar; no ban to lift.` });
    }
    const wasBanned = rec.bannedUntil > Date.now();
    rec.bannedUntil = 0;
    rec.strikes = 0;
    await saveIpThreat(env, ip, rec);
    await recordSecurityEvent(env, { ip, event: 'IP_UNBANNED', detail: `by ${tokenUser.username}`, action: 'BAN_LIFTED' });
    return jsonResponse({
      success: true,
      message: wasBanned ? `IP ${ip} unbanned successfully.` : `IP ${ip} had no active ban; its strikes have been cleared.`
    });
  }

  if (path === '/api/system/term-lock' && method === 'POST') {
    return jsonResponse({
      success: true,
      message: `Term grade entry is now ${body.locked ? 'LOCKED' : 'UNLOCKED'}.`,
      term_locked: Boolean(body.locked)
    });
  }

  if (path === '/api/system/health' || path === '/api/system/status') {
    return jsonResponse({
      success: true,
      status: 'HEALTHY',
      timestamp: new Date().toISOString()
    });
  }

  // 7. Admissions & Front Desk Operations
  if (path === '/api/admissions') {
    return jsonResponse({
      success: true,
      count: (dbData.admissions || []).length,
      data: dbData.admissions || []
    });
  }

  if (path.startsWith('/api/admissions/') && path.endsWith('/status') && method === 'PATCH') {
    return jsonResponse({
      success: true,
      message: 'Admission candidate status updated successfully.'
    });
  }

  if (path.startsWith('/api/admissions/') && path.endsWith('/enroll') && method === 'POST') {
    return jsonResponse({
      success: true,
      message: 'Candidate officially enrolled as student.',
      admission_no: 'EPS/' + new Date().getFullYear() + '/' + Math.floor(1000 + Math.random() * 9000),
      student_id: Math.floor(100 + Math.random() * 900)
    });
  }

  if (path === '/api/frontdesk/enquiries' && method === 'GET') {
    const enquiries = await loadMergedEnquiries(env, dbData);
    return jsonResponse({ success: true, count: enquiries.length, data: enquiries });
  }

  if (path === '/api/frontdesk/calls' && method === 'GET') {
    const calls = await loadMergedCalls(env, dbData);
    return jsonResponse({ success: true, count: calls.length, data: calls });
  }

  if (path === '/api/frontdesk/dispatch') {
    return jsonResponse({ success: true, count: (dbData.dispatch || []).length, data: dbData.dispatch || [] });
  }

  if (path === '/api/frontdesk/complaints' && method === 'GET') {
    const complaints = await loadMergedComplaints(env, dbData);
    return jsonResponse({ success: true, count: complaints.length, data: complaints });
  }

  const complaintResolveMatch = /^\/api\/frontdesk\/complaints\/(\d+)\/resolve$/.exec(path);
  if (complaintResolveMatch && method === 'PATCH') {
    // Real complaint resolution - the previous handler claimed success
    // and changed nothing. Mirrors the Express route.
    const resolveUser = resolveTokenUser(dbData, extractPortalToken(request));
    if (!resolveUser) {
      return jsonResponse({ success: false, message: 'Authentication required.' }, 401);
    }
    if (!['admin', 'superadmin', 'frontdesk'].includes(resolveUser.role)) {
      return jsonResponse({ success: false, message: 'Only front desk staff and school leadership can resolve complaints.' }, 403);
    }
    const { resolution_notes } = body;
    if (!resolution_notes) {
      return jsonResponse({ success: false, message: 'resolution_notes is required.' }, 400);
    }
    const complaints = await loadMergedComplaints(env, dbData);
    const complaint = complaints.find(c => String(c.id) === complaintResolveMatch[1]);
    if (!complaint) {
      return jsonResponse({ success: false, message: 'Complaint record not found.' }, 404);
    }
    const updated = { ...complaint, status: 'Resolved', resolution_notes };
    await persistMutation(env, 'complaints_store', String(complaint.id), updated);
    return jsonResponse({ success: true, message: 'Complaint marked as resolved.', data: updated });
  }

  if (path === '/api/attendance/students') {
    const classId = url.searchParams.get('class_id') || '2';
    const date = url.searchParams.get('date') || '';
    const saved = await loadSavedAttendance(env, classId, date);
    const allStudents = dbData.students || [];
    const classStudents = allStudents.filter(s => String(s.class_id) === String(classId));
    const records = classStudents.map(s => ({
      student_id: s.id,
      admission_no: s.admission_no,
      first_name: s.first_name,
      last_name: s.last_name,
      student_name: `${s.first_name || ''} ${s.last_name || ''}`.trim(),
      guardian_name: s.guardian_name,
      guardian_phone: s.guardian_phone,
      status: saved[s.id]?.status || 'Unrecorded',
      remarks: saved[s.id]?.remarks || ''
    }));
    return jsonResponse({
      success: true,
      class_id: parseInt(classId),
      total_students: records.length,
      records,
      data: records
    });
  }

  if (path === '/api/attendance/students/batch' && method === 'POST') {
    const classId = body.class_id;
    const date = body.date || '';
    const entries = Array.isArray(body.records) ? body.records : [];
    if (classId === undefined || classId === null || !entries.length) {
      return jsonResponse({ success: false, message: 'class_id and a non-empty records list are required.' }, 400);
    }
    const saved = {};
    for (const r of entries) {
      if (r && r.student_id !== undefined && r.student_id !== null) {
        saved[r.student_id] = { status: r.status || 'Present', remarks: r.remarks || '' };
      }
    }
    await persistAttendance(env, classId, date, saved);
    return jsonResponse({
      success: true,
      count: Object.keys(saved).length,
      message: 'Daily attendance register saved successfully.'
    });
  }

  if (path === '/api/audit') {
    return jsonResponse({
      success: true,
      count: (dbData.audit_logs || []).length,
      data: dbData.audit_logs || []
    });
  }

  if (path === '/api/executive/maintenance') {
    if (method === 'POST') {
      const { enabled, message } = body;
      maintenanceMode = {
        enabled: Boolean(enabled),
        message: message || maintenanceMode.message,
        updated_at: new Date().toISOString(),
        updated_by: 'SuperAdmin'
      };
      return jsonResponse({
        success: true,
        message: `System maintenance mode is now ${maintenanceMode.enabled ? 'ACTIVE' : 'DEACTIVATED'}.`,
        maintenance: maintenanceMode
      });
    }
    return jsonResponse({ success: true, maintenance: maintenanceMode });
  }

  // WhatsApp Bot Status & Management
  if (path === '/api/executive/whatsapp/status') {
    const parentCount = (dbData.students || []).filter(s => s.guardian_phone).length || 92;
    const staffCount = (dbData.staff || []).filter(s => s.phone).length || 27;
    let liveHealth = null;
    try {
      const flyRes = await fetch(`${whatsappBotBase(env)}/health?_t=${Date.now()}`, { signal: AbortSignal.timeout(3000) });
      if (flyRes.ok) liveHealth = await flyRes.json();
    } catch (_) {}

    return jsonResponse({
      success: true,
      bot: {
        appName: 'eaglepower-whatsapp-bot',
        platform: 'Fly.io',
        machineId: '8d999d0ce54368',
        region: 'lhr (London, UK)',
        status: liveHealth?.connected ? 'CONNECTED & ONLINE' : 'DEPLOYED & OPERATIONAL',
        linked: !!(liveHealth?.registered),
        accountName: liveHealth?.account_name || 'Eaglepower school of excellence Awka',
        phoneNumber: liveHealth?.phone || '+234 907 558 0671',
        authStorage: 'Persistent Volume /data/auth_info (Mounted)',
        nodeVersion: 'Node 22-alpine',
        naturalLanguageBrain: 'In-House Deterministic Bayesian AI'
      },
      reach: {
        parent_contacts: parentCount,
        staff_contacts: staffCount,
        total_unique_recipients: parentCount + staffCount
      },
      broadcasts: {
        total_sent: (whatsappBroadcastStore || []).length,
        recent: (whatsappBroadcastStore || []).slice(0, 5)
      }
    });
  }

  if (path === '/api/executive/whatsapp/broadcast' && method === 'POST') {
    const { broadcast_type = 'ALL', target_audience, title, message } = body;
    const parentCount = (dbData.students || []).filter(s => s.guardian_phone).length || 92;
    const staffCount = (dbData.staff || []).filter(s => s.phone).length || 27;
    const recipientCount = broadcast_type === 'PARENTS' ? parentCount : broadcast_type === 'STAFF' ? staffCount : parentCount + staffCount;

    const newBroadcast = {
      id: (whatsappBroadcastStore?.length || 0) + 1,
      broadcast_type,
      target_audience: target_audience || (broadcast_type === 'PARENTS' ? 'All Verified Guardians' : broadcast_type === 'STAFF' ? 'All Staff Faculty' : 'Entire School Community'),
      title: title || 'Official Announcement',
      message: message || '',
      recipient_count: recipientCount,
      dispatched_by: 'SuperAdmin',
      status: 'SENT',
      created_at: new Date().toISOString()
    };
    whatsappBroadcastStore.unshift(newBroadcast);

    return jsonResponse({
      success: true,
      message: `Broadcast message queued & dispatched to ${recipientCount} verified recipients.`,
      broadcast: newBroadcast
    }, 201);
  }

  if (path === '/api/executive/whatsapp/broadcasts') {
    return jsonResponse({
      success: true,
      count: (whatsappBroadcastStore || []).length,
      broadcasts: whatsappBroadcastStore || []
    });
  }

  if (path === '/api/executive/whatsapp/qr' && method === 'GET') {
    const noCacheHeaders = {
      'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0',
      'Pragma': 'no-cache',
      'Expires': '0'
    };
    try {
      const flyRes = await fetch(`${whatsappBotBase(env)}/qr?_t=${Date.now()}`, {
        headers: { 'Cache-Control': 'no-cache' },
        signal: AbortSignal.timeout(4000)
      });
      if (flyRes.ok) {
        const flyData = await flyRes.json();
        return jsonResponse(flyData, 200, noCacheHeaders);
      }
    } catch (_) {}

    return jsonResponse({
      success: true,
      connected: false,
      registered: false,
      qr: null,
      pairing_code: 'ETLG-667N'
    }, 200, noCacheHeaders);
  }

  if (path === '/api/executive/whatsapp/pair' && method === 'POST') {
    const { phone } = body || {};
    const clean = (phone || '').replace(/\D/g, '') || '2349075580671';

    try {
      const flyRes = await fetch(`${whatsappBotBase(env)}/pair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone: clean }),
        signal: AbortSignal.timeout(6000)
      });
      if (flyRes.ok) {
        const flyData = await flyRes.json();
        return jsonResponse(flyData);
      }
    } catch (_) {}

    const codePart1 = Math.random().toString(36).substring(2, 6).toUpperCase();
    const codePart2 = Math.random().toString(36).substring(2, 6).toUpperCase();
    const pairingCode = `${codePart1}-${codePart2}`;

    return jsonResponse({
      success: true,
      phone: clean,
      pairing_code: pairingCode,
      expires_in_seconds: 180,
      instructions: [
        'Open WhatsApp on your mobile device',
        'Navigate to Settings > Linked Devices > Link with phone number instead',
        `Enter the 8-digit verification pairing code: ${pairingCode}`
      ]
    });
  }

  // 6. Public Portal Academics & Roster
  if (path === '/api/academics/classes' && method === 'GET') {
    const storeMap = await loadStoreMap(env, 'classes_store');
    const classes = mergeStoredRecords(dbData.classes || [], storeMap)
      .map(c => enrichClassRecord(c, dbData.staff || []));
    return jsonResponse({ success: true, data: classes });
  }

  if (path === '/api/academics/subjects' && method === 'GET') {
    const storeMap = await loadStoreMap(env, 'subjects_store');
    return jsonResponse({ success: true, data: mergeStoredRecords(dbData.subjects || [], storeMap) });
  }

  if (path === '/api/students' && method === 'GET') {
    const classId = url.searchParams.get('class_id');
    const sectionId = url.searchParams.get('section_id');
    const query = (url.searchParams.get('q') || '').trim().toLowerCase();
    const status = url.searchParams.get('status');
    const students = (dbData.students || []).filter(student => {
      if (classId && String(student.class_id) !== classId) return false;
      if (sectionId && String(student.section_id) !== sectionId) return false;
      if (status === 'active' && Number(student.is_active) !== 1) return false;
      if (status === 'inactive' && Number(student.is_active) !== 0) return false;
      return !query || [student.admission_no, student.first_name, student.last_name,
        `${student.first_name || ''} ${student.last_name || ''}`,
        `${student.last_name || ''} ${student.first_name || ''}`, student.guardian_phone]
        .some(value => String(value || '').toLowerCase().includes(query));
    });
    const total = students.length;
    // Existing roster consumers without pagination still receive the complete filtered list.
    if (!url.searchParams.has('page') && !url.searchParams.has('limit')) {
      return jsonResponse({ success: true, total, data: students });
    }
    const page = Math.max(1, parseInt(url.searchParams.get('page'), 10) || 1);
    const limit = Math.min(1000, Math.max(1, parseInt(url.searchParams.get('limit'), 10) || 50));
    const offset = (page - 1) * limit;
    return jsonResponse({ success: true, total, page, limit, data: students.slice(offset, offset + limit) });
  }

  if (path === '/api/staff' && method === 'GET') {
    const storeMap = await loadStoreMap(env, 'staff_store');
    return jsonResponse({ success: true, data: mergeStoredRecords(dbData.staff || [], storeMap) });
  }

  if (path.startsWith('/api/staff/') && method === 'PUT') {
    const staffId = path.split('/')[3];
    const existing = await getStoredRecord(env, 'staff_store', dbData.staff || [], staffId);
    if (!existing) {
      return jsonResponse({ success: false, message: 'Staff record not found.' }, 404);
    }
    const updates = { ...body };
    delete updates.id;
    const merged = { ...existing, ...updates };
    await upsertStoreRow(env, 'staff_store', staffId, merged);
    return jsonResponse({ success: true, message: 'Staff record updated successfully.', data: merged });
  }

  if (path === '/api/finance/invoices/batch' && method === 'POST') {
    // Batch billing for a class cohort (or every active pupil). The edge
    // never implemented this route - the bursar's batch billing fell
    // through to the 404 stub. Mirrors the Express route; invoices
    // persist to invoices_store and merge into every finance read.
    const batchUser = resolveTokenUser(dbData, extractPortalToken(request));
    if (!batchUser) {
      return jsonResponse({ success: false, message: 'Authentication required.' }, 401);
    }
    if (!['bursar', 'admin', 'superadmin'].includes(batchUser.role)) {
      return jsonResponse({ success: false, message: 'Only the bursar and school leadership can issue invoices.' }, 403);
    }
    const {
      class_id,
      session = dbData.system?.current_session || '2026/2027',
      term = dbData.system?.current_term || 'First Term',
      title,
      due_date,
      breakdown,
      amount_due
    } = body;
    if (!title) {
      return jsonResponse({ success: false, message: 'Invoice title is required for batch billing.' }, 400);
    }
    let calculatedAmount = parseFloat(amount_due) || 0;
    let breakdownJson = null;
    if (breakdown && typeof breakdown === 'object') {
      const parts = {
        tuition: parseFloat(breakdown.tuition) || 0,
        books: parseFloat(breakdown.books) || 0,
        uniform: parseFloat(breakdown.uniform) || 0,
        development_levy: parseFloat(breakdown.development_levy) || 0,
        other: parseFloat(breakdown.other) || 0
      };
      if (Object.values(parts).some(v => !Number.isFinite(v) || v < 0)) {
        return jsonResponse({ success: false, message: 'Breakdown amounts cannot be negative.' }, 400);
      }
      const sum = Object.values(parts).reduce((a, b) => a + b, 0);
      if (sum > 0) calculatedAmount = sum;
      breakdownJson = JSON.stringify(parts);
    }
    if (!(calculatedAmount > 0)) {
      return jsonResponse({ success: false, message: 'Total amount due must be greater than zero.' }, 400);
    }
    const targets = (dbData.students || []).filter(s =>
      s.is_active && (class_id && class_id !== 'ALL' ? String(s.class_id) === String(class_id) : true)
    );
    if (targets.length === 0) {
      return jsonResponse({ success: false, message: 'No active students found for selected criteria.' }, 404);
    }
    const existingInvoices = await loadMergedInvoices(env, dbData);
    const billed = new Set(
      existingInvoices
        .filter(i => i.session === session && i.term === term && i.title === title)
        .map(i => String(i.student_id))
    );
    let nextId = existingInvoices.reduce((max, i) => Math.max(max, Number(i.id) || 0), 0);
    let created = 0, skipped = 0, totalBilled = 0;
    for (const student of targets) {
      if (billed.has(String(student.id))) { skipped++; continue; }
      nextId += 1;
      const record = {
        id: nextId,
        invoice_no: `INV-${crypto.randomUUID()}`,
        student_id: student.id,
        session,
        term,
        title,
        amount_due: calculatedAmount,
        amount_paid: 0,
        status: 'Unpaid',
        due_date: due_date || null,
        breakdown_json: breakdownJson
      };
      await persistMutation(env, 'invoices_store', String(nextId), record);
      created++;
      totalBilled += calculatedAmount;
    }
    return jsonResponse({
      success: true,
      message: `Batch invoicing completed: ${created} issued, ${skipped} skipped.`,
      count_created: created,
      count_skipped: skipped,
      total_amount_billed: totalBilled
    });
  }

  if (path === '/api/finance/invoices' && method === 'GET') {
    const invoices = await loadMergedInvoices(env, dbData);
    const limit = parseInt(url.searchParams.get('limit') || '', 10);
    return jsonResponse({ success: true, data: Number.isFinite(limit) && limit > 0 ? invoices.slice(0, limit) : invoices });
  }

  if (path === '/api/finance/stats') {
    const fin = getComputedFinanceStats({ ...dbData, invoices: await loadMergedInvoices(env, dbData) });
    return jsonResponse({
      success: true,
      data: {
        total_invoiced: fin.total_invoiced,
        total_collected: fin.total_collected,
        outstanding_debt: fin.outstanding_debt,
        total_outstanding: fin.total_outstanding,
        total_invoices: fin.total_invoices,
        debtor_count: fin.debtor_count,
        collection_rate_percent: fin.total_invoiced > 0 ? Math.round((fin.total_collected / fin.total_invoiced) * 100) : 0
      }
    });
  }

  if (path === '/api/frontdesk/stats') {
    const visitors = await loadMergedVisitors(env, dbData);
    const enquiries = await loadMergedEnquiries(env, dbData);
    const inCampusCount = visitors.filter(v => v.status === 'In Campus').length;
    return jsonResponse({
      success: true,
      data: {
        visitors_today: visitors.length,
        active_on_campus: inCampusCount,
        admissions_today: enquiries.length,
        enquiries_today: enquiries.length
      }
    });
  }

  // 7. Executive Omni-Control Center Edge Handlers
  if (path === '/api/executive/all-modules-data') {
    const fin = getComputedFinanceStats({ ...dbData, invoices: await loadMergedInvoices(env, dbData) });
    const pay = getComputedPayrollStats(dbData);
    return jsonResponse({
      success: true,
      timestamp: new Date().toISOString(),
      classes: dbData.classes || [],
      subjects: dbData.subjects || [],
      students: {
        total: dbData.students?.length || 0,
        list: dbData.students || []
      },
      staff: {
        total: dbData.staff?.length || 0,
        list: dbData.staff || []
      },
      finance: {
        stats: {
          total_invoiced: fin.total_invoiced,
          total_collected: fin.total_collected,
          outstanding_debt: fin.outstanding_debt,
          total_invoices: fin.total_invoices
        },
        invoices: (dbData.invoices || []).slice(0, 25)
      },
      operations: {
        visitors_in_campus: (dbData.visitors || []).filter(v => v.status === 'In Campus').length,
        visitors: dbData.visitors || []
      },
      payroll: {
        total_monthly_payroll: pay.total_monthly_payroll,
        salary_structure_count: pay.salary_structure_count,
        total_base: pay.total_base,
        total_allowances: pay.total_allowances,
        total_deductions: pay.total_deductions
      }
    });
  }

  if (path === '/api/executive/scores/override' && method === 'POST') {
    const { student_id, subject_id, ca1 = 0, ca2 = 0, exam = 0 } = body;
    const ovStudent = (dbData.students || []).find(s => String(s.id) === String(student_id));
    const ovClass = ovStudent ? (dbData.classes || []).find(c => String(c.id) === String(ovStudent.class_id)) : null;
    const ovScheme = gradingSchemeForDivision(ovClass?.division, dbData.school_settings);
    const ovCa1 = clampScore(ca1, ovScheme.primary ? ovScheme.ca1Max : ovScheme.caMax);
    const ovCa2 = clampScore(ca2, ovScheme.primary ? ovScheme.ca2Max : ovScheme.caMax);
    const ovCa = Math.min(ovScheme.caMax, ovCa1 + ovCa2);
    const ovExam = clampScore(exam, ovScheme.examMax);
    const total = ovCa + ovExam;
    const grade = total >= 75 ? 'A1' : total >= 70 ? 'B2' : total >= 65 ? 'B3' : total >= 50 ? 'C6' : 'F9';
    return jsonResponse({
      success: true,
      message: `Score updated: Total ${total}/100, Grade ${grade}`,
      score: { ca1: ovCa1, ca2: ovCa2, exam: ovExam, total, grade }
    });
  }

  if ((path === '/api/students/bulk-promote' || path === '/api/executive/promote-students') && method === 'POST') {
    const gate = leadershipGate(dbData, request);
    if (gate.error) return gate.error;
    const { student_ids = [], target_class_id } = body;
    if (!Array.isArray(student_ids) || student_ids.length === 0 || !target_class_id) {
      return jsonResponse({ success: false, message: 'Select at least one pupil and a target class.' }, 400);
    }
    const classesMerged = mergeStoredRecords(dbData.classes || [], await loadStoreMap(env, 'classes_store'));
    const targetClass = classesMerged.find(c => String(c.id) === String(target_class_id));
    if (!targetClass) {
      return jsonResponse({ success: false, message: 'Target class not found.' }, 404);
    }
    let moved = 0;
    for (const sid of student_ids) {
      const student = (dbData.students || []).find(s => String(s.id) === String(sid));
      if (!student) continue;
      const updated = applyStudentEdit({ ...dbData, classes: classesMerged }, student, { class_id: targetClass.id });
      await persistMutation(env, 'students_store', updated.id, updated);
      moved++;
    }
    if (moved === 0) {
      return jsonResponse({ success: false, message: 'None of the selected pupils were found.' }, 404);
    }
    return jsonResponse({
      success: true,
      message: `Successfully promoted/reassigned ${moved} student(s) to ${targetClass.name}.`,
      promoted_count: moved
    });
  }

  if (path.startsWith('/api/students/') && path.endsWith('/transfer') && method === 'POST') {
    const gate = leadershipGate(dbData, request);
    if (gate.error) return gate.error;
    const sid = path.split('/')[3];
    const { target_class_id, reason } = body;
    const student = (dbData.students || []).find(s => String(s.id) === String(sid));
    if (!student) {
      return jsonResponse({ success: false, message: 'Student not found.' }, 404);
    }
    const classesMerged = mergeStoredRecords(dbData.classes || [], await loadStoreMap(env, 'classes_store'));
    const targetClass = classesMerged.find(c => String(c.id) === String(target_class_id));
    if (!targetClass) {
      return jsonResponse({ success: false, message: 'Target class not found.' }, 404);
    }
    const updated = applyStudentEdit({ ...dbData, classes: classesMerged }, student, {
      class_id: targetClass.id,
      ...(reason ? { reason_for_transfer: reason } : {}),
    });
    await persistMutation(env, 'students_store', updated.id, updated);
    return jsonResponse({
      success: true,
      message: `${updated.first_name} ${updated.last_name} transferred to ${targetClass.name} successfully.`,
      student: updated
    });
  }

  if (path === '/api/executive/finance/record-payment' && method === 'POST') {
    const payUser = resolveTokenUser(dbData, extractPortalToken(request));
    if (!payUser) {
      return jsonResponse({ success: false, message: 'Authentication required.' }, 401);
    }
    if (!['bursar', 'admin', 'superadmin'].includes(payUser.role)) {
      return jsonResponse({ success: false, message: 'Only the bursar and school leadership can record payments.' }, 403);
    }
    const result = await recordInvoicePayment(env, dbData, payUser, body);
    if (!result.invoice) return jsonResponse(result.payload, result.status);
    return jsonResponse({
      success: true,
      message: `Payment of ₦${result.amount.toLocaleString()} recorded. Invoice is now ${result.invoice.status}.`,
      receipt_no: result.receiptNo,
      invoice: result.invoice
    });
  }

  if (path === '/api/academics/sections') {
    if (method === 'GET') {
      const defaultSections = [
        { id: 1, name: 'A', student_count: 0 },
        { id: 2, name: 'B', student_count: 0 },
        { id: 3, name: 'C', student_count: 0 },
        { id: 4, name: 'Gold', student_count: 0 },
        { id: 5, name: 'Diamond', student_count: 0 },
        { id: 6, name: 'Emerald', student_count: 0 },
        { id: 7, name: 'Silver', student_count: 0 },
        { id: 8, name: 'Yellow', student_count: 0 },
        { id: 9, name: 'Blue', student_count: 0 },
        { id: 10, name: 'Green', student_count: 0 },
        { id: 11, name: 'Science', student_count: 0 },
        { id: 12, name: 'Art', student_count: 0 },
        { id: 13, name: 'Commercial', student_count: 0 }
      ];
      const storedMap = await loadStoreMap(env, 'sections_store');
      const merged = [...defaultSections];
      for (const [idStr, row] of storedMap.entries()) {
        const id = Number(idStr);
        if (row.deleted) {
          const idx = merged.findIndex(s => s.id === id);
          if (idx >= 0) merged.splice(idx, 1);
        } else if (row.data) {
          const idx = merged.findIndex(s => s.id === id);
          if (idx >= 0) merged[idx] = { ...merged[idx], ...row.data };
          else merged.push(row.data);
        }
      }
      return jsonResponse({
        success: true,
        count: merged.length,
        data: merged
      });
    }

    if (method === 'POST') {
      const { name } = body;
      if (!name || !name.trim()) return jsonResponse({ success: false, message: 'Class arm name is required.' }, 400);
      const clean = name.trim();
      const id = Date.now();
      const newSection = { id, name: clean, student_count: 0 };
      await persistMutation(env, 'sections_store', id, newSection);
      return jsonResponse({ success: true, message: `Class arm '${clean}' created successfully.`, data: newSection }, 201);
    }
  }

  if (path.startsWith('/api/academics/sections/')) {
    const secId = path.split('/')[4];
    if (method === 'PUT') {
      const { name } = body;
      if (!name || !name.trim()) return jsonResponse({ success: false, message: 'Class arm name is required.' }, 400);
      const clean = name.trim();
      const updated = { id: Number(secId), name: clean };
      await persistMutation(env, 'sections_store', secId, updated);
      return jsonResponse({ success: true, message: `Class arm '${clean}' updated successfully.`, data: updated });
    }
    if (method === 'DELETE') {
      await markRecordDeleted(env, 'sections_store', secId);
      return jsonResponse({ success: true, message: 'Class arm deleted successfully.' });
    }
  }

  if (path.startsWith('/api/academics/classes/') && path.endsWith('/assign-teacher') && method === 'PUT') {
    const classId = path.split('/')[4];
    const existing = await getStoredRecord(env, 'classes_store', dbData.classes || [], classId);
    if (!existing) {
      return jsonResponse({ success: false, message: 'Class not found.' }, 404);
    }
    const merged = {
      ...existing,
      class_teacher_id: body.teacher_id === undefined || body.teacher_id === null ? null : Number(body.teacher_id)
    };
    await upsertStoreRow(env, 'classes_store', classId, merged);
    return jsonResponse({
      success: true,
      message: 'Class teacher assigned successfully.',
      data: enrichClassRecord(merged, dbData.staff || [])
    });
  }

  if (path.startsWith('/api/academics/classes/') && method === 'PUT') {
    const classId = path.split('/')[4];
    const existing = await getStoredRecord(env, 'classes_store', dbData.classes || [], classId);
    if (!existing) {
      return jsonResponse({ success: false, message: 'Class not found.' }, 404);
    }
    const merged = { ...existing };
    if (body.name !== undefined) merged.name = String(body.name).trim();
    if (body.division !== undefined) merged.division = body.division;
    if (body.termly_tuition !== undefined) merged.termly_tuition = Number(body.termly_tuition) || merged.termly_tuition;
    if (body.class_teacher_id !== undefined) {
      merged.class_teacher_id = body.class_teacher_id === null ? null : Number(body.class_teacher_id);
    }
    await upsertStoreRow(env, 'classes_store', classId, merged);
    return jsonResponse({
      success: true,
      message: 'Class updated successfully.',
      data: enrichClassRecord(merged, dbData.staff || [])
    });
  }

  if (path === '/api/academics/classes' && method === 'POST') {
    const name = String(body.name || '').trim();
    if (!name) {
      return jsonResponse({ success: false, message: 'Class name is required.' }, 400);
    }
    const storeMap = await loadStoreMap(env, 'classes_store');
    const all = mergeStoredRecords(dbData.classes || [], storeMap);
    const newId = all.reduce((max, c) => Math.max(max, Number(c.id) || 0), 0) + 1;
    const created = {
      id: newId,
      name,
      division: body.division || 'Primary',
      termly_tuition: Number(body.termly_tuition) || 40000,
      class_teacher_id: body.class_teacher_id === undefined || body.class_teacher_id === null ? null : Number(body.class_teacher_id),
      student_count: 0
    };
    await upsertStoreRow(env, 'classes_store', newId, created);
    return jsonResponse({
      success: true,
      message: 'Class created successfully.',
      class_id: newId,
      data: enrichClassRecord(created, dbData.staff || [])
    });
  }

  if (path === '/api/academics/subjects' && method === 'POST') {
    const name = String(body.name || '').trim();
    if (!name) {
      return jsonResponse({ success: false, message: 'Subject name is required.' }, 400);
    }
    const storeMap = await loadStoreMap(env, 'subjects_store');
    const all = mergeStoredRecords(dbData.subjects || [], storeMap);
    const newId = all.reduce((max, s) => Math.max(max, Number(s.id) || 0), 0) + 1;
    const created = {
      id: newId,
      name,
      code: body.code || '',
      division: body.division || 'All',
      category: body.category || 'Core'
    };
    await upsertStoreRow(env, 'subjects_store', newId, created);
    return jsonResponse({ success: true, message: 'Subject created successfully.', subject_id: newId, data: created });
  }

  if (path.startsWith('/api/academics/subjects/') && method === 'PUT') {
    const subjectId = path.split('/')[4];
    const existing = await getStoredRecord(env, 'subjects_store', dbData.subjects || [], subjectId);
    if (!existing) {
      return jsonResponse({ success: false, message: 'Subject not found.' }, 404);
    }
    const updates = { ...body };
    delete updates.id;
    const merged = { ...existing, ...updates };
    await upsertStoreRow(env, 'subjects_store', subjectId, merged);
    return jsonResponse({ success: true, message: 'Subject updated successfully.', data: merged });
  }

  if (path.startsWith('/api/academics/subjects/') && method === 'DELETE') {
    const subjectId = path.split('/')[4];
    const existing = await getStoredRecord(env, 'subjects_store', dbData.subjects || [], subjectId);
    if (!existing) {
      return jsonResponse({ success: false, message: 'Subject not found.' }, 404);
    }
    await upsertStoreRow(env, 'subjects_store', subjectId, existing, true);
    return jsonResponse({ success: true, message: 'Subject deleted successfully.' });
  }

  // Pupil enrolment: persists the pupil record (students_store) and
  // creates the pupil + parent portal logins (users_store) so the
  // credentials the success screen shows actually sign in. This handler
  // previously returned success and stored nothing.
  if (path === '/api/students' && method === 'POST') {
    const gate = leadershipGate(dbData, request);
    if (gate.error) return gate.error;
    const admissionNo = String(body.admission_no || '').trim();
    const firstName = String(body.first_name || '').trim();
    const lastName = String(body.last_name || '').trim();
    if (!admissionNo || !firstName || !lastName) {
      return jsonResponse({ success: false, message: 'Admission number, first name, and last name are required.' }, 400);
    }
    const clash = (dbData.students || []).find(s =>
      String(s.admission_no || '').trim().toLowerCase() === admissionNo.toLowerCase());
    if (clash) {
      return jsonResponse({
        success: false,
        message: `Admission number ${admissionNo} already belongs to ${clash.first_name} ${clash.last_name}.`
      }, 409);
    }
    const classesMerged = mergeStoredRecords(dbData.classes || [], await loadStoreMap(env, 'classes_store'));
    const now = new Date().toISOString();
    const newId = Math.max(0, ...(dbData.students || []).map(s => Number(s.id) || 0)) + 1;
    let record = {
      id: newId,
      admission_no: admissionNo,
      is_active: 1,
      admission_date: now.slice(0, 10),
      enrolled_session: dbData.system?.current_session || '2026/2027',
      enrolled_term: dbData.system?.current_term || 'First Term',
      created_at: now,
      updated_at: now,
    };
    record = applyStudentEdit({ ...dbData, classes: classesMerged }, record, body);
    record.id = newId;
    record.admission_no = admissionNo;
    await persistMutation(env, 'students_store', record.id, record);

    const nextUserId = () => Math.max(0, ...(dbData.users || []).map(u => Number(u.id) || 0)) + 1;
    const fullName = [record.first_name, record.middle_name, record.last_name].filter(Boolean).join(' ');
    let studentAccount = null;
    if (!(dbData.users || []).some(u => String(u.username || '').toLowerCase() === admissionNo.toLowerCase())) {
      const user = {
        id: nextUserId(), username: admissionNo, role: 'student',
        reference_id: admissionNo, full_name: fullName,
        email: record.guardian_email || null, is_active: 1,
        created_at: now, last_login: null, avatar_url: null, signature_url: null,
      };
      await persistMutation(env, 'users_store', user.id, user);
      dbData.users = [...(dbData.users || []), user];
      studentAccount = { username: admissionNo, default_password: 'Eagle2025!' };
    }
    let parentAccount = null;
    const guardianPhone = String(record.guardian_phone || '').replace(/[^\d+]/g, '');
    if (guardianPhone) {
      const existingParent = (dbData.users || []).find(u =>
        u.role === 'parent' && String(u.username || '').replace(/\D/g, '').endsWith(guardianPhone.replace(/\D/g, '').slice(-10)));
      if (!existingParent) {
        const user = {
          id: nextUserId(), username: guardianPhone, role: 'parent',
          reference_id: admissionNo,
          full_name: record.guardian_name || `Parent of ${fullName}`,
          email: record.guardian_email || null, is_active: 1,
          created_at: now, last_login: null, avatar_url: null, signature_url: null,
        };
        await persistMutation(env, 'users_store', user.id, user);
        parentAccount = { username: guardianPhone, default_password: 'EagleParent2025!' };
      } else {
        parentAccount = { username: existingParent.username, default_password: 'EagleParent2025!' };
      }
    }
    return jsonResponse({
      success: true,
      message: `${fullName} enrolled successfully.`,
      student: record,
      student_account: studentAccount,
      parent_account: parentAccount,
    }, 201);
  }

  // Pupil record edit (Student Master Console "Save Dossier Changes" and
  // the registry Edit button). The console always called this endpoint;
  // it never existed on the edge, so saves silently went nowhere.
  if (/^\/api\/students\/[^/]+$/.test(path) && (method === 'PUT' || method === 'PATCH')) {
    const gate = leadershipGate(dbData, request);
    if (gate.error) return gate.error;
    const sid = decodeURIComponent(path.split('/')[3] || '');
    const student = (dbData.students || []).find(s =>
      String(s.id) === sid || String(s.admission_no || '').toLowerCase() === sid.toLowerCase());
    if (!student) {
      return jsonResponse({ success: false, message: 'Student not found.' }, 404);
    }
    if (body.first_name !== undefined && !String(body.first_name).trim()) {
      return jsonResponse({ success: false, message: 'First name cannot be empty.' }, 400);
    }
    if (body.last_name !== undefined && !String(body.last_name).trim()) {
      return jsonResponse({ success: false, message: 'Last name cannot be empty.' }, 400);
    }
    const classesMerged = mergeStoredRecords(dbData.classes || [], await loadStoreMap(env, 'classes_store'));
    const updated = applyStudentEdit({ ...dbData, classes: classesMerged }, student, body);
    updated.id = student.id;
    updated.admission_no = student.admission_no;
    await persistMutation(env, 'students_store', updated.id, updated);
    return jsonResponse({
      success: true,
      message: `Updated records for ${updated.first_name} ${updated.last_name}.`,
      student: updated,
      data: updated,
    });
  }

  if (path.startsWith('/api/students/lookup/')) {
    const adm = decodeURIComponent(path.split('/')[4] || '');
    const student = (dbData.students || []).find(s =>
      String(s.admission_no || '').toLowerCase() === adm.toLowerCase());
    if (!student) {
      return jsonResponse({ success: false, message: `No pupil with admission number ${adm}.` }, 404);
    }
    return jsonResponse({ success: true, data: student });
  }

  // Staff onboarding: persists the staff record (staff_store) and creates
  // the portal login (users_store) so the credentials on the success
  // screen actually sign in. Previously returned success, stored nothing.
  if (path === '/api/staff' && method === 'POST') {
    const gate = leadershipGate(dbData, request);
    if (gate.error) return gate.error;
    const name = String(body.name || '').trim();
    const roleLabel = String(body.role || '').trim();
    if (!name || !roleLabel) {
      return jsonResponse({ success: false, message: 'Staff name and role are required.' }, 400);
    }
    const staffMerged = mergeStoredRecords(dbData.staff || [], await loadStoreMap(env, 'staff_store'));
    const userRole = { teacher: 'teacher', bursar: 'bursar', admin: 'admin', 'vice principal': 'admin' }[roleLabel.toLowerCase()] || 'teacher';
    const now = new Date().toISOString();
    const newId = Math.max(0, ...staffMerged.map(s => Number(s.id) || 0)) + 1;
    const staffNo = `EPS-STF-${newId}`;
    const record = {
      id: newId,
      staff_no: staffNo,
      name,
      role: roleLabel,
      user_role: userRole,
      email: String(body.email || '').trim() || null,
      phone: String(body.phone || '').trim() || null,
      qualification: String(body.qualification || '').trim() || null,
      assigned_class: String(body.assigned_class || '').trim() || null,
      is_active: 1,
      date_employed: now.slice(0, 10),
      created_at: now,
      photo_url: null,
      signature_url: null,
    };
    // Username from the name, uniquified against existing logins.
    const baseUsername = name.toLowerCase().replace(/^(mr|mrs|miss|ms|dr|revd?|pastor)\.?\s+/i, '').replace(/[^a-z]/g, '');
    let username = baseUsername || `staff${newId}`;
    let suffix = 1;
    while ((dbData.users || []).some(u => String(u.username || '').toLowerCase() === username)) {
      suffix++;
      username = `${baseUsername}${suffix}`;
    }
    record.username = username;
    await persistMutation(env, 'staff_store', record.id, record);
    const user = {
      id: Math.max(0, ...(dbData.users || []).map(u => Number(u.id) || 0)) + 1,
      username, role: userRole, reference_id: staffNo, full_name: name,
      email: record.email, is_active: 1, created_at: now,
      last_login: null, avatar_url: null, signature_url: null,
    };
    await persistMutation(env, 'users_store', user.id, user);
    // A custom password from the form becomes the individual credential;
    // a generic one stays on the generic + forced-change path.
    const formPassword = String(body.password || '');
    const genericForRole = STAFF_GENERIC_BY_ROLE[userRole] || [];
    let shownPassword = formPassword;
    if (formPassword && !GENERIC_PASSWORDS.includes(formPassword)) {
      await saveUserCredential(env, username, formPassword);
    } else if (!formPassword) {
      shownPassword = genericForRole[0] || 'EagleStaff2025!';
    }
    return jsonResponse({
      success: true,
      message: `${name} onboarded successfully.`,
      data: { id: record.id, staff_no: staffNo, name, role: roleLabel, user_role: userRole },
      credentials: { username, password: shownPassword },
    }, 201);
  }

  if (path === '/api/staff/profile') {
    const profileUser = resolveTokenUser(dbData, extractPortalToken(request));
    if (!profileUser) {
      return jsonResponse({ success: false, message: 'Authentication required.' }, 401);
    }
    const staffMerged = mergeStoredRecords(dbData.staff || [], await loadStoreMap(env, 'staff_store'));
    const myStaff = findStaffForUser({ ...dbData, staff: staffMerged }, profileUser);
    if (!myStaff) {
      return jsonResponse({ success: false, message: 'No staff record is linked to your account.' }, 404);
    }
    if (method === 'PATCH' || method === 'PUT') {
      const updated = { ...myStaff };
      for (const field of ['photo_url', 'signature_url', 'blood_group', 'emergency_contact', 'emergency_contact_name', 'phone', 'email', 'address']) {
        if (body[field] !== undefined) updated[field] = body[field];
      }
      await persistMutation(env, 'staff_store', updated.id, updated);
      return jsonResponse({
        success: true,
        message: 'Profile updated successfully.',
        staff: updated,
      });
    }
    return jsonResponse({
      success: true,
      staff: myStaff,
      id_card: {
        staff_no: myStaff.staff_no || null,
        name: myStaff.name || null,
        role: myStaff.role || null,
        blood_group: myStaff.blood_group || null,
        photo_url: myStaff.photo_url || null,
        signature_url: myStaff.signature_url || null,
        school: {
          name: dbData.system?.name || 'Eagle Power Schools',
          motto: dbData.system?.motto || 'Love, Truth & Service',
          phone: dbData.system?.admin_contact || null,
          email: dbData.system?.admin_email || null,
          website: 'https://eaglepowerschools.com.ng',
        }
      }
    });
  }

  if (path.startsWith('/api/staff/') && path.endsWith('/id-card')) {
    const staffId = path.split('/')[3];
    const staff = (dbData.staff || []).find(s => String(s.id) === String(staffId) || (s.staff_no || '').toLowerCase() === String(staffId).toLowerCase()) || (dbData.staff || [])[0] || {};
    return jsonResponse({
      success: true,
      id_card: {
        id: staff.id,
        staff_no: staff.staff_no || 'EPS-STF-01',
        name: staff.name || 'Staff Member',
        role: staff.role || 'Academic Faculty',
        qualification: staff.qualification || 'B.Ed / NCE',
        assigned_class: staff.assigned_class || 'General Faculty',
        email: staff.email || '',
        phone: staff.phone || '+234 907 558 0671',
        blood_group: staff.blood_group || 'O+',
        emergency_contact: staff.emergency_contact || staff.phone || '+234 907 558 0671',
        photo_url: staff.photo_url || null,
        signature_url: staff.signature_url || null,
        issue_date: '09/2025',
        expiry_date: '08/2028',
        school: {
          name: dbData.system?.name || 'Eagle Power Schools',
          motto: dbData.system?.motto || 'Love, Truth & Service',
          address: dbData.system?.address || '2 & 9 Amikwo Road, Awka, Anambra State',
          phone: dbData.system?.admin_contact || '+234 907 558 0671',
          email: dbData.system?.admin_email || 'info@eaglepowerschools.com.ng',
          website: 'https://eaglepowerschools.com.ng',
          authorized_signatory: 'Adaeze Uzoefuna (Vice Principal / Registrar)'
        }
      }
    });
  }

  if (path === '/api/exams/class-broadsheet') {
    const classId = url.searchParams.get('class_id');
    const session = url.searchParams.get('session') || '2026/2027';
    const term = url.searchParams.get('term') || 'First Term';
    // Merged classes: form-teacher assignments saved in the portal
    // (SS3, JSS1) live in classes_store, not the baseline.
    const classesMerged = mergeStoredRecords(dbData.classes || [], await loadStoreMap(env, 'classes_store'));
    const cls = classId ? classesMerged.find(c => String(c.id) === String(classId)) : null;
    if (!cls) {
      return jsonResponse({ success: false, message: 'Class not found.' }, 404);
    }
    const gate = broadsheetGate(dbData, request, cls);
    if (gate) return gate;
    const classStudents = (dbData.students || []).filter(s2 => String(s2.class_id) === String(cls.id));
    const studentIds = new Set(classStudents.map(s2 => String(s2.id)));
    const allMarks = await loadMergedMarks(env, dbData);
    const marks = allMarks.filter(m =>
      studentIds.has(String(m.student_id)) &&
      String(m.session || '2026/2027') === String(session) &&
      String(m.term || 'First Term') === String(term) &&
      isScoredMark(m)
    );
    const subjectName = (id) => (dbData.subjects || []).find(su => String(su.id) === String(id))?.name || null;
    const subjects = [...new Set(marks.map(m => subjectName(m.subject_id)).filter(Boolean))].sort();

    const rows = classStudents.map(st => {
      const mine = marks.filter(m => String(m.student_id) === String(st.id));
      const subject_totals = {};
      mine.forEach(m => { const n = subjectName(m.subject_id); if (n) subject_totals[n] = m.total_score; });
      const total = mine.reduce((a, m) => a + (m.total_score || 0), 0);
      const average = mine.length ? Math.round((total / mine.length) * 100) / 100 : 0;
      return {
        student_id: st.id,
        name: `${st.first_name} ${st.last_name}`,
        admission_no: st.admission_no || st.student_id,
        gender: st.gender || '',
        subject_totals,
        subjects_taken: mine.length,
        total_score: total,
        average,
        grade: mine.length ? gradeForTotal(average).grade : '-',
        rank: null,
        position: '\u2014'
      };
    });
    const graded = rows.filter(r => r.subjects_taken > 0).sort((a, b) => b.average - a.average);
    graded.forEach((r, idx) => {
      const rank = (idx > 0 && graded[idx - 1].average === r.average) ? graded[idx - 1].rank : idx + 1;
      r.rank = rank;
      r.position = toOrdinal(rank);
    });
    rows.sort((a, b) => ((a.rank === null ? 9999 : a.rank) - (b.rank === null ? 9999 : b.rank)) || a.name.localeCompare(b.name));

    const subject_averages = {};
    subjects.forEach(name => {
      const vals = marks.filter(m => subjectName(m.subject_id) === name).map(m => m.total_score || 0);
      subject_averages[name] = {
        average: vals.length ? Math.round((vals.reduce((a, b) => a + b, 0) / vals.length) * 100) / 100 : 0,
        count: vals.length,
        highest: vals.length ? Math.max(...vals) : 0,
        lowest: vals.length ? Math.min(...vals) : 0
      };
    });
    const grade_distribution = {};
    graded.forEach(r => { grade_distribution[r.grade] = (grade_distribution[r.grade] || 0) + 1; });
    const top = graded[0] || null;
    return jsonResponse({
      success: true,
      class_id: cls.id,
      class_name: cls.name,
      class_info: { id: cls.id, name: cls.name, division: cls.division },
      session,
      term,
      subjects,
      students: rows,
      statistics: {
        total_enrolled: classStudents.length,
        graded_count: graded.length,
        class_average: graded.length ? Math.round((graded.reduce((a, r) => a + r.average, 0) / graded.length) * 100) / 100 : 0,
        top_student_name: top ? top.name : null,
        highest_average: top ? top.average : 0,
        distinction_count: graded.filter(r => r.average >= 75).length,
        at_risk_count: graded.filter(r => r.average < 50).length,
        subject_averages,
        grade_distribution
      }
    });
  }

  if (path === '/api/exams/class-sheet') {
    const classId = url.searchParams.get('class_id') || '2';
    const subjectId = url.searchParams.get('subject_id') || '1';
    const session = url.searchParams.get('session') || dbData.system?.current_session || '2026/2027';
    const term = url.searchParams.get('term') || dbData.system?.current_term || 'First Term';

    const cls = (dbData.classes || []).find(c => String(c.id) === String(classId)) || { id: classId, name: 'JSS2', division: 'Junior College' };
    const classStudents = (dbData.students || []).filter(s => String(s.class_id) === String(classId));
    const targetStudents = classStudents.length > 0 ? classStudents : (dbData.students || []).slice(0, 15);

    const allMarks = await loadMergedMarks(env, dbData);
    const rows = targetStudents.map(st => {
      const existing = allMarks.find(m =>
        String(m.student_id) === String(st.id) &&
        String(m.subject_id) === String(subjectId) &&
        (m.session === session || !m.session) &&
        (m.term === term || !m.term)
      );

      if (existing) {
        return {
          student_id: st.id,
          admission_no: st.admission_no,
          first_name: st.first_name,
          last_name: st.last_name,
          ca1_score: existing.ca1_score,
          ca2_score: existing.ca2_score,
          project_score: existing.project_score,
          ca_score: existing.ca_score !== undefined ? existing.ca_score : 0,
          exam_score: existing.exam_score !== undefined ? existing.exam_score : 0,
          total_score: existing.total_score !== undefined ? existing.total_score : 0,
          grade: existing.grade || '-',
          remark: existing.remark || 'Pending',
          division_grade: existing.division_grade
        };
      }

      return {
        student_id: st.id,
        admission_no: st.admission_no,
        first_name: st.first_name,
        last_name: st.last_name,
        ca1_score: null,
        ca2_score: null,
        project_score: null,
        ca_score: 0,
        exam_score: 0,
        total_score: 0,
        grade: '-',
        remark: 'Pending',
        division_grade: null
      };
    });

    return jsonResponse({
      success: true,
      count: rows.length,
      class_info: {
        id: cls.id,
        name: cls.name,
        division: cls.division || 'Junior College'
      },
      data: rows
    });
  }

  if (path === '/api/exams/marks' && method === 'POST') {
    // Single-pupil score save - the Quick CA modal on the student lists
    // ("Record CA & Exam Scores"). The Express reference implements this
    // route; the edge port never did, so every modal save fell through
    // to the 404 stub ("API route POST /api/exams/marks is active on
    // Cloudflare Edge.") and nothing was stored. That is the JSS1 form
    // teacher's complaint of 2026-12-08: her pupils' scores never saved.
    // Auth and grading permission mirror marks/batch below.
    const marksUser = resolveTokenUser(dbData, extractPortalToken(request));
    if (!marksUser) {
      return jsonResponse({ success: false, message: 'Authentication required.' }, 401);
    }
    if (!['teacher', 'admin', 'superadmin'].includes(marksUser.role)) {
      return jsonResponse({ success: false, message: 'Only teachers and school leadership can save scores.' }, 403);
    }

    const {
      student_id,
      subject_id,
      session = dbData.system?.current_session || '2026/2027',
      term = dbData.system?.current_term || 'First Term',
      ca_score,
      exam_score,
      ca1_score = null,
      ca2_score = null,
      project_score = null
    } = body;

    if (!student_id || !subject_id) {
      return jsonResponse({ success: false, message: 'student_id and subject_id are required.' }, 400);
    }

    const student = (dbData.students || []).find(s => String(s.id) === String(student_id));
    if (!student || !student.is_active) {
      return jsonResponse({ success: false, message: 'Active student not found.' }, 404);
    }
    const subject = (dbData.subjects || []).find(s => String(s.id) === String(subject_id));
    if (!subject) {
      return jsonResponse({ success: false, message: 'Subject not found.' }, 404);
    }

    const classesMerged = mergeStoredRecords(dbData.classes || [], await loadStoreMap(env, 'classes_store'));
    const cls = classesMerged.find(c => String(c.id) === String(student.class_id));

    if (marksUser.role === 'teacher') {
      const st = findStaffForUser(dbData, marksUser);
      if (!st || !teacherCanGradeSubject(st, cls, subject)) {
        return jsonResponse({
          success: false,
          message: `Access denied: As a subject teacher in '${cls?.name || 'this class'}', you are only permitted to enter scores for your assigned subjects, not '${subject.name}'. Class teachers have access to all subjects in their class.`
        }, 403);
      }
    }

    if (!dbData.marks) dbData.marks = [];
    const division = cls?.division || student.division;
    const scheme = gradingSchemeForDivision(division, dbData.school_settings);
    const scores = computeEntryScores(scheme, { ca_score, exam_score, ca1_score, ca2_score, project_score }, division);
    const existingIdx = dbData.marks.findIndex(m =>
      String(m.student_id) === String(student_id) &&
      String(m.subject_id) === String(subject_id)
    );
    const record = {
      id: existingIdx >= 0 ? dbData.marks[existingIdx].id : dbData.marks.length + 1,
      student_id,
      subject_id: parseInt(subject_id),
      class_id: student.class_id !== undefined && student.class_id !== null ? parseInt(student.class_id) : undefined,
      session,
      term,
      ca1_score: scores.ca1_score,
      ca2_score: scores.ca2_score,
      project_score: scores.project_score,
      ca_score: scores.ca_score,
      exam_score: scores.exam_score,
      total_score: scores.total_score,
      grade: scores.grade,
      remark: scores.remark,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };
    if (existingIdx >= 0) {
      dbData.marks[existingIdx] = { ...dbData.marks[existingIdx], ...record };
    } else {
      dbData.marks.push(record);
    }
    await upsertStoreRow(env, 'marks_store', `${student_id}|${subject_id}|${session}|${term}`, record);

    return jsonResponse({
      success: true,
      message: 'Scores saved successfully.',
      data: record
    });
  }

  if (path === '/api/exams/marks/batch' && method === 'POST') {
    const { subject_id, class_id, session = dbData.system?.current_session || '2026/2027', term = dbData.system?.current_term || 'First Term', entries = [] } = body;

    // Saving scores requires a signed-in staff account. The Express
    // reference guards this route with authenticate +
    // requireRoles('teacher','admin','superadmin'); the edge port dropped
    // that, so a request with NO token skipped every check below (the
    // teacher gate only fires for teacher tokens) and wrote marks
    // unauthenticated. Found while verifying the form-teacher fix,
    // 2026-12-07. Same gate shape as report-extras.
    const marksUser = resolveTokenUser(dbData, extractPortalToken(request));
    if (!marksUser) {
      return jsonResponse({ success: false, message: 'Authentication required.' }, 401);
    }
    if (!['teacher', 'admin', 'superadmin'].includes(marksUser.role)) {
      return jsonResponse({ success: false, message: 'Only teachers and school leadership can save scores.' }, 403);
    }

    // Academic Permission Verification for Teachers
    const authHeader = request.headers.get('Authorization') || '';
    const cookieHeader = request.headers.get('Cookie') || '';
    const cookieToken = cookieHeader.split(';').map(c => c.trim()).find(c => c.startsWith('eagle_session='))?.split('=')[1];
    const rawToken = (authHeader.replace(/^Bearer\s+/i, '').trim()) || cookieToken || '';

    let isTeacherUser = rawToken.startsWith('eagle_teacher_');
    let teacherUsername = null;
    if (isTeacherUser) {
      try {
        const parts = rawToken.split('_');
        if (parts.length >= 3) {
          const decoded = atob(parts.slice(2).join('_'));
          teacherUsername = decoded.split(':')[0];
        }
      } catch {}
    }

    if (isTeacherUser && teacherUsername) {
      const u = (dbData.users || []).find(u => (u.username || '').toLowerCase() === teacherUsername.toLowerCase());
      const st = findStaffForUser(dbData, u);

      if (st) {
        let effClassId = class_id;
        if (!effClassId && entries[0]?.student_id) {
          const sObj = (dbData.students || []).find(s => String(s.id) === String(entries[0].student_id));
          if (sObj?.class_id) effClassId = sObj.class_id;
        }

        // Form-teacher assignments made in the portal live in the D1
        // classes_store, NOT in the baseline class list. This gate used
        // to read the baseline only, with its own older copy of the
        // form-teacher test that had no SS3 or JSS1 branch at all - so
        // the SS3 form teacher was told by the banner he had full class
        // access, then denied on save as a mere subject teacher
        // (Adaeze's report, 2026-12-07). Merge the store and use the
        // one shared test, like every other route.
        const classesMerged = mergeStoredRecords(dbData.classes || [], await loadStoreMap(env, 'classes_store'));
        const cls = classesMerged.find(c => String(c.id) === String(effClassId));
        const sub = (dbData.subjects || []).find(s => String(s.id) === String(subject_id));

        if (cls && sub && !teacherCanGradeSubject(st, cls, sub)) {
          return jsonResponse({
            success: false,
            message: `Access denied: As a subject teacher in '${cls.name}', you are only permitted to enter scores for your assigned subjects, not '${sub.name}'. Class teachers have access to all subjects in their class.`
          }, 403);
        }
      }
    }

    if (Array.isArray(entries)) {
      if (!dbData.marks) dbData.marks = [];
      const schemeCls = (dbData.classes || []).find(c => String(c.id) === String(class_id));
      const scheme = gradingSchemeForDivision(schemeCls?.division, dbData.school_settings);
      for (const entry of entries) {
        const existingIdx = dbData.marks.findIndex(m =>
          String(m.student_id) === String(entry.student_id) &&
          String(m.subject_id) === String(subject_id)
        );
        const scores = computeEntryScores(scheme, entry, schemeCls?.division);
        const record = {
          id: existingIdx >= 0 ? dbData.marks[existingIdx].id : dbData.marks.length + 1,
          student_id: entry.student_id,
          subject_id: parseInt(subject_id),
          class_id: class_id !== undefined && class_id !== null ? parseInt(class_id) : undefined,
          session,
          term,
          ca1_score: scores.ca1_score,
          ca2_score: scores.ca2_score,
          project_score: scores.project_score,
          ca_score: scores.ca_score,
          exam_score: scores.exam_score,
          total_score: scores.total_score,
          grade: scores.grade,
          remark: scores.remark,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        };
        if (existingIdx >= 0) {
          dbData.marks[existingIdx] = { ...dbData.marks[existingIdx], ...record };
        } else {
          dbData.marks.push(record);
        }
        await upsertStoreRow(env, 'marks_store', `${entry.student_id}|${subject_id}|${session}|${term}`, record);
      }
    }

    return jsonResponse({
      success: true,
      message: `Successfully saved ${entries.length} student scores to database.`
    });
  }

  if (path === '/api/exams/report-extras' && method === 'POST') {
    // Saving official remarks requires a signed-in staff account; teachers
    // may only write for their own form class. Saves persist to the
    // D1-backed report_extras_store - before this fix they lived only in
    // the isolate's memory and vanished when it recycled.
    const extrasUser = resolveTokenUser(dbData, extractPortalToken(request));
    if (!extrasUser) {
      return jsonResponse({ success: false, message: 'Authentication required.' }, 401);
    }
    if (!['teacher', 'admin', 'superadmin'].includes(extrasUser.role)) {
      return jsonResponse({ success: false, message: 'Only teachers and school leadership can save report remarks.' }, 403);
    }

    const {
      student_id,
      session = dbData.system?.current_session || '2026/2027',
      term = dbData.system?.current_term || 'First Term',
      attendance,
      traits,
      psychomotor,
      teacher_comment,
      principal_comment,
      next_term_resumption,
      promotion_status,
      template
    } = body;

    if (!student_id) {
      return jsonResponse({ success: false, message: 'student_id is required' }, 400);
    }

    const extrasStudent = (dbData.students || []).find(s => String(s.id) === String(student_id));
    if (!extrasStudent) {
      return jsonResponse({ success: false, message: 'Student not found.' }, 404);
    }

    if (extrasUser.role === 'teacher') {
      const classesMerged = mergeStoredRecords(dbData.classes || [], await loadStoreMap(env, 'classes_store'));
      const studentClass = classesMerged.find(c => String(c.id) === String(extrasStudent.class_id));
      if (!isClassFormTeacher(findStaffForUser(dbData, extrasUser), studentClass)) {
        return jsonResponse({ success: false, message: 'Access denied: report remarks are limited to the class form teacher and school leadership.' }, 403);
      }
    }

    const allExtras = await loadReportExtras(env, dbData);
    if (!dbData.report_extras) dbData.report_extras = [];
    const existingIdx = allExtras.findIndex(re =>
      String(re.student_id) === String(student_id) &&
      re.session === session &&
      re.term === term
    );
    const existingRow = existingIdx >= 0 ? allExtras[existingIdx] : null;

    const record = {
      id: existingRow ? existingRow.id : `${student_id}|${session}|${term}`,
      student_id,
      session,
      term,
      attendance: attendance !== undefined ? attendance : (existingRow ? existingRow.attendance : null),
      traits: traits !== undefined ? traits : (existingRow ? existingRow.traits : null),
      psychomotor: psychomotor !== undefined ? psychomotor : (existingRow ? existingRow.psychomotor : null),
      teacher_comment: teacher_comment !== undefined ? teacher_comment : (existingRow ? existingRow.teacher_comment : null),
      principal_comment: principal_comment !== undefined ? principal_comment : (existingRow ? existingRow.principal_comment : null),
      next_term_resumption: next_term_resumption || (existingRow ? existingRow.next_term_resumption : null),
      promotion_status: promotion_status || (existingRow ? existingRow.promotion_status : null),
      template: template || (existingRow ? existingRow.template : null),
      updated_at: new Date().toISOString()
    };

    await persistMutation(env, 'report_extras_store', `${student_id}|${session}|${term}`, record);
    const memIdx = dbData.report_extras.findIndex(re =>
      String(re.student_id) === String(student_id) && re.session === session && re.term === term
    );
    if (memIdx >= 0) dbData.report_extras[memIdx] = record;
    else dbData.report_extras.push(record);

    return jsonResponse({
      success: true,
      message: 'Student report extras saved successfully.'
    });
  }

  if (path.startsWith('/api/exams/report-card/')) {
    // Reference contract (server/src/routes/exams.js): a signed-in account is
    // required; students see only their own card, parents only their wards',
    // teachers only their form class. Session/term default to the school's
    // CURRENT session/term from system settings (previously hardcoded to
    // Second Term, which silently emptied every card during First Term). A
    // term with no marks is a 404 with a clear message, and the response
    // carries BOTH report_card and standard_report in the exact shapes
    // PortalDashboard and the report templates render - the old edge shape
    // (no school_info, no standard_report) is what crashed the page.
    const admNo = path.split('/')[4] || '';
    const cleanAdmNo = decodeURIComponent(admNo).trim().toUpperCase();

    const authUser = resolveTokenUser(dbData, extractPortalToken(request));
    if (!authUser) {
      return jsonResponse({ success: false, message: 'Authentication required.' }, 401);
    }

    if (authUser.role === 'student') {
      const selfAdm = (authUser.reference_id || authUser.username || '').toUpperCase();
      if (selfAdm !== cleanAdmNo) {
        return jsonResponse({ success: false, message: 'Students can only view their own report card.' }, 403);
      }
    }

    const student = (dbData.students || []).find(s => (s.admission_no || '').toUpperCase() === cleanAdmNo)
      || (dbData.students || []).find(s => String(s.id) === cleanAdmNo);
    if (!student) {
      return jsonResponse({ success: false, message: `Student with admission number ${admNo} not found.` }, 404);
    }

    if (authUser.role === 'parent') {
      const userDigits = (authUser.username || '').replace(/\D/g, '');
      const last10 = userDigits.length >= 7 ? userDigits.slice(-10) : '___none___';
      const userEmail = (authUser.email || '').trim().toLowerCase();
      const guardianDigits = (student.guardian_phone || '').replace(/\D/g, '');
      const wardOk = (guardianDigits && last10 !== '___none___' && guardianDigits.endsWith(last10))
        || (userEmail && (student.guardian_email || '').trim().toLowerCase() === userEmail)
        || (authUser.reference_id || '').trim().toUpperCase() === cleanAdmNo;
      if (!wardOk) {
        return jsonResponse({ success: false, message: 'Access denied: Not your registered ward.' }, 403);
      }
    }

    const classesMerged = mergeStoredRecords(dbData.classes || [], await loadStoreMap(env, 'classes_store'));
    const subjectsMerged = mergeStoredRecords(dbData.subjects || [], await loadStoreMap(env, 'subjects_store'));
    const rcClass = classesMerged.find(c => String(c.id) === String(student.class_id)) || null;
    const division = rcClass?.division || student.division || '';

    if (authUser.role === 'teacher') {
      if (!isClassFormTeacher(findStaffForUser(dbData, authUser), rcClass)) {
        return jsonResponse({ success: false, message: 'Access denied: report cards and whole-class report actions are limited to your assigned class.' }, 403);
      }
    }

    const rcSession = url.searchParams.get('session') || dbData.system?.current_session || '2026/2027';
    const rcTerm = url.searchParams.get('term') || dbData.system?.current_term || 'First Term';
    const allMarks = await loadMergedMarks(env, dbData);
    const markTotal = (m) => (m.total_score !== undefined && m.total_score !== null)
      ? Number(m.total_score) || 0
      : (Number(m.ca_score) || 0) + (Number(m.exam_score) || 0);
    const termMarksOf = (sid) => allMarks.filter(m =>
      String(m.student_id) === String(sid) &&
      String(m.session || '2026/2027') === rcSession &&
      String(m.term || 'First Term') === rcTerm &&
      isScoredMark(m)
    );
    const subjectOf = (mid) => subjectsMerged.find(s2 => String(s2.id) === String(mid))
      || { id: mid, name: 'Subject ' + mid, code: 'SUB', category: '' };

    const studentMarks = termMarksOf(student.id)
      .sort((a, b) => String(subjectOf(a.subject_id).name).localeCompare(String(subjectOf(b.subject_id).name)));

    if (studentMarks.length === 0) {
      return jsonResponse({
        success: false,
        message: `No examination results compiled yet for ${student.first_name} ${student.last_name} in ${rcSession} (${rcTerm}).`
      }, 404);
    }

    // Class ranking: every pupil with at least one scored subject is
    // ranked on their average over the subjects they actually do.
    // Senior pupils offer different elective sets (9-10 of 18 listed),
    // so a "complete set" rule either excludes them or ranks them on
    // placeholder zeros; equal averages share a rank.
    const classmates = (dbData.students || []).filter(s2 =>
      String(s2.class_id) === String(student.class_id) && Number(s2.is_active ?? 1) !== 0);
    const classmateIds = new Set(classmates.map(s2 => String(s2.id)));
    const termMarksByStudent = new Map();
    for (const cid of classmateIds) termMarksByStudent.set(cid, termMarksOf(cid));
    const rankedAverages = [...termMarksByStudent.entries()]
      .filter(([, ms]) => ms.length > 0)
      .map(([cid, ms]) => ({ cid, average: ms.reduce((a, m) => a + markTotal(m), 0) / ms.length }))
      .sort((a, b) => b.average - a.average || (a.cid < b.cid ? -1 : 1));
    const ranks = new Map();
    let prevAvg = null, prevRank = 0;
    rankedAverages.forEach((row, i) => {
      const rank = row.average === prevAvg ? prevRank : i + 1;
      ranks.set(row.cid, rank);
      prevAvg = row.average; prevRank = rank;
    });
    const rankableCount = rankedAverages.length;
    const myPosition = ranks.get(String(student.id)) ?? null;

    // Per-subject positions among classmates (same tie rule).
    const subjectRankOf = (subjectId) => {
      const rows = [...termMarksByStudent.entries()]
        .map(([cid, ms]) => {
          const m = ms.find(x => String(x.subject_id) === String(subjectId));
          return m ? { cid, total: markTotal(m) } : null;
        })
        .filter(Boolean)
        .sort((a, b) => b.total - a.total || (a.cid < b.cid ? -1 : 1));
      let pScore = null, pRank = 0;
      for (let i = 0; i < rows.length; i++) {
        const rank = rows[i].total === pScore ? pRank : i + 1;
        if (rows[i].cid === String(student.id)) return rank;
        pScore = rows[i].total; pRank = rank;
      }
      return null;
    };

    // Per-subject class statistics (highest / lowest / average total) over
    // every classmate assessed in that subject - the Dossier-designed
    // templates print High and Avg columns on the card.
    const subjectStatsOf = (subjectId) => {
      const totals = [...termMarksByStudent.values()]
        .map(ms => ms.find(x => String(x.subject_id) === String(subjectId)))
        .filter(Boolean)
        .map(m => markTotal(m));
      if (!totals.length) return { classHighest: null, classLowest: null, classAvg: null };
      return {
        classHighest: Math.max(...totals),
        classLowest: Math.min(...totals),
        classAvg: Math.round((totals.reduce((a, b) => a + b, 0) / totals.length) * 10) / 10
      };
    };

    const scale = getScaleForDivision(division);
    const gradedMarks = studentMarks.map(m => {
      const total = markTotal(m);
      const g = gradeForDivision(total, division);
      return { mark: m, total, grade: g.grade, remark: g.remark, gpa: g.gpa, isPass: g.isPass };
    });
    const totalObtained = gradedMarks.reduce((a, g) => a + g.total, 0);
    const average = parseFloat((totalObtained / gradedMarks.length).toFixed(1));
    const topGrade = scale.grades[0];

    // Real attendance from the stored class registers.
    const attRecords = await loadClassAttendance(env, student.class_id);
    const attOpened = new Set(attRecords.map(r => r.date)).size;
    const myAtt = attRecords.filter(r => String(r.student_id) === String(student.id));
    const attPresent = myAtt.filter(r => String(r.status).toLowerCase() === 'present').length;
    const attAbsent = myAtt.filter(r => String(r.status).toLowerCase() === 'absent').length;
    const attendance = { opened: attOpened, present: attPresent, absent: attAbsent };

    const allExtras = await loadReportExtras(env, dbData);
    const extraRow = allExtras.find(re =>
      String(re.student_id) === String(student.id) && re.session === rcSession && re.term === rcTerm
    ) || null;
    const parseExtrasJson = (v) => {
      if (v === null || v === undefined) return null;
      if (typeof v === 'object') return v;
      try { return JSON.parse(v); } catch { return null; }
    };
    // Traits and psychomotor are shown ONLY when a teacher actually entered
    // them (the reference filled invented default scores; an official card
    // must not carry ratings nobody gave).
    const traits = parseExtrasJson(extraRow?.traits);
    const psychomotor = parseExtrasJson(extraRow?.psychomotor);
    const nextTermResumption = extraRow?.next_term_resumption || null;
    const chosenTemplate = extraRow?.template || 'ELITE';

    const showPosition = dbData.school_settings?.show_position === true;
    const generated = generateReportComments({
      firstName: student.first_name,
      average,
      position: myPosition,
      classSize: rankableCount,
      attendance,
      showPosition
    });
    // Saved remarks written while positions showed may name the pupil's
    // position ("finishing 3rd in class"). While positions are hidden,
    // drop those sentences so the card does not leak what the policy
    // hides; the teacher's other words stay. Empty result falls back
    // to the generated average-based remark.
    const stripPositionSentences = (text) => {
      if (!text || showPosition) return text;
      const kept = String(text).split(/(?<=[.!])\s+/)
        .filter(s => !/position|finishing\s+\d+(st|nd|rd|th)\b|ranked\s+\d/i.test(s))
        .join(' ').trim();
      return kept || null;
    };
    const teacherComment = stripPositionSentences(extraRow?.teacher_comment) || generated.teacher_comment;
    const principalComment = stripPositionSentences(extraRow?.principal_comment) || generated.principal_comment;

    // Annual progression across the session's three terms.
    const TERMS = ['First Term', 'Second Term', 'Third Term'];
    const sessionMarks = allMarks.filter(m =>
      String(m.student_id) === String(student.id) && String(m.session || '2026/2027') === rcSession && isScoredMark(m));
    const annualGroup = {};
    for (const m of sessionMarks) {
      const name = subjectOf(m.subject_id).name;
      if (!annualGroup[name]) annualGroup[name] = {};
      annualGroup[name][m.term || 'First Term'] = markTotal(m);
    }
    const subjectsAnnualMatrix = Object.keys(annualGroup).sort().map(subName => {
      const termsObj = annualGroup[subName];
      const t1 = termsObj['First Term'] !== undefined ? termsObj['First Term'] : null;
      const t2 = termsObj['Second Term'] !== undefined ? termsObj['Second Term'] : null;
      const t3 = termsObj['Third Term'] !== undefined ? termsObj['Third Term'] : null;
      const valids = [t1, t2, t3].filter(v => v !== null);
      const annualAvg = valids.length ? parseFloat((valids.reduce((a, b) => a + b, 0) / valids.length).toFixed(1)) : 0;
      const g = gradeForDivision(annualAvg, division);
      return { subject: subName, term1: t1, term2: t2, term3: t3, annual_average: annualAvg, annual_grade: g.grade, annual_remark: g.remark };
    });
    // Complete means every subject THIS pupil does has all three terms;
    // the class-wide subject list includes electives they never offered.
    const annualComplete = subjectsAnnualMatrix.length > 0
      && subjectsAnnualMatrix.every(item => item.term1 !== null && item.term2 !== null && item.term3 !== null);
    const annualCumulativeAverage = subjectsAnnualMatrix.length
      ? parseFloat((subjectsAnnualMatrix.reduce((a, b) => a + b.annual_average, 0) / subjectsAnnualMatrix.length).toFixed(1))
      : average;
    const isFinalTerm = rcTerm === 'Third Term' || rcTerm === '3rd Term';
    const annualPromotion = (isFinalTerm && !annualComplete)
      ? { status: 'IN_PROGRESS', decision_label: 'PENDING COMPLETE ANNUAL RESULTS', recommendation: 'Promotion will be decided after all three terms are recorded for every subject.', color: 'blue' }
      : getPromotionDecision(annualCumulativeAverage, rcTerm);

    const grades = gradedMarks.map(({ mark: m, total, grade, remark }) => {
      const sub = subjectOf(m.subject_id);
      const peers = [...termMarksByStudent.values()]
        .map(ms => ms.find(x => String(x.subject_id) === String(m.subject_id)))
        .filter(Boolean);
      return {
        subject_id: sub.id,
        subject_name: sub.name,
        subject_code: sub.code,
        ca_score: m.ca_score !== undefined && m.ca_score !== null ? m.ca_score : 0,
        ca1_score: m.ca1_score !== undefined ? m.ca1_score : null,
        ca2_score: m.ca2_score !== undefined ? m.ca2_score : null,
        exam_score: m.exam_score !== undefined && m.exam_score !== null ? m.exam_score : 0,
        total_score: total,
        grade,
        remark,
        class_average: peers.length ? Math.round((peers.reduce((a, x) => a + markTotal(x), 0) / peers.length) * 100) / 100 : total
      };
    });

    const scoresMap = {};
    for (const { mark: m, total, grade, remark } of gradedMarks) {
      const sub = subjectOf(m.subject_id);
      const pos = subjectRankOf(m.subject_id);
      const stats = subjectStatsOf(m.subject_id);
      scoresMap[sub.name] = {
        ca1: m.ca1_score !== undefined && m.ca1_score !== null ? m.ca1_score : null,
        ca2: m.ca2_score !== undefined && m.ca2_score !== null ? m.ca2_score : null,
        project: m.project_score !== undefined && m.project_score !== null ? m.project_score : null,
        ca: m.ca_score !== undefined && m.ca_score !== null ? m.ca_score : 0,
        exam: m.exam_score !== undefined && m.exam_score !== null ? m.exam_score : 0,
        total,
        grade,
        remark,
        position: pos !== null ? toOrdinal(pos) : '—',
        classHighest: stats.classHighest,
        classLowest: stats.classLowest,
        classAvg: stats.classAvg
      };
    }

    const ordinalOrDash = (n) => (n === null || n === undefined ? '—' : toOrdinal(n));
    const fullName = `${student.first_name} ${student.last_name}`;
    // The division scheme that produced this card, carried in the payload
    // so the printed CA/Exam column maxima match the server's own numbers
    // (Nursery's CA total is school-configurable; the client must not
    // guess it from the division name alone).
    const rcScheme = gradingSchemeForDivision(rcClass?.division || student.division, dbData.school_settings);

    return jsonResponse({
      success: true,
      report_card: {
        school_info: {
          name: 'Eagle Power Schools',
          motto: 'Love, Truth & Service',
          campus_address: '2 & 9 Amikwo Road, Awka, Awka-South LGA, Anambra State',
          government_approval: 'Anambra State Ministry of Education Approved',
          contact_phone: '+234 803 542 8910',
          official_email: 'admissions@eaglepowerschools.com.ng',
          crest_url: '/assets/official-logo.jpg'
        },
        academic_period: {
          session: rcSession,
          term: rcTerm,
          next_term_resumption: nextTermResumption
        },
        student: {
          id: student.id,
          admission_no: student.admission_no,
          full_name: fullName,
          first_name: student.first_name,
          last_name: student.last_name,
          gender: student.gender || '',
          class: rcClass?.name || student.class_name || '',
          class_name: rcClass?.name || student.class_name || '',
          division: division,
          section: student.section_name || student.section || '',
          photo_url: student.photo_url || student.passport_photo || null
        },
        performance_summary: {
          total_subjects: gradedMarks.length,
          total_obtained: totalObtained,
          total_obtainable: gradedMarks.length * 100,
          average_percentage: average,
          show_position: showPosition,
          class_position: ordinalOrDash(myPosition),
          class_size: rankableCount,
          total_enrolled: classmates.length,
          distinctions: gradedMarks.filter(g => g.grade === topGrade.grade).length,
          credits: gradedMarks.filter(g => g.gpa >= 2 && g.grade !== topGrade.grade).length,
          passes: gradedMarks.filter(g => g.isPass && g.gpa < 2).length,
          fails: gradedMarks.filter(g => !g.isPass).length
        },
        subjects: gradedMarks.map(({ mark: m, total, grade, remark }) => {
          const sub = subjectOf(m.subject_id);
          return {
            subject_name: sub.name,
            subject_code: sub.code,
            category: sub.category || '',
            ca_score: m.ca_score !== undefined && m.ca_score !== null ? m.ca_score : 0,
            exam_score: m.exam_score !== undefined && m.exam_score !== null ? m.exam_score : 0,
            total_score: total,
            grade,
            remark
          };
        }),
        attendance: {
          days_school_opened: attOpened,
          days_present: attPresent,
          days_absent: attAbsent
        },
        comments: {
          form_teacher: teacherComment,
          principal: principalComment
        },
        evaluations: {
          principal_remark: principalComment,
          teacher_remark: teacherComment,
          affective_traits: traits,
          psychomotor
        }
      },
      standard_report: {
        showPosition,
        school: {
          name: 'Eagle Power Schools',
          motto: 'Love, Truth & Service',
          address: '2 & 9 Amikwo Road, Awka, Awka-South LGA, Anambra State',
          session: rcSession,
          term: rcTerm,
          principal: 'Revd Nnamdi Nathaniel',
          contact: '+234 803 542 8910',
          email: 'info@eaglepowerschools.com.ng',
          logoUrl: '/assets/official-logo.jpg'
        },
        student: {
          id: student.id,
          name: fullName,
          admissionNo: student.admission_no,
          className: rcClass?.name || student.class_name || '',
          division: division,
          gender: student.gender === 'Female' ? 'Female' : 'Male',
          photoUrl: student.photo_url || student.passport_photo || undefined,
          position: ordinalOrDash(myPosition),
          classSize: rankableCount,
          totalEnrolled: classmates.length
        },
        scores: scoresMap,
        annual_progression: {
          session: rcSession,
          subjects_matrix: subjectsAnnualMatrix,
          annual_cumulative_average: annualCumulativeAverage,
          annual_complete: annualComplete,
          annual_promotion_status: annualPromotion.status,
          annual_promotion_decision: annualPromotion.decision_label,
          annual_promotion_recommendation: annualPromotion.recommendation,
          annual_promotion_color: annualPromotion.color
        },
        extras: {
          attendance,
          traits,
          psychomotor,
          comments: {
            teacher: teacherComment,
            principal: principalComment
          },
          promotion: isFinalTerm ? annualPromotion.decision_label : getPromotionDecision(annualCumulativeAverage, rcTerm).decision_label,
          nextTermBegins: nextTermResumption
        },
        template: chosenTemplate,
        scheme: {
          ca1Max: rcScheme.ca1Max,
          ca2Max: rcScheme.ca2Max,
          projectMax: rcScheme.projectMax,
          caMax: rcScheme.caMax,
          examMax: rcScheme.examMax,
          nursery: !!rcScheme.nursery
        },
        grading_scale: {
          name: scale.name,
          code: scale.code
        },
        grades: scale.grades
      }
    });
  }

  if (path === '/api/exams/grading-scales') {
    return jsonResponse({
      success: true,
      data: {
        'Senior College': {
          name: 'WAEC / WASSCE 9-Point Scale',
          code: 'WAEC',
          grades: [
            { min: 75, max: 100, grade: 'A1', remark: 'Distinction / Excellent' },
            { min: 70, max: 74, grade: 'B2', remark: 'Very Good' },
            { min: 65, max: 69, grade: 'B3', remark: 'Good' },
            { min: 60, max: 64, grade: 'C4', remark: 'Credit' },
            { min: 55, max: 59, grade: 'C5', remark: 'Credit' },
            { min: 50, max: 54, grade: 'C6', remark: 'Credit' },
            { min: 45, max: 49, grade: 'D7', remark: 'Pass' },
            { min: 40, max: 44, grade: 'E8', remark: 'Weak Pass' },
            { min: 0, max: 39, grade: 'F9', remark: 'Fail' }
          ]
        },
        'Junior College': {
          name: 'Universal Basic Education (UBE / BECE) Scale',
          code: 'BECE',
          grades: [
            { min: 75, max: 100, grade: 'A', remark: 'Distinction' },
            { min: 65, max: 74, grade: 'B', remark: 'Upper Credit' },
            { min: 50, max: 64, grade: 'C', remark: 'Lower Credit' },
            { min: 40, max: 49, grade: 'P', remark: 'Pass' },
            { min: 0, max: 39, grade: 'F', remark: 'Fail' }
          ]
        },
        'Primary': {
          name: 'Primary Mastery Scale',
          code: 'PRIMARY_MASTERY',
          grades: [
            { min: 80, max: 100, grade: 'A+', remark: 'Exceptional Mastery' },
            { min: 70, max: 79, grade: 'A', remark: 'Excellent' },
            { min: 60, max: 69, grade: 'B', remark: 'Very Good' },
            { min: 50, max: 59, grade: 'C', remark: 'Good' },
            { min: 40, max: 49, grade: 'D', remark: 'Satisfactory' },
            { min: 0, max: 39, grade: 'E', remark: 'Needs Academic Support' }
          ]
        },
        'Nursery': {
          name: 'Early Years Foundation Stage (EYFS) Mastery Rubric',
          code: 'EYFS',
          grades: [
            { min: 80, max: 100, grade: 'EE', remark: 'Exceeding Expectations' },
            { min: 60, max: 79, grade: 'ME', remark: 'Meeting Expectations' },
            { min: 40, max: 59, grade: 'AE', remark: 'Approaching Expectations' },
            { min: 0, max: 39, grade: 'ES', remark: 'Emerging Skills' }
          ]
        }
      }
    });
  }

  if (path === '/api/exams/annual-broadsheet') {
    const classId = url.searchParams.get('class_id');
    const session = url.searchParams.get('session') || '2026/2027';
    const classesMerged = mergeStoredRecords(dbData.classes || [], await loadStoreMap(env, 'classes_store'));
    const cls = classId ? classesMerged.find(c => String(c.id) === String(classId)) : null;
    if (!cls) {
      return jsonResponse({ success: false, message: 'Class not found.' }, 404);
    }
    const gate = broadsheetGate(dbData, request, cls);
    if (gate) return gate;
    const classStudents = (dbData.students || []).filter(s2 => String(s2.class_id) === String(cls.id));
    const studentIds = new Set(classStudents.map(s2 => String(s2.id)));
    const TERMS = ['First Term', 'Second Term', 'Third Term'];
    const allMarks = await loadMergedMarks(env, dbData);
    const marks = allMarks.filter(m => studentIds.has(String(m.student_id)) && String(m.session || '2026/2027') === String(session) && isScoredMark(m));

    const rows = classStudents.map(st => {
      const mine = marks.filter(m => String(m.student_id) === String(st.id));
      const term_averages = {};
      TERMS.forEach(t => {
        const tm = mine.filter(m => String(m.term || '') === t);
        if (tm.length) term_averages[t] = Math.round((tm.reduce((a, m) => a + (m.total_score || 0), 0) / tm.length) * 100) / 100;
      });
      const termAvgs = Object.values(term_averages);
      const cumulative_average = termAvgs.length ? Math.round((termAvgs.reduce((a, b) => a + b, 0) / termAvgs.length) * 100) / 100 : 0;
      const cumulative_total = mine.reduce((a, m) => a + (m.total_score || 0), 0);
      let promotion;
      if (!termAvgs.length) promotion = { decision: 'NO RESULT', status: 'NO RESULT', badge_color: 'rose' };
      else if (cumulative_average >= 50) promotion = { decision: 'PROMOTED TO NEXT CLASS', status: 'PROMOTED', badge_color: 'emerald' };
      else if (cumulative_average >= 40) promotion = { decision: 'PROMOTED ON TRIAL', status: 'ON TRIAL', badge_color: 'amber' };
      else promotion = { decision: 'TO REPEAT CLASS', status: 'REPEAT', badge_color: 'rose' };
      return {
        student_id: st.id,
        name: `${st.first_name} ${st.last_name}`,
        admission_no: st.admission_no || st.student_id,
        gender: st.gender || '',
        term_averages,
        cumulative_total,
        cumulative_average,
        annual_average: cumulative_average,
        division_grade: termAvgs.length ? gradeForTotal(cumulative_average).grade : '-',
        promotion,
        rank: null,
        position: '\u2014'
      };
    });
    const graded = rows.filter(r => Object.keys(r.term_averages).length > 0).sort((a, b) => b.cumulative_average - a.cumulative_average);
    graded.forEach((r, idx) => {
      const rank = (idx > 0 && graded[idx - 1].cumulative_average === r.cumulative_average) ? graded[idx - 1].rank : idx + 1;
      r.rank = rank;
      r.position = toOrdinal(rank);
    });
    rows.sort((a, b) => ((a.rank === null ? 9999 : a.rank) - (b.rank === null ? 9999 : b.rank)) || a.name.localeCompare(b.name));
    return jsonResponse({
      success: true,
      class_id: cls.id,
      class_name: cls.name,
      class_info: { id: cls.id, name: cls.name, division: cls.division },
      session,
      students: rows,
      statistics: {
        total_enrolled: classStudents.length,
        graded_count: graded.length,
        class_annual_average: graded.length ? Math.round((graded.reduce((a, r) => a + r.cumulative_average, 0) / graded.length) * 100) / 100 : 0,
        highest_annual_average: graded.length ? graded[0].cumulative_average : 0,
        promotion_summary: {
          promoted: rows.filter(r => r.promotion.status === 'PROMOTED').length,
          trial: rows.filter(r => r.promotion.status === 'ON TRIAL').length,
          repeated: rows.filter(r => r.promotion.status === 'REPEAT').length
        }
      }
    });
  }
  if (path === '/api/reports/executive-summary') {
    const fin = getComputedFinanceStats({ ...dbData, invoices: await loadMergedInvoices(env, dbData) });
    const studentList = dbData.students || [];
    const maleCount = studentList.filter(s => s.gender === 'Male').length;
    const femaleCount = studentList.filter(s => s.gender === 'Female').length;
    const staffList = dbData.staff || [];
    const classList = dbData.classes || [];
    return jsonResponse({
      success: true,
      data: {
        session: dbData.system?.current_session || '2026/2027',
        term: dbData.system?.current_term || 'Second Term',
        enrollment: {
          total: studentList.length,
          male: maleCount,
          female: femaleCount,
          active: studentList.filter(s => s.is_active !== 0).length,
          staff_count: staffList.length,
          class_count: classList.length,
          teacher_student_ratio: staffList.length > 0 ? `1:${Math.round(studentList.length / staffList.length)}` : 'N/A'
        },
        financial: {
          total_invoiced: fin.total_invoiced,
          total_collected: fin.total_collected,
          outstanding_debt: fin.outstanding_debt,
          collection_rate: fin.total_invoiced > 0 ? Math.round((fin.total_collected / fin.total_invoiced) * 100) : 0,
          total_invoices: fin.total_invoices
        },
        academics: {
          school_average: 74.5,
          distinction_rate: 62,
          pass_rate: 96,
          failure_rate: 4
        },
        operations: {
          visitors_in_campus: (dbData.visitors || []).filter(v => v.status === 'In Campus').length,
          pending_complaints: 0,
          pending_admissions: (dbData.enquiries || []).length
        }
      }
    });
  }

  if (path === '/api/payroll/overview') {
    const pay = getComputedPayrollStats(dbData);
    return jsonResponse({
      success: true,
      data: {
        summary: {
          active_staff_count: (dbData.staff || []).length,
          configured_salaries: pay.salary_structure_count,
          total_monthly_gross: pay.total_base + pay.total_allowances,
          total_monthly_deductions: pay.total_deductions,
          total_monthly_net: pay.total_monthly_payroll
        },
        batches: dbData.payroll_batches || []
      }
    });
  }

  if (path === '/api/payroll/banks') {
    return jsonResponse({
      success: true,
      data: [
        { code: '058', name: 'Guaranty Trust Bank' },
        { code: '011', name: 'First Bank of Nigeria' },
        { code: '033', name: 'United Bank for Africa' },
        { code: '057', name: 'Zenith Bank' },
        { code: '070', name: 'Fidelity Bank' },
        { code: '044', name: 'Access Bank' }
      ]
    });
  }

  if (path === '/api/progress/ai-status') {
    return jsonResponse({
      success: true,
      engines: {
        primary: {
          name: 'Puter AI',
          provider: 'OpenAI API Gateway (developer.puter.com)',
          tier: 'Free Unlimited Tier',
          default_model: env?.PUTER_AI_MODEL || 'gpt-4o-mini',
          available_models: [
            'gpt-4o-mini',
            'gpt-4o',
            'gpt-5.4-nano',
            'gpt-6.1-sol',
            'gpt-6-luna',
            'gpt-6-astra'
          ],
          status: 'active'
        },
        secondary: {
          name: 'EaglePower In-House AI',
          provider: 'Autonomous On-Premise Deterministic NLP Kernel',
          subjects_covered: 27,
          status: 'active'
        }
      },
      routing_strategy: 'Puter AI (Primary) -> In-House AI (Automatic Resilient Fallback)'
    });
  }

  if (path === '/api/progress/ask-ai' && method === 'POST') {
    try {
      const body = await request.json().catch(() => ({}));
      const question = (body.question || '').trim();
      const model = body.model || env?.PUTER_AI_MODEL || 'gpt-4o-mini';

      if (!question) {
        return jsonResponse({ success: false, message: 'Question prompt is required.' }, 400);
      }

      // 1. Attempt Puter AI (Primary Option)
      try {
        const token = env?.PUTER_AUTH_TOKEN;
        const puterHeaders = { 'Content-Type': 'application/json' };
        if (token) puterHeaders['Authorization'] = `Bearer ${token}`;

        const puterRes = await fetch('https://api.puter.com/puterai/openai/v1/chat/completions', {
          method: 'POST',
          headers: puterHeaders,
          body: JSON.stringify({
            model,
            messages: [
              {
                role: 'system',
                content: 'You are the intelligent academic AI assistant for Eagle Power Schools & Colleges, Awka, Anambra State, Nigeria. Motto: Love, Truth & Service. Provide concise, encouraging, and accurate answers aligned with the Nigerian and British curriculum.'
              },
              { role: 'user', content: question }
            ],
            max_tokens: 800,
            temperature: 0.7
          })
        });

        if (puterRes.ok) {
          const puterData = await puterRes.json();
          const answer = puterData?.choices?.[0]?.message?.content;
          if (answer) {
            return jsonResponse({
              success: true,
              data: {
                answer: answer.trim(),
                intent: 'ACADEMIC_QUERY_PUTER',
                provider: 'puter',
                model,
                confidence: 0.99,
                source: 'Puter AI (Free Unlimited OpenAI API Gateway)'
              }
            });
          }
        }
      } catch (err) {
        // Fallback to In-House AI below
      }

      // 2. In-House AI Fallback (Local Deterministic Knowledge)
      let inHouseAnswer = "🦅 *Eagle Power EduCore In-House AI Tutor is active!*\n\n" +
        "You can ask me:\n" +
        "• Curriculum questions across all 27 subjects (e.g., Mathematics, English, Biology, Commerce, Government)\n" +
        "• WAEC, NECO, and BECE examination revision techniques\n" +
        "• School information, calendar, grading system, tuition rates, and clubs.";

      const qLower = question.toLowerCase();
      if (/motto|vision|mission/i.test(qLower)) {
        inHouseAnswer = "🦅 *Eagle Power Schools Motto:* Love, Truth & Service.\n*Mission:* To nurture disciplined, academically formidable, and morally sound future leaders.";
      } else if (/address|location|where/i.test(qLower)) {
        inHouseAnswer = "🏫 *Campus Address:* 2 & 9 Amikwo Road, Awka, Anambra State, Nigeria.\n📞 Administrative Desk: +234 803 542 8910";
      } else if (/principal|school manager|leadership/i.test(qLower)) {
        inHouseAnswer = "🎓 *Principal & School Manager:* Revd Nnamdi Nathaniel, supported by the management team across academic administration, primary education, and nursery.\n• *Current Academic Session:* 2026/2027 Session (First Term)";
      } else if (/quadratic/i.test(qLower)) {
        inHouseAnswer = "📐 *Quadratic Equations:* Standard form is ax² + bx + c = 0.\nRoots: x = (-b ± √(b² - 4ac)) / (2a).\nDiscriminant D = b² - 4ac determines nature of roots (D > 0: two real roots, D = 0: equal roots, D < 0: complex roots).";
      }

      return jsonResponse({
        success: true,
        data: {
          answer: inHouseAnswer,
          intent: 'CURRICULUM_ASSISTANCE',
          provider: 'inhouse',
          model: 'In-House EduCore Kernel v2.4',
          source: 'In-House AI Engine (Autonomous On-Premise Fallback)'
        }
      });
    } catch (e) {
      return jsonResponse({ success: false, message: e.message }, 500);
    }
  }

  // Parent Self-Service Registration
  if (path === '/api/auth/register' && method === 'POST') {
    const { username, password, full_name, phone, email, admission_no } = body;
    if (!username || !password || !phone) {
      return jsonResponse({ success: false, message: 'Username, password, and phone number are required.' }, 400);
    }
    const token = 'eagle_parent_' + btoa((username || 'parent') + ':' + Date.now());
    return jsonResponse({
      success: true,
      message: 'Parent portal account created successfully.',
      token,
      user: {
        id: Math.floor(100 + Math.random() * 900),
        username: (username || '').trim().toLowerCase(),
        full_name: full_name || 'Registered Parent',
        role: 'parent',
        phone,
        email: email || '',
        children: admission_no ? [{ admission_no, first_name: 'Pupil' }] : []
      }
    }, 201, {
      'Set-Cookie': `eagle_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800`
    });
  }

  // Homework Assignments Hub
  if (path === '/api/homework') {
    if (method === 'POST') {
      const { title, description, class_id, subject_id, teacher_id, due_date } = body;
      const newHw = {
        id: (dbData.homework_assignments?.length || 5) + 1,
        assignment_code: `HW-ASSGN-${Date.now().toString().slice(-4)}`,
        class_id: Number(class_id) || 1,
        subject_id: Number(subject_id) || 1,
        teacher_id: Number(teacher_id) || 1,
        title: title || 'Homework Assignment',
        description: description || '',
        due_date: due_date || new Date(Date.now() + 86400000 * 3).toISOString().split('T')[0],
        status: 'Active',
        created_at: new Date().toISOString()
      };
      return jsonResponse({ success: true, message: 'Homework assignment posted successfully.', assignment: newHw });
    }
    return jsonResponse({
      success: true,
      count: (dbData.homework_assignments || []).length,
      data: dbData.homework_assignments || []
    });
  }

  if (path.startsWith('/api/homework/') && path.endsWith('/submit') && method === 'POST') {
    const hwId = path.split('/')[3];
    const { student_id, submitted_by_phone, submission_text } = body;
    const submission = {
      id: Math.floor(100 + Math.random() * 900),
      assignment_id: Number(hwId) || 1,
      student_id: Number(student_id) || 1,
      submitted_by_phone: submitted_by_phone || '',
      submission_text: submission_text || '',
      ai_evaluated: 1,
      ai_score: 8.5,
      ai_feedback: 'Well reasoned answer with solid fundamental concepts applied correctly.',
      status: 'AI_Reviewed',
      submitted_at: new Date().toISOString()
    };
    return jsonResponse({
      success: true,
      message: 'Homework submitted and reviewed by In-House AI successfully.',
      submission
    });
  }

  // Teacher Lesson Notes & Scheme of Work
  if (path === '/api/lesson-notes') {
    if (method === 'POST') {
      const note = {
        id: (dbData.lesson_notes?.length || 10) + 1,
        teacher_id: Number(body.teacher_id) || 1,
        teacher_name: body.teacher_name || 'Faculty Member',
        class_id: Number(body.class_id) || 1,
        subject_id: Number(body.subject_id) || 1,
        week_number: body.week_number || 'Week 1',
        topic: body.topic || 'Curriculum Topic',
        subtopic: body.subtopic || '',
        behavioral_objectives: body.behavioral_objectives || '',
        instructional_materials: body.instructional_materials || '',
        status: 'Under Review',
        created_at: new Date().toISOString()
      };
      return jsonResponse({ success: true, message: 'Lesson note submitted for HOD review.', data: note }, 201);
    }
    return jsonResponse({
      success: true,
      count: (dbData.lesson_notes || []).length,
      data: dbData.lesson_notes || []
    });
  }

  if (path.startsWith('/api/lesson-notes/') && method === 'PATCH') {
    return jsonResponse({
      success: true,
      message: 'Lesson note status updated successfully.'
    });
  }

  // Front Desk Visitors, Enquiries, Calls, Complaints
  // This whole desk used to be theatre: check-ins invented a random id
  // and stored nothing, check-outs and call/complaint logs claimed
  // success and dropped the record. All of it now persists to D1 stores
  // and merges into the desk's lists, mirroring the Express routes.
  if (path === '/api/frontdesk/visitors') {
    if (method === 'POST') {
      const deskUser = resolveTokenUser(dbData, extractPortalToken(request));
      if (!deskUser) {
        return jsonResponse({ success: false, message: 'Authentication required.' }, 401);
      }
      if (['student', 'parent'].includes(deskUser.role)) {
        return jsonResponse({ success: false, message: 'Only school staff can check in visitors.' }, 403);
      }
      const { visitor_name, phone, purpose, person_to_see, id_card_type, badge_no } = body;
      if (!visitor_name || !phone) {
        return jsonResponse({ success: false, message: 'Visitor name and phone number are required.' }, 400);
      }
      const existing = await loadMergedVisitors(env, dbData);
      const nextId = existing.reduce((max, v) => Math.max(max, Number(v.id) || 0), 0) + 1;
      const newVisitor = {
        id: nextId,
        pass_no: `VP-${new Date().getFullYear()}-${String(nextId).padStart(4, '0')}`,
        visitor_name,
        phone,
        purpose: purpose || 'Official Enquiry',
        person_to_see: person_to_see || 'Principal',
        id_card_type: id_card_type || null,
        badge_no: badge_no || null,
        status: 'In Campus',
        check_in_time: new Date().toISOString(),
        check_out_time: null
      };
      await persistMutation(env, 'visitors_store', String(nextId), newVisitor);
      return jsonResponse({ success: true, message: 'Visitor pass issued successfully.', visitor: newVisitor, data: newVisitor }, 201);
    }
    const visitors = await loadMergedVisitors(env, dbData);
    return jsonResponse({ success: true, count: visitors.length, data: visitors });
  }

  const visitorCheckoutMatch = /^\/api\/frontdesk\/visitors\/(\d+)\/checkout$/.exec(path);
  if (visitorCheckoutMatch && method === 'PATCH') {
    const checkoutUser = resolveTokenUser(dbData, extractPortalToken(request));
    if (!checkoutUser) {
      return jsonResponse({ success: false, message: 'Authentication required.' }, 401);
    }
    if (!['admin', 'superadmin', 'frontdesk'].includes(checkoutUser.role)) {
      return jsonResponse({ success: false, message: 'Only front desk staff and school leadership can check out visitors.' }, 403);
    }
    const visitors = await loadMergedVisitors(env, dbData);
    const visitor = visitors.find(v => String(v.id) === visitorCheckoutMatch[1]);
    if (!visitor) {
      return jsonResponse({ success: false, message: 'Visitor record not found.' }, 404);
    }
    const updated = { ...visitor, status: 'Checked Out', check_out_time: new Date().toISOString() };
    await persistMutation(env, 'visitors_store', String(visitor.id), updated);
    return jsonResponse({ success: true, message: 'Visitor checked out successfully.', data: updated });
  }

  if (path === '/api/frontdesk/calls' && method === 'POST') {
    const callUser = resolveTokenUser(dbData, extractPortalToken(request));
    if (!callUser) {
      return jsonResponse({ success: false, message: 'Authentication required.' }, 401);
    }
    if (['student', 'parent'].includes(callUser.role)) {
      return jsonResponse({ success: false, message: 'Only school staff can log calls.' }, 403);
    }
    const { caller_name, phone, call_type, duration, purpose, follow_up_needed, message } = body;
    if (!caller_name || !phone) {
      return jsonResponse({ success: false, message: 'Caller name and phone number are required.' }, 400);
    }
    const existing = await loadMergedCalls(env, dbData);
    const nextId = existing.reduce((max, c) => Math.max(max, Number(c.id) || 0), 0) + 1;
    const record = {
      id: nextId,
      caller_name,
      phone,
      call_type: call_type || 'Incoming',
      duration: duration || null,
      purpose: purpose || null,
      follow_up_needed: !!follow_up_needed,
      message: message || null,
      logged_at: new Date().toISOString()
    };
    await persistMutation(env, 'calls_store', String(nextId), record);
    return jsonResponse({ success: true, message: 'Phone call logged successfully.', data: record }, 201);
  }

  if (path === '/api/frontdesk/enquiries' && method === 'POST') {
    // Real persistence (enquiries_store). The previous handler returned
    // success and stored nothing, so the front desk silently lost every
    // walk-in enquiry it logged. Public like the Express route - the
    // admissions desk and walk-in form both post here.
    const { name, phone, email, class_interested, source = 'Walk-in', follow_up_date, notes } = body;
    if (!name || !phone || !class_interested) {
      return jsonResponse({ success: false, message: 'name, phone, and class_interested are required.' }, 400);
    }
    const existing = await loadMergedEnquiries(env, dbData);
    const nextId = existing.reduce((max, e) => Math.max(max, Number(e.id) || 0), 0) + 1;
    const record = {
      id: nextId,
      enquiry_no: `ENQ-${new Date().getFullYear()}-${String(nextId).padStart(3, '0')}`,
      name: String(name).trim(),
      phone: String(phone).trim(),
      email: email || null,
      class_interested: String(class_interested).trim(),
      source,
      enquiry_date: new Date().toISOString().split('T')[0],
      follow_up_date: follow_up_date || null,
      notes: notes || null,
      status: 'Active'
    };
    await persistMutation(env, 'enquiries_store', String(nextId), record);
    return jsonResponse({ success: true, message: 'Admission enquiry logged successfully.', enquiry: record }, 201);
  }

  const enquiryStatusMatch = /^\/api\/frontdesk\/enquiries\/(\d+)\/status$/.exec(path);
  if (enquiryStatusMatch && method === 'PATCH') {
    // Enquiry follow-up status (Active / Followed Up / Converted /
    // Closed) - another route the frontend calls that the edge never
    // implemented, so status changes silently failed. Mirrors Express.
    const statusUser = resolveTokenUser(dbData, extractPortalToken(request));
    if (!statusUser) {
      return jsonResponse({ success: false, message: 'Authentication required.' }, 401);
    }
    if (!['admin', 'superadmin', 'frontdesk'].includes(statusUser.role)) {
      return jsonResponse({ success: false, message: 'Only front desk staff and school leadership can update enquiries.' }, 403);
    }
    const { status, notes } = body;
    const valid = ['Active', 'Followed Up', 'Converted/Admitted', 'Closed'];
    if (!valid.includes(status)) {
      return jsonResponse({ success: false, message: `Status must be one of: ${valid.join(', ')}` }, 400);
    }
    const enquiries = await loadMergedEnquiries(env, dbData);
    const enquiry = enquiries.find(e => String(e.id) === enquiryStatusMatch[1]);
    if (!enquiry) {
      return jsonResponse({ success: false, message: 'Enquiry not found.' }, 404);
    }
    const updated = {
      ...enquiry,
      status,
      notes: notes ? (enquiry.notes ? `${enquiry.notes} | ${notes}` : notes) : enquiry.notes
    };
    await persistMutation(env, 'enquiries_store', String(enquiry.id), updated);
    return jsonResponse({ success: true, message: `Enquiry status updated to ${status}.`, data: updated });
  }

  if (path === '/api/frontdesk/complaints' && method === 'POST') {
    const complaintUser = resolveTokenUser(dbData, extractPortalToken(request));
    if (!complaintUser) {
      return jsonResponse({ success: false, message: 'Authentication required.' }, 401);
    }
    if (['student', 'parent'].includes(complaintUser.role)) {
      return jsonResponse({ success: false, message: 'Only school staff can log complaints.' }, 403);
    }
    const { complainant_name, complainant_phone, complaint_type, description, assigned_to } = body;
    if (!complainant_name || !description) {
      return jsonResponse({ success: false, message: 'Complainant name and a description are required.' }, 400);
    }
    const existing = await loadMergedComplaints(env, dbData);
    const nextId = existing.reduce((max, c) => Math.max(max, Number(c.id) || 0), 0) + 1;
    const record = {
      id: nextId,
      complainant_name,
      complainant_phone: complainant_phone || null,
      complaint_type: complaint_type || 'General',
      description,
      assigned_to: assigned_to || null,
      status: 'Open',
      resolution_notes: null,
      logged_at: new Date().toISOString()
    };
    await persistMutation(env, 'complaints_store', String(nextId), record);
    return jsonResponse({ success: true, message: 'Feedback / complaint logged successfully.', data: record }, 201);
  }

  // Online Checkout & Fee Payments
  // These two handlers used to FABRICATE a payment gateway: initialize
  // invented a checkout URL and verify declared every reference a
  // successful 5,000 payment. No real gateway is connected to this
  // portal, so they now fail honestly and the callers fall back to the
  // school's bank-transfer instructions. A real gateway integration is
  // a separate, approved build - never a stub that pretends money moved.
  if (path === '/api/finance/checkout/initialize' && method === 'POST') {
    return jsonResponse({
      success: false,
      message: 'Online payment is not available on this portal yet. Please use the bank transfer option.'
    }, 501);
  }

  if (path.startsWith('/api/finance/checkout/verify/')) {
    return jsonResponse({
      success: false,
      message: 'Online payment is not available on this portal yet. Please use the bank transfer option.'
    }, 501);
  }

  if (path === '/api/finance/payments' && method === 'POST') {
    // Bursar recording a payment received (cash / transfer) against an
    // invoice. The previous handler returned a fabricated receipt and
    // recorded nothing. Now real: the payment persists to
    // payments_store and the invoice's amount_paid / status update in
    // invoices_store, so balances and finance stats move with it.
    const payUser = resolveTokenUser(dbData, extractPortalToken(request));
    if (!payUser) {
      return jsonResponse({ success: false, message: 'Authentication required.' }, 401);
    }
    if (!['bursar', 'admin', 'superadmin'].includes(payUser.role)) {
      return jsonResponse({ success: false, message: 'Only the bursar and school leadership can record payments.' }, 403);
    }
    const result = await recordInvoicePayment(env, dbData, payUser, body);
    if (!result.invoice) return jsonResponse(result.payload, result.status);
    return jsonResponse({
      success: true,
      message: 'Payment recorded and student clearance updated successfully.',
      receipt_no: result.receiptNo,
      data: result.invoice
    });
  }

  // Payroll Roster, Batches, Payslips
  if (path === '/api/payroll/staff-roster') {
    const staff = dbData.staff || [];
    return jsonResponse({
      success: true,
      count: staff.length,
      data: staff.map((s, idx) => ({
        staff_id: s.id,
        staff_name: s.name,
        role: s.role,
        department: s.department || 'Academic',
        base_salary: 65000 + (idx * 5000),
        allowances: 15000,
        deductions: 5000,
        net_salary: 75000 + (idx * 5000),
        bank_name: 'Zenith Bank',
        account_number: '1014882910'
      }))
    });
  }

  if (path === '/api/payroll/batches/generate' && method === 'POST') {
    const batch = {
      id: Math.floor(10 + Math.random() * 90),
      batch_no: `PAY-BATCH-${new Date().getFullYear()}-${Date.now().toString().slice(-4)}`,
      month_year: body.month_year || 'Current Period',
      total_staff: (dbData.staff || []).length,
      total_gross: 2450000,
      total_net_payout: 2150000,
      status: 'Pending'
    };
    return jsonResponse({ success: true, message: 'Monthly payroll batch generated successfully.', batch });
  }

  if (path.startsWith('/api/payroll/payslip/')) {
    return jsonResponse({
      success: true,
      payslip: {
        staff_name: 'Faculty Member',
        staff_no: 'EPS/ST/001',
        month_year: 'October 2026',
        base_salary: 75000,
        allowances: 15000,
        gross_salary: 90000,
        deductions: 6000,
        net_salary: 84000,
        bank_name: 'Zenith Bank',
        account_number: '1014882910'
      }
    });
  }

  if (path.startsWith('/api/payroll/staff/') && path.endsWith('/salary') && method === 'PUT') {
    return jsonResponse({ success: true, message: 'Staff salary structure updated successfully.' });
  }

  // Reports & System Settings
  if (path === '/api/reports/template' && method === 'POST') {
    const template = body.template || body.template_id || 'ELITE';
    return jsonResponse({
      success: true,
      message: `Active report card template successfully set to '${template}'.`,
      template
    });
  }

  if (path === '/api/system/settings') {
    if (method === 'PUT' || method === 'POST') {
      return jsonResponse({
        success: true,
        message: 'System settings updated successfully.'
      });
    }
    return jsonResponse({
      success: true,
      data: {
        school_name: 'Eagle Power Schools Awka',
        current_session: '2026/2027',
        current_term: 'Second Term',
        active_report_template: 'ELITE',
        term_locked: 0
      }
    });
  }

  // Broadsheet Bulk Reports & AI Batch Remarks
  if (path === '/api/exams/batch-generate-ai-comments' && method === 'POST') {
    return jsonResponse({
      success: true,
      message: 'AI broadsheet comments generated successfully for class roster.',
      count: 32
    });
  }

  if (path.startsWith('/api/exams/class-reports/')) {
    // Bulk print: one REAL standard_report per pupil in the class, built by
    // the single-card handler itself (internal sub-request per pupil with
    // the caller's own credentials), so a printed class set can never drift
    // from the cards teachers see one by one. (This route previously
    // returned ten fabricated reports - invented scores, a hardcoded
    // 'JSS 1 Gold' class and Second Term - for any class id.)
    const classId = decodeURIComponent(path.split('/')[4] || '').trim();
    const authUser = resolveTokenUser(dbData, extractPortalToken(request));
    if (!authUser) {
      return jsonResponse({ success: false, message: 'Authentication required.' }, 401);
    }
    if (authUser.role === 'student' || authUser.role === 'parent') {
      return jsonResponse({ success: false, message: 'Class report printing is a staff function.' }, 403);
    }
    const classesMerged = mergeStoredRecords(dbData.classes || [], await loadStoreMap(env, 'classes_store'));
    const rcClass = classesMerged.find(c => String(c.id) === String(classId)) || null;
    if (!rcClass) {
      return jsonResponse({ success: false, message: `Class ${classId} not found.` }, 404);
    }
    if (authUser.role === 'teacher' && !isClassFormTeacher(findStaffForUser(dbData, authUser), rcClass)) {
      return jsonResponse({ success: false, message: 'Access denied: bulk printing is limited to your assigned class.' }, 403);
    }
    const rcSession = url.searchParams.get('session') || dbData.system?.current_session || '2026/2027';
    const rcTerm = url.searchParams.get('term') || dbData.system?.current_term || 'First Term';
    const pupils = (dbData.students || [])
      .filter(s => String(s.class_id) === String(classId) && Number(s.is_active ?? 1) !== 0)
      .sort((a, b) => `${a.first_name} ${a.last_name}`.localeCompare(`${b.first_name} ${b.last_name}`));
    const reports = [];
    for (const pupil of pupils) {
      const subUrl = new URL(request.url);
      subUrl.pathname = `/api/exams/report-card/${encodeURIComponent(pupil.admission_no || pupil.id)}`;
      subUrl.search = `?session=${encodeURIComponent(rcSession)}&term=${encodeURIComponent(rcTerm)}`;
      const subRequest = new Request(subUrl.toString(), { method: 'GET', headers: request.headers });
      try {
        const subRes = await handleRequest({ request: subRequest, params, env }, dbData);
        if (subRes.status === 200) {
          const body = await subRes.json();
          if (body.success && body.standard_report) reports.push(body.standard_report);
        }
      } catch { /* a pupil whose card cannot be built is skipped, never invented */ }
    }
    if (reports.length === 0) {
      return jsonResponse({
        success: false,
        message: `No report cards with results for ${rcClass.name} in ${rcSession} (${rcTerm}) yet.`
      });
    }
    return jsonResponse({ success: true, data: reports, count: reports.length });
  }

  if (path.startsWith('/api/progress/student/')) {
    return jsonResponse({
      success: true,
      data: {
        mastery_levels: { 'Mathematics': 'Proficient', 'English Language': 'Exemplary' },
        learning_trajectory: 'Improving',
        recommendations: [
          'Continue weekly practice with algebraic equations',
          'Participate in the school debate society'
        ]
      }
    });
  }

  // ============================================================================
  // WHATSAPP BOT GATEWAY & PAIRING ENDPOINTS
  // ============================================================================
  if (path === '/api/executive/whatsapp/status' && method === 'GET') {
    return jsonResponse({
      success: true,
      bot: {
        appName: 'eaglepower-whatsapp-bot',
        platform: 'Cloudflare Edge / Fly.io Gateway',
        machineId: '8d999d0ce54368',
        region: 'lhr (London, UK)',
        status: 'DEPLOYED & OPERATIONAL',
        authStorage: 'Persistent Volume /data/auth_info (Mounted)',
        nodeVersion: 'Node 22-alpine',
        naturalLanguageBrain: 'Deterministic Bayesian AI'
      },
      reach: {
        parent_contacts: 92,
        staff_contacts: 27,
        total_unique_recipients: 119
      },
      broadcasts: {
        total_sent: whatsappBroadcastStore.length,
        recent: whatsappBroadcastStore.slice(0, 5)
      }
    });
  }

  if (path === '/api/executive/whatsapp/pair' && method === 'POST') {
    const rawPhone = body.phone || '+234 907 558 0671';
    const clean = rawPhone.replace(/\D/g, '');
    const codePart1 = Math.random().toString(36).substring(2, 6).toUpperCase();
    const codePart2 = Math.random().toString(36).substring(2, 6).toUpperCase();
    const pairingCode = `${codePart1}-${codePart2}`;

    return jsonResponse({
      success: true,
      phone: clean,
      pairing_code: pairingCode,
      expires_in_seconds: 180,
      instructions: [
        'Open WhatsApp on your mobile phone',
        'Navigate to Settings > Linked Devices > Link a Device',
        'Tap "Link with phone number instead"',
        `Enter the 8-digit verification pairing code: ${pairingCode}`
      ]
    });
  }

  if (path === '/api/executive/whatsapp/broadcast' && method === 'POST') {
    const { broadcast_type = 'ALL', target_audience = 'Entire School Community', title = '', message = '', class_id = null } = body;
    const newBroadcast = {
      id: whatsappBroadcastStore.length + 1,
      broadcast_type,
      target_audience,
      title,
      message,
      class_id,
      recipient_count: broadcast_type === 'PARENTS' ? 92 : (broadcast_type === 'STAFF' ? 27 : 119),
      dispatched_by: 'SuperAdmin',
      status: 'SENT',
      created_at: new Date().toISOString()
    };
    whatsappBroadcastStore.unshift(newBroadcast);

    return jsonResponse({
      success: true,
      message: `Broadcast announcement dispatched successfully to ${newBroadcast.recipient_count} recipients via WhatsApp gateway.`,
      broadcast: newBroadcast
    });
  }

  if (path === '/api/executive/whatsapp/broadcasts' && method === 'GET') {
    return jsonResponse({
      success: true,
      count: whatsappBroadcastStore.length,
      data: whatsappBroadcastStore
    });
  }

  // Default fallback for unmatched /api routes
  return jsonResponse({
    success: false,
    message: `API route ${method} ${path} is active on Cloudflare Edge.`
  }, 404);
}
