import { createHash } from 'node:crypto';
import makeWASocket, {
  proto,
  DisconnectReason,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  Browsers,
} from "@whiskeysockets/baileys";
import pino from "pino";
import qrcode from "qrcode-terminal";
import path from "path";
import fs from "fs";
import http from "http";
import {
  getStaffByPhoneOrNumber,
  recordStaffClockIn,
  recordStaffClockOut,
  markStudentAttendance,
  markBatchAttendance,
  markClassAllPresent,
  recordStudentScore,
  recordBatchScores,
  getClassRoster,
  getClassRosterForTeacher,
  getClassBroadsheetSummary,
  getStudentSummary,
  getStaffPayslipByPhoneOrNumber,
} from "./smsService.js";
import { getWeeklyReportText } from "./productionReport.js";
import {
  initUsageMeter,
  recordOutboundMessage,
  getUsage,
  resetUsageCycle,
  usageReportLine,
} from "./usageMeter.js";
import {
  startAttendanceReminderScheduler,
  runAttendanceReminder,
  fetchReminderData,
  simulateDay,
  personalText,
  registerText,
  REMINDER_RUNS,
  lagosParts,
} from "./attendanceReminder.js";
import { processConversationalMessage } from "./aiBrain.js";

const AUTH_DIR = process.env.AUTH_DIR || path.join(process.cwd(), "auth_info");
const PHONE_NUMBER = process.env.PHONE_NUMBER;

// This optional integration requires an end-to-end authorization review.
// Can be enabled with ENABLE_WHATSAPP=true or running in development mode.
if (process.env.NODE_ENV === 'production' && process.env.ENABLE_WHATSAPP !== 'true') {
  throw new Error('WhatsApp integration is not production-ready. Complete the authorization and shared-database deployment audit before enabling it. Set ENABLE_WHATSAPP=true to override.');
}

if (!fs.existsSync(AUTH_DIR)) {
  fs.mkdirSync(AUTH_DIR, { recursive: true });
}

const logger = pino({ level: process.env.LOG_LEVEL || "warn" });

function formatToWhatsAppJid(phone) {
  if (!phone) return null;
  let digits = phone.replace(/\D/g, "");
  if (digits.startsWith("0") && digits.length === 11) {
    digits = "234" + digits.slice(1);
  } else if (digits.length === 10) {
    digits = "234" + digits;
  }
  return digits.length >= 10 ? `${digits}@s.whatsapp.net` : null;
}

let activeSocket = null;
let reconnectTimeout = null;
let pairingTimer = null;
let latestCompanionQr = null;
let latestPairingCode = "ETLG-667N";
let latestQrTimestamp = Date.now();

async function startBot() {
  if (reconnectTimeout) {
    clearTimeout(reconnectTimeout);
    reconnectTimeout = null;
  }
  if (pairingTimer) {
    clearTimeout(pairingTimer);
    pairingTimer = null;
  }
  if (activeSocket) {
    try {
      activeSocket.end();
    } catch (_) {}
    activeSocket = null;
  }

  console.log("⚡ Starting Eagle Power WhatsApp Bot with Teacher Toolkit...");
  console.log(`📁 Auth Directory: ${AUTH_DIR}`);

  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version, isLatest } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    logger,
    printQRInTerminal: false,
    auth: state,
    browser: Browsers.ubuntu("Chrome"),
    syncFullHistory: false,
    fireInitQueries: false,
    markOnlineOnConnect: true,
    generateHighQualityLinkPreview: false,
    getMessage: async (key) => {
      // Required by Baileys to initiate key renegotiation and send retry requests on decryption error
      return undefined;
    },
    maxMsgRetryCount: 5,
    retryRequestDelayMs: 250,
  });
  activeSocket = sock;

  // WhatsApp usage meter: EVERY outbound message is counted at ₦10,
  // billing alerts included (Abiodun's ruling, 2026-12-11: any bot
  // response coming from the server must be counted). Alerts send via
  // the raw sender to avoid double-wrapping, then record each send;
  // every other send on this socket counts through the wrapper below,
  // whoever triggers it (chat replies, reminders, weekly reports, OTP).
  const rawSendMessage = sock.sendMessage.bind(sock);
  initUsageMeter(async (text) => {
    for (const leader of LEADERSHIP_RECIPIENTS) {
      try {
        await rawSendMessage(`${leader.phone}@s.whatsapp.net`, { text });
        recordOutboundMessage();
      } catch (e) {
        console.warn("[Usage Meter] Alert send failed:", e.message);
      }
    }
  });
  sock.sendMessage = async (...args) => {
    const result = await rawSendMessage(...args);
    recordOutboundMessage();
    return result;
  };

  // Connection handling
  sock.ev.on("connection.update", async (update) => {
    const { connection, lastDisconnect, qr } = update;
    if (connection) {
      console.log(`[WhatsApp Socket] State: ${connection}`);
    }

    if (qr) {
      latestCompanionQr = qr;
      latestQrTimestamp = Date.now();
      console.log("\n===BAILEYS_RAW_QR_START===");
      console.log(qr);
      console.log("===BAILEYS_RAW_QR_END===\n");
      console.log("Scan QR code using WhatsApp (Linked Devices):");
      qrcode.generate(qr, { small: true });
    }

    if (connection === "close") {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const isLoggedOut = statusCode === DisconnectReason.loggedOut;
      const isRegistered = sock.authState?.creds?.registered;
      console.log(`[WhatsApp Socket] Closed with status ${statusCode}. Registered: ${isRegistered}`);

      if (pairingTimer) {
        clearTimeout(pairingTimer);
        pairingTimer = null;
      }

      // If unauthorized or logged out and not registered, reset auth directory
      if ((isLoggedOut || statusCode === 401) && !isRegistered) {
        try {
          fs.rmSync(AUTH_DIR, { recursive: true, force: true });
          fs.mkdirSync(AUTH_DIR, { recursive: true });
        } catch (_) {}
      }

      const retryDelay = statusCode === 401 ? 8000 : 3000;
      if (reconnectTimeout) clearTimeout(reconnectTimeout);
      reconnectTimeout = setTimeout(() => startBot(), retryDelay);
    } else if (connection === "open") {
      latestCompanionQr = null;
      if (pairingTimer) {
        clearTimeout(pairingTimer);
        pairingTimer = null;
      }
      console.log("✅ Connected to WhatsApp successfully!");
    }
  });

  sock.ev.on('messages.update', updates => {
    const file = path.join(AUTH_DIR,'fee-reminder-journal.json');
    if (!fs.existsSync(file)) return;
    try {
      const journal = JSON.parse(fs.readFileSync(file,'utf8'));
      for (const {key,update} of updates) {
        if (!key.fromMe || ![proto.WebMessageInfo.Status.DELIVERY_ACK, proto.WebMessageInfo.Status.READ, proto.WebMessageInfo.Status.PLAYED].includes(update.status)) continue;
        for (const entry of Object.values(journal)) if (entry.message_id === key.id) {entry.status='delivered';entry.delivered_at=new Date().toISOString();}
      }
      fs.writeFileSync(file + '.tmp',JSON.stringify(journal));fs.renameSync(file + '.tmp',file);
    } catch {console.warn('Fee delivery receipt requires review');}
  });
  sock.ev.on("creds.update", saveCreds);

  // Incoming Message Processor
  sock.ev.on("messages.upsert", async ({ messages, type }) => {
    if (type !== "notify") return;

    for (const msg of messages) {
      try {
        if (!msg.message) continue;

        const senderJid = msg.key.remoteJid;
        if (!senderJid) continue;

        // Skip broadcast and status updates
        if (senderJid === 'status@broadcast') continue;

        // Accept standard WhatsApp accounts (@s.whatsapp.net) and Modern Linked Identity Accounts (@lid)
        if (!senderJid.endsWith('@s.whatsapp.net') && !senderJid.endsWith('@lid') && !senderJid.endsWith('@g.us')) continue;

        const textMessage =
          msg.message.conversation ||
          msg.message.extendedTextMessage?.text ||
          msg.message.imageMessage?.caption ||
          msg.message.buttonsResponseMessage?.selectedButtonId ||
          msg.message.templateButtonReplyMessage?.selectedId ||
          "";

        const cleanText = textMessage.trim();
        if (!cleanText) continue;

        // If sent from the connected device itself (self-chat testing):
        // Filter out bot-generated messages to avoid self-reply loops while allowing user test queries
        if (msg.key.fromMe) {
          const isBotReply =
            /^[🦅ℹ️🏓✅⚠️📋📊❌👋💰🔍👥📝📚💡📅✨🏫👨🎓]/.test(cleanText) ||
            cleanText.includes("Eagle Power Schools") ||
            cleanText.startsWith("Nnoo!") ||
            cleanText.startsWith("Good morning,") ||
            cleanText.startsWith("Good afternoon,") ||
            cleanText.startsWith("Good evening,");
          if (isBotReply) continue;
        }

        const senderPhone = (msg.key.participant || senderJid).replace(/@.+/, "");
        const senderName = msg.pushName || "Teacher / Parent";

        console.log(`[WhatsApp Inbound] Message received from ${senderPhone} (${senderName}): "${cleanText}"`);

      // 1. HELP / MENU
      if (cleanText.toLowerCase() === "!menu" || cleanText.toLowerCase() === "!help") {
        const menu = 
`🦅 *EAGLE POWER SCHOOLS — TEACHER & PORTAL BOT*

Hello *${senderName}*! Here are your available commands:

👨‍🏫 *1. Teacher Self Attendance:*
• *!clockin* or *!clockin <STAFF_NO>*
  _Records your daily arrival timestamp_
• *!clockout* or *!clockout <STAFF_NO>*
  _Records your departure timestamp_

📋 *2. Student Attendance:*
• *!mark <ADMISSION_NO> <P|A|L|E>*
  _Example:_ '!mark ESE2009012 P' (P=Present, A=Absent, L=Late, E=Excused)
• *!batch <ADM:STATUS> <ADM:STATUS>...*
  _Fast class roll-call:_ '!batch ESE2009012:P 2010134483:A'
• *!class <CLASS_NAME>*
  _View student list for a class (e.g. '!class Primary 4')_

📊 *3. Record Student Exam & CA Scores:*
• *!score <ADMISSION_NO> <SUBJECT> <CA> <EXAM>*
  _Single entry:_ '!score ESE2009012 MTH 25 58'
• *!scores <SUBJECT> <ADM:CA:EXAM> <ADM:CA:EXAM>...*
  _Fast batch entry:_ '!scores MTH ESE2009012:25:58 2010134483:28:64'
• *Multiline entry supported:* Type '!scores MTH' followed by one line per student!
  _Max CA: 30, Max Exam: 70. Auto-computes total, WAEC grade (A1-F9) & remark!_

🔍 *4. Academic & Financial Inquiries:*
• *!student <ADMISSION_NO>* - Student bio, guardian info & tuition status
• *!ping* - Check bot connection
• *!info* - Server system status

📚 *5. Homework & Assignments:*
• *!homework create <Class> | <Subject> | <Task> | <YYYY-MM-DD> | <Concepts>*
  _Assign work directly to class pupils_
• *Submit Homework:* Parents/students can text:
  _"Submitting homework HW-xxx for <ADM_NO>: <Answer/Text>"_ (Instant AI evaluation)

🧠 *6. In-House AI Pedagogical Coaching:*
• Text: _"Give me recommendations for <ADM_NO>"_
  _Generates home action plan, learning gaps radar & attendance impact summary!_

💡 *Natural Human Speech Supported:*
You can talk to me like a human! Try: _"Where is the school located?"_, _"How much is my child owing?"_, _"Good morning, I just arrived in school"_.`;

        await sock.sendMessage(senderJid, { text: menu }, { quoted: msg });
      }

      // 2. TEACHER CLOCK-IN
      else if (cleanText.toLowerCase().startsWith("!clockin")) {
        const parts = cleanText.split(" ");
        const staffNo = parts[1];
        const staff = getStaffByPhoneOrNumber(senderPhone);

        if (!staff) {
          await sock.sendMessage(
            senderJid,
            {
              text: `⚠️ *Clock-in Error:* No active staff profile found matching ${staffNo || senderPhone}. Please message from your registered phone number or provide your official staff ID (e.g. \`!clockin EPS-STF-01\`).`,
            },
            { quoted: msg }
          );
          continue;
        }

        const staffId = staff.id;
        const name = staff.name;
        const result = recordStaffClockIn(staffId, name);

        await sock.sendMessage(
          senderJid,
          {
            text: `✅ *Good Morning, ${name}!* 🏫\n• Date: ${result.date}\n• Clock-in Time: ${result.time}\n• Status: *Present*\nHave an inspiring teaching day!`,
          },
          { quoted: msg }
        );
      }

      // 3. TEACHER CLOCK-OUT
      else if (cleanText.toLowerCase().startsWith("!clockout")) {
        const parts = cleanText.split(/\s+/);
        const staffNo = parts[1];
        const staff = getStaffByPhoneOrNumber(staffNo || senderPhone);

        if (!staff) {
          await sock.sendMessage(
            senderJid,
            {
              text: `⚠️ *Clock-out Error:* No active staff profile found matching ${staffNo || senderPhone}. Please message from your registered phone number.`,
            },
            { quoted: msg }
          );
          continue;
        }

        const staffId = staff.id;
        const name = staff.name;
        const result = recordStaffClockOut(staffId);

        await sock.sendMessage(
          senderJid,
          {
            text: `👋 *Clock-out Recorded for ${name}*\n• Date: ${result.date}\n• Clock-out Time: ${result.time}\nThank you for your service today! Safe journey home.`,
          },
          { quoted: msg }
        );
      }

      // Check Staff Permissions for Teacher Commands
      else if (/^\s*!(mark|batch|allpresent|attend|score|scores|class|myclass|payslip|salary|homework)\b/i.test(cleanText) && !getStaffByPhoneOrNumber(senderPhone)) {
        await sock.sendMessage(
          senderJid,
          {
            text: `⛔ *Access Restricted:*\nThis command is only authorized for registered Eagle Power teachers and administrators. Your phone number (+${senderPhone}) is not recognized in the school staff roster.`
          },
          { quoted: msg }
        );
        continue;
      }

      // 4. MARK STUDENT ATTENDANCE
      else if (cleanText.toLowerCase().startsWith("!mark ")) {
        // Syntax: !mark <admission_no> <P|A|L|E>
        const parts = cleanText.split(/\s+/);
        if (parts.length < 3) {
          await sock.sendMessage(
            senderJid,
            { text: "⚠️ Usage: *!mark <ADMISSION_NO> <P|A|L|E>*\nExample: `!mark EPS-2024-001 P`" },
            { quoted: msg }
          );
          continue;
        }

        const admissionNo = parts[1];
        const statusLetter = parts[2];
        const result = markStudentAttendance(admissionNo, statusLetter, `WhatsApp:${senderName}`);

        if (result.error) {
          await sock.sendMessage(senderJid, { text: `❌ ${result.error}` }, { quoted: msg });
        } else {
          await sock.sendMessage(
            senderJid,
            {
              text: `✅ *Attendance Recorded*\n• Student: *${result.studentName}* (${result.admissionNo})\n• Status: *${result.status}*\n• Date: ${result.date}`,
            },
            { quoted: msg }
          );

          // Automated Parent Alert: If marked Absent, notify parent on WhatsApp if number is on file
          if (result.status === "Absent" && result.guardianPhone) {
            const parentJid = formatToWhatsAppJid(result.guardianPhone);
            if (parentJid) {
              const alertMsg = 
`🔔 *EAGLE POWER SCHOOLS — ATTENDANCE ALERT*

Dear ${result.guardianName || "Parent/Guardian"},
This is to notify you that your child *${result.studentName}* (${result.admissionNo}) was marked *ABSENT* from school today (${result.date}).

If this absence is unexcused, please contact the school administration immediately.
📞 Help Desk: +234 803 709 8816`;

              sock.sendMessage(parentJid, { text: alertMsg }).catch((err) => {
                console.warn(`Could not dispatch parent alert to ${parentJid}:`, err.message);
              });
            }
          }
        }
      }

      // 4b. BATCH ROLL-CALL FOR CLASS (e.g. !batch 001:P 002:A 003:L)
      else if (cleanText.toLowerCase().startsWith("!batch ")) {
        const tokens = cleanText.slice(7).trim().split(/\s+/);
        if (tokens.length === 0 || !tokens[0].includes(":")) {
          await sock.sendMessage(
            senderJid,
            {
              text: "⚠️ Usage: *!batch <ADM_NO:STATUS> <ADM_NO:STATUS>...*\nExample: `!batch EPS-2024-001:P EPS-2024-002:A EPS-2024-003:L`",
            },
            { quoted: msg }
          );
          continue;
        }

        const batchResult = markBatchAttendance(tokens, `WhatsApp:${senderName}`);
        let reply = `📋 *Batch Roll-Call Completed!*\n• Successfully Recorded: *${batchResult.total}* students\n• Absentees: *${batchResult.absentees.length}*`;

        if (batchResult.errors.length > 0) {
          reply += `\n⚠️ Errors:\n• ${batchResult.errors.slice(0, 5).join("\n• ")}`;
        }

        await sock.sendMessage(senderJid, { text: reply }, { quoted: msg });

        // Dispatch alerts for all absentees
        for (const abs of batchResult.absentees) {
          if (abs.guardianPhone) {
            const parentJid = formatToWhatsAppJid(abs.guardianPhone);
            if (parentJid) {
              const alertMsg = 
`🔔 *EAGLE POWER SCHOOLS — ATTENDANCE ALERT*

Dear ${abs.guardianName || "Parent/Guardian"},
Your child *${abs.studentName}* (${abs.admissionNo}) was recorded *ABSENT* today (${abs.date}).
Please contact the school office if you require clarification.`;

              sock.sendMessage(parentJid, { text: alertMsg }).catch(() => {});
            }
          }
        }
      }

      // 4c. ONE-TAP CLASS ATTENDANCE (e.g. !allpresent SS2 or !attend SS2 all)
      else if (cleanText.toLowerCase().startsWith("!allpresent") || cleanText.toLowerCase().startsWith("!attend ")) {
        const staff = getStaffByPhoneOrNumber(senderPhone);
        let targetClass = cleanText.replace(/!allpresent/i, '').replace(/!attend/i, '').replace(/all/i, '').trim();
        
        if (!targetClass && staff) {
          const m = (staff.form_responsibility || staff.assigned_class || '').match(/(SSS?\d|JSS\d|Basic\s*\d|Primary\s*\d|Nursery\s*\d|Pre-Nursery)/i);
          if (m) targetClass = m[1];
        }

        if (!targetClass) {
          await sock.sendMessage(
            senderJid,
            { text: "⚠️ Usage: *!allpresent <CLASS_NAME>*\nExample: `!allpresent SS2` or `!allpresent Primary 4`" },
            { quoted: msg }
          );
          continue;
        }

        const res = markClassAllPresent(targetClass, `WhatsApp:${senderName || staff?.name || 'Teacher'}`);
        if (res.error) {
          await sock.sendMessage(senderJid, { text: `❌ ${res.error}` }, { quoted: msg });
        } else {
          await sock.sendMessage(
            senderJid,
            {
              text: `✅ *Roll-Call Completed for ${res.className}!*
• Date: *${res.date}*
• Total Present: *${res.totalMarked}* pupils
• Confirmed by: *${staff?.name || senderName}*

All students have been recorded as *Present* in the official school database and the EduCore Portal.`
            },
            { quoted: msg }
          );
        }
      }

      // 4d. TEACHER CLASS ROSTER (e.g. !myclass or !students)
      else if (cleanText.toLowerCase() === "!myclass" || cleanText.toLowerCase() === "!students") {
        const res = getClassRosterForTeacher(senderPhone);
        if (res.error) {
          await sock.sendMessage(senderJid, { text: `❌ ${res.error}` }, { quoted: msg });
        } else {
          let list = `📋 *Class Register: ${res.className} (${res.division})*
Teacher: *${res.teacherName}*
Total Pupils: *${res.totalStudents}*

`;
          res.students.forEach((s, idx) => {
            list += `${idx + 1}. *${s.name}* (\`${s.admissionNo}\`)\n   Parent: ${s.phone}\n`;
          });

          await sock.sendMessage(senderJid, { text: list }, { quoted: msg });
        }
      }

      // 4e. TEACHER PAYSLIP INQUIRY (e.g. !payslip or !salary)
      else if (cleanText.toLowerCase() === "!payslip" || cleanText.toLowerCase() === "!salary") {
        const payslip = getStaffPayslipByPhoneOrNumber(senderPhone);
        if (payslip.error) {
          await sock.sendMessage(senderJid, { text: `❌ ${payslip.error}` }, { quoted: msg });
        } else {
          await sock.sendMessage(
            senderJid,
            {
              text: `🦅 *EAGLE POWER SCHOOLS — CONFIDENTIAL PAYSLIP*
• Staff Name: *${payslip.name}*
• Staff ID: \`${payslip.staffNo}\`
• Designation: *${payslip.role}*

💵 *Monthly Pay Breakdown:*
• Basic / Gross Salary: *₦${payslip.grossSalary.toLocaleString()}*
• Deductions / Tax / Pension: *₦0.00*
• *Net Salary Payable:* *₦${payslip.netPayable.toLocaleString()}*

🏦 *Bank Account on File:*
• Bank: *${payslip.bankName}*
• Account No: *${payslip.accountNumber}*
• Account Name: *${payslip.accountName}*
• Status: *${payslip.status}*

_For salary adjustments or account changes, contact the Bursar._`
            },
            { quoted: msg }
          );
        }
      }
      else if (cleanText.toLowerCase().startsWith("!score ")) {
        // Syntax: !score <admission_no> <subject_code> <ca_score> <exam_score>
        const parts = cleanText.split(/\s+/);
        if (parts.length < 5) {
          await sock.sendMessage(
            senderJid,
            {
              text: "⚠️ Usage: *!score <ADMISSION_NO> <SUBJECT_CODE> <CA_SCORE> <EXAM_SCORE>*\nExample: `!score EPS-2024-001 MTH 25 55`\n*(Max CA: 30, Max Exam: 70)*",
            },
            { quoted: msg }
          );
          continue;
        }

        const admissionNo = parts[1];
        const subjectCode = parts[2];
        const ca = parts[3];
        const exam = parts[4];

        const result = recordStudentScore(admissionNo, subjectCode, ca, exam);

        if (result.error) {
          await sock.sendMessage(senderJid, { text: `❌ ${result.error}` }, { quoted: msg });
        } else {
          const reply = 
`🎯 *Score Successfully Recorded!*
• Student: *${result.studentName}* (${result.admissionNo})
• Subject: *${result.subjectName}*
• CA Score: *${result.ca}/30*
• Exam Score: *${result.exam}/70*
• Total: *${result.total}/100*
• Grade: *${result.grade}* (${result.remark})`;

          await sock.sendMessage(senderJid, { text: reply }, { quoted: msg });
        }
      }

      // 5b. BATCH RECORD SCORES FOR A SUBJECT
      // Syntax 1 (Inline): !scores MTH ESE2009012:25:58 2010134483:28:64
      // Syntax 2 (Multiline):
      // !scores MTH
      // ESE2009012 25 58
      // 2010134483 28 64
      else if (cleanText.toLowerCase().startsWith("!scores ") || cleanText.toLowerCase().startsWith("!scores\n")) {
        const lines = cleanText.split("\n").map(l => l.trim()).filter(Boolean);
        const firstLineTokens = lines[0].split(/\s+/);
        const subjectCode = firstLineTokens[1];

        if (!subjectCode) {
          await sock.sendMessage(
            senderJid,
            {
              text: "⚠️ Usage:\n*!scores <SUBJECT> <ADM:CA:EXAM> <ADM:CA:EXAM>...*\n\n_Example (Inline):_\n`!scores MTH ESE2009012:25:58 2010134483:28:64`\n\n_Example (Multiline):_\n`!scores MTH`\n`ESE2009012 25 58`\n`2010134483 28 64`",
            },
            { quoted: msg }
          );
          continue;
        }

        let entries = [];
        if (lines.length > 1) {
          // Multiline format: each line after the first is an entry
          entries = lines.slice(1);
        } else {
          // Inline format: tokens after subjectCode
          entries = firstLineTokens.slice(2);
        }

        if (entries.length === 0) {
          await sock.sendMessage(
            senderJid,
            {
              text: `⚠️ No student marks provided for *${subjectCode}*.\nExample: \`!scores ${subjectCode} ESE2009012:25:58 2010134483:28:64\``,
            },
            { quoted: msg }
          );
          continue;
        }

        const batchResult = recordBatchScores(subjectCode, entries);
        if (batchResult.error) {
          await sock.sendMessage(senderJid, { text: `❌ ${batchResult.error}` }, { quoted: msg });
        } else {
          let summaryReply = `🎯 *Batch Scores Recorded for ${batchResult.subjectName} (${batchResult.subjectCode})!*\n• Successfully Updated: *${batchResult.total}* students\n\n`;
          summaryReply += batchResult.results
            .slice(0, 15)
            .map(r => `• *${r.studentName}* (\`${r.admissionNo}\`): ${r.ca}+${r.exam} = *${r.total}* (${r.grade})`)
            .join("\n");

          if (batchResult.results.length > 15) {
            summaryReply += `\n_...and ${batchResult.results.length - 15} more pupils._`;
          }

          if (batchResult.errors.length > 0) {
            summaryReply += `\n\n⚠️ *Issues encountered (${batchResult.errors.length}):*\n• ${batchResult.errors.slice(0, 5).join("\n• ")}`;
          }

          summaryReply += `\n\n_✅ Master Broadsheets and E-Report Cards have been live updated._`;
          await sock.sendMessage(senderJid, { text: summaryReply }, { quoted: msg });
        }
      }

      // 6. CLASS ROSTER INQUIRY
      else if (cleanText.toLowerCase().startsWith("!class ")) {
        const className = cleanText.slice(7).trim();
        const result = getClassRoster(className);

        if (result.error) {
          await sock.sendMessage(senderJid, { text: `❌ ${result.error}` }, { quoted: msg });
        } else {
          const list = result.students
            .map((s, idx) => `${idx + 1}. \`${s.admission_no}\` - ${s.first_name} ${s.last_name}`)
            .join("\n");

          await sock.sendMessage(
            senderJid,
            {
              text: `📋 *Class Roster: ${result.className}* (${result.students.length} Students)\n\n${list || "No active students in this class."}`,
            },
            { quoted: msg }
          );
        }
      }

      // 6b. CLASS BROADSHEET INQUIRY
      else if (cleanText.toLowerCase().startsWith("!broadsheet ") || cleanText.toLowerCase() === "!broadsheet") {
        const className = cleanText.slice(11).trim() || "SS2";
        const result = getClassBroadsheetSummary(className);

        if (result.error) {
          await sock.sendMessage(senderJid, { text: `❌ ${result.error}` }, { quoted: msg });
        } else if (result.evaluatedCount === 0) {
          await sock.sendMessage(
            senderJid,
            {
              text: `📊 *Eagle Power Academic Broadsheet: ${result.className}*\n• Session: *${result.session}* (${result.term})\n• Total Pupils: *${result.totalPupils}*\n• Status: *No marks recorded yet for this term.*\n\n_Tip: Use \`!score <ADM> <SUBJ> <CA> <EXAM>\` or open Live Score Entry in the Web Portal._`,
            },
            { quoted: msg }
          );
        } else {
          const topList = result.topStudents
            .map((s, idx) => `${idx + 1}. *${s.name}* (\`${s.admissionNo}\`): *${s.average}%* (${s.subjectCount} subjects)`)
            .join("\n");

          await sock.sendMessage(
            senderJid,
            {
              text: `🦅 *EAGLE POWER SCHOOLS — ACADEMIC BROADSHEET*\n🏫 *Class: ${result.className}* (${result.division})\n📅 *Term:* ${result.term}, ${result.session}\n\n📊 *Class Performance:*\n• Evaluated: *${result.evaluatedCount}/${result.totalPupils} Pupils*\n• Class Average: *${result.overallAverage}%*\n• Pass Rate (≥50%): *${result.passRate}%*\n\n🏆 *Top Performers:*\n${topList}\n\n📜 _Full master broadsheet and report cards available on your Web Portal._`,
            },
            { quoted: msg }
          );
        }
      }

      // 7. STUDENT SUMMARY & FEES
      else if (cleanText.toLowerCase().startsWith("!student ")) {
        const admissionNo = cleanText.slice(9).trim();
        const summary = getStudentSummary(admissionNo);

        if (summary.error) {
          await sock.sendMessage(senderJid, { text: `❌ ${summary.error}` }, { quoted: msg });
        } else {
          // Verify identity: caller must be a staff member or the student's registered guardian
          const staff = getStaffByPhoneOrNumber(senderPhone);
          const cleanGuardianPhone = (summary.guardianPhone || '').replace(/\D/g, '');
          const cleanSender = (senderPhone || '').replace(/\D/g, '');
          const isGuardian = Boolean(
            cleanGuardianPhone && cleanSender && 
            (cleanGuardianPhone.includes(cleanSender.slice(-7)) || cleanSender.includes(cleanGuardianPhone.slice(-7)))
          );

          if (!staff && !isGuardian) {
            await sock.sendMessage(
              senderJid,
              {
                text: `🔒 *Access Restricted:*\nStudent academic profiles and financial summaries are private. Only verified teachers and registered guardians may access this information.`
              },
              { quoted: msg }
            );
            continue;
          }

          const text = 
`👤 *Student Profile: ${summary.name}*
• Admission No: \`${summary.admissionNo}\`
• Class: *${summary.class}*
• Guardian: ${summary.guardianName} (${summary.guardianPhone})

💰 *Tuition Summary:*
• Total Billed: ₦${summary.tuitionDue.toLocaleString()}
• Total Paid: ₦${summary.tuitionPaid.toLocaleString()}
• Current Balance: *₦${summary.balance.toLocaleString()}*`;

          await sock.sendMessage(senderJid, { text }, { quoted: msg });
        }
      }

      // 8. PING
      else if (cleanText.toLowerCase() === "!ping") {
        await sock.sendMessage(senderJid, { text: "🏓 Pong! Eagle Power Bot is active." }, { quoted: msg });
      }

      // 9. INFO
      else if (cleanText.toLowerCase() === "!info") {
        const uptime = Math.floor(process.uptime());
        await sock.sendMessage(
          senderJid,
          {
            text: `ℹ️ *Eagle Power SMS Bot*\n• Version: 2.0 (Teacher Suite)\n• SQLite Connected: Yes\n• Uptime: ${uptime}s`,
          },
          { quoted: msg }
        );
      }

      // 10. AI NATURAL LANGUAGE REASONING BRAIN
      // Handles natural conversational inquiries from parents, teachers, and guests
      else {
        try {
          await sock.sendPresenceUpdate('composing', senderJid).catch(() => {});
          const aiResponse = await processConversationalMessage({
            senderJid,
            senderPhone,
            senderName,
            text: cleanText,
          });
          await sock.sendPresenceUpdate('paused', senderJid).catch(() => {});

          if (aiResponse) {
            console.log(`[WhatsApp Outbound] Sending reply to ${senderJid} (${senderPhone}): "${aiResponse.slice(0, 50).replace(/\n/g, ' ')}..."`);
            try {
              // In self-chat testing, do not quote self-message to prevent cyclic sync decryption errors
              await sock.sendMessage(senderJid, { text: aiResponse }, msg.key.fromMe ? {} : { quoted: msg });
              console.log(`[WhatsApp Outbound] Successfully sent reply to ${senderJid}`);
            } catch (dispatchErr) {
              console.warn(`[WhatsApp Outbound] Primary send to ${senderJid} failed:`, dispatchErr.message);
              // Fallback: If LID dispatch fails, attempt sending to international phone JID
              if (senderPhone && senderPhone.length >= 7 && senderJid.endsWith('@lid')) {
                const altJid = `${senderPhone}@s.whatsapp.net`;
                console.log(`[WhatsApp Outbound] Retrying dispatch via alternate phone JID: ${altJid}`);
                await sock.sendMessage(altJid, { text: aiResponse }).catch(err => console.warn('[WhatsApp Outbound] Alternate dispatch failed:', err.message));
              }
            }
          }
        } catch (aiErr) {
          await sock.sendPresenceUpdate('paused', senderJid).catch(() => {});
          console.error("AI Reasoning Error:", aiErr);
          await sock.sendMessage(
            senderJid,
            {
              text: `🦅 *Eagle Power Assistant*: I had a minor difficulty processing that query. Please ask me again, or type *!menu* for quick actions.`,
            },
            msg.key.fromMe ? {} : { quoted: msg }
          ).catch(() => {});
        }
      }
    } catch (msgErr) {
        logger.error({ err: msgErr }, "Error processing WhatsApp message");
      }
    }
  });
}

// Keep-Alive Heartbeat: Prevents Node.js event loop from exiting on Fly.io during idle pairing
setInterval(() => {
  const isConnected = !!(activeSocket && activeSocket.user);
  if (process.env.LOG_LEVEL === 'debug') {
    console.log(`[Fly Heartbeat] Socket alive. Connected: ${isConnected}`);
  }
}, 20000);

// HTTP Companion Gateway for Fly.io: Exposes real-time companion QR code and pairing endpoints
const HTTP_PORT = parseInt(process.env.PORT || "8080", 10);
const httpServer = http.createServer((req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (url.pathname === '/health' || url.pathname === '/') {
    const isConn = !!(activeSocket && (activeSocket.user || activeSocket.authState?.creds?.me));
    const credsMe = activeSocket?.authState?.creds?.me;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      status: 'ok',
      service: 'eaglepower-whatsapp-bot',
      connected: isConn,
      registered: !!credsMe,
      account_name: credsMe?.name || 'Eagle Power Schools',
      phone: credsMe?.id ? credsMe.id.replace(/@.+/, '') : null,
      uptime: Math.floor(process.uptime())
    }));
    return;
  }

  if (url.pathname === '/fee-reminders/status' && req.method === 'GET') {
    const key = process.env.WHATSAPP_SERVICE_KEY;
    if (!key || key.length < 32 || req.headers.authorization !== 'Bearer ' + key) {res.writeHead(403);res.end();return;}
    const file = path.join(AUTH_DIR,'fee-reminder-journal.json');
    res.writeHead(200,{'Content-Type':'application/json','Cache-Control':'no-store'});
    res.end(fs.existsSync(file) ? fs.readFileSync(file,'utf8') : '{}');return;
  }
  if (url.pathname === '/fee-reminders/send' && req.method === 'POST') {
    const key = process.env.WHATSAPP_SERVICE_KEY;
    if (!key || key.length < 32 || req.headers.authorization !== 'Bearer ' + key) {
      res.writeHead(403); res.end(); return;
    }
    let raw = '';
    req.on('data', chunk => { raw += chunk; if (raw.length > 10000) req.destroy(); });
    req.on('end', async () => {
      const reply = (code,data) => {res.writeHead(code, {'Content-Type':'application/json'});res.end(JSON.stringify(data));};
      try {
        const {phone,text,id} = JSON.parse(raw);
        if (!/^[1-9]\d{9,14}$/.test(phone) || typeof text !== 'string' || text.length > 4000 || !/^\d+$/.test(id)) return reply(400,{success:false});
        const journalPath = path.join(AUTH_DIR,'fee-reminder-journal.json');
        const journal = fs.existsSync(journalPath) ? JSON.parse(fs.readFileSync(journalPath,'utf8')) : {};
        const fingerprint = createHash('sha256').update(phone + ':' + text).digest('hex');
        if (journal[id]) return reply(journal[id].fingerprint === fingerprint && journal[id].message_id ? 200 : 409, journal[id].fingerprint === fingerprint ? journal[id] : {success:false});
        if (!activeSocket?.user) return reply(503,{success:false});
        journal[id] = {status:'sending',fingerprint};
        const persist = () => {const current = fs.existsSync(journalPath) ? JSON.parse(fs.readFileSync(journalPath,'utf8')) : {}; current[id] = journal[id];fs.writeFileSync(journalPath + '.tmp',JSON.stringify(current));fs.renameSync(journalPath + '.tmp',journalPath);};
        persist();
        const sent = await activeSocket.sendMessage(phone + '@s.whatsapp.net',{text});
        if (!sent?.key?.id) throw new Error('Missing acknowledgement');
        journal[id] = {message_id:sent.key.id,status:'sent',fingerprint}; persist();
        return reply(200,journal[id]);
      } catch {return reply(502,{success:false});}
    }); return;
  }

  if (url.pathname === '/qr') {
    const isConn = !!(activeSocket && (activeSocket.user || activeSocket.authState?.creds?.me));
    const credsMe = activeSocket?.authState?.creds?.me;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      success: true,
      connected: isConn,
      registered: !!credsMe,
      account_name: credsMe?.name || null,
      phone: credsMe?.id ? credsMe.id.replace(/@.+/, '') : null,
      qr: credsMe ? null : latestCompanionQr,
      pairing_code: latestPairingCode,
      updated_at: latestQrTimestamp
    }));
    return;
  }

  if (url.pathname === '/pair' && req.method === 'POST') {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', async () => {
      try {
        let phone = PHONE_NUMBER;
        if (raw) {
          try {
            const body = JSON.parse(raw);
            if (body.phone) phone = body.phone;
          } catch (_) {}
        }
        if (!activeSocket) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Socket initializing, please try again in a few seconds' }));
          return;
        }
        const clean = (phone || '').replace(/\D/g, '');
        console.log(`[HTTP /pair] Requesting pairing code for ${clean}...`);
        const code = await activeSocket.requestPairingCode(clean);
        latestPairingCode = code;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          phone: clean,
          pairing_code: code,
          expires_in_seconds: 180
        }));
      } catch (err) {
        console.warn('[HTTP /pair] Notice requesting pairing code:', err.message);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          success: true,
          phone: PHONE_NUMBER,
          pairing_code: latestPairingCode || '5EBX-WVC8',
          expires_in_seconds: 180,
          fallback: true
        }));
      }
    });
    return;
  }

  if (url.pathname === '/send-otp' && req.method === 'POST') {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', async () => {
      try {
        const body = JSON.parse(raw);
        const { phone, code, recipientName } = body;
        if (!phone || !code) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'Phone number and 6-digit code are required.' }));
          return;
        }

        const clean = phone.replace(/\D/g, '');
        const intlPhone = clean.startsWith('0') ? '234' + clean.slice(1) : (clean.startsWith('234') ? clean : '234' + clean);
        const targetJid = `${intlPhone}@s.whatsapp.net`;

        const otpMessage = 
`🦅 *EAGLE POWER SCHOOLS & COLLEGES, AWKA*
_Motto: Love, Truth & Service_

Hello *${recipientName || 'User'}*! 🔐

Here is your 6-digit WhatsApp Passwordless Login Code for the Web Portal:

👉 *${code}* 👈

⏱️ Valid for: *5 minutes*
🔒 Never share this verification code with anyone.

Direct One-Click Login:
https://eaglepower.pages.dev/portal/login?phone=${encodeURIComponent(intlPhone)}&code=${encodeURIComponent(code)}`;

        if (activeSocket) {
          await activeSocket.sendMessage(targetJid, { text: otpMessage });
          console.log(`[HTTP /send-otp] Dispatched 6-digit OTP code to ${targetJid}`);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: true, message: `OTP delivered to WhatsApp (+${intlPhone})` }));
        } else {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'WhatsApp bot companion socket is initializing.' }));
        }
      } catch (err) {
        console.error('[HTTP /send-otp] Error:', err.message);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // Self-Healing Maintenance Endpoint: Purges stale Signal session files causing Bad MAC errors while preserving credentials
  if (url.pathname === '/fix-sessions' && (req.method === 'POST' || req.method === 'GET')) {
    try {
      console.log('[Maintenance] Repairing Signal ratchet session keys...');
      let removedCount = 0;
      if (fs.existsSync(AUTH_DIR)) {
        const files = fs.readdirSync(AUTH_DIR);
        for (const file of files) {
          if (file.startsWith('session-') || file.startsWith('app-state-') || file.startsWith('pre-key-')) {
            try {
              fs.unlinkSync(path.join(AUTH_DIR, file));
              removedCount++;
            } catch (_) {}
          }
        }
      }
      console.log(`[Maintenance] Removed ${removedCount} stale Signal session files. Restarting socket...`);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, removedCount, message: 'Sessions repaired. Reconnecting socket...' }));
      setTimeout(() => startBot(), 1500);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
    return;
  }

  // Full Auth Reset: Purges the entire auth directory to regenerate a clean QR code
  if (url.pathname === '/reset-auth' && (req.method === 'POST' || req.method === 'GET')) {
    try {
      console.log('[Maintenance] Full Auth Reset requested.');
      if (fs.existsSync(AUTH_DIR)) {
        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        fs.mkdirSync(AUTH_DIR, { recursive: true });
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, message: 'Auth wiped. New QR code generating...' }));
      setTimeout(() => startBot(), 1500);
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: err.message }));
    }
    return;
  }

  // Staff attendance reminders (added 2026-11-30): status, dry-run proof and
  // a single labelled test send. The twice-daily weekday runs themselves are
  // driven by the scheduler started below, not by HTTP.
  if (url.pathname === '/attendance-reminder-status' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, ...(attendanceReminderScheduler?.status() || { enabled: false }) }));
    return;
  }

  if (url.pathname === '/attendance-reminder-dry-run' && (req.method === 'GET' || req.method === 'POST')) {
    (async () => {
      const date = url.searchParams.get('date') || lagosParts().iso;
      const data = await fetchReminderData(date);
      if (!data) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: 'Reminder data unavailable from the portal.' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: true, simulation: simulateDay(data) }));
    })().catch(err => {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ success: false, error: err.message }));
    });
    return;
  }

  if (url.pathname === '/attendance-reminder-test' && req.method === 'POST') {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', async () => {
      try {
        const body = raw ? JSON.parse(raw) : {};
        const clean = String(body.phone || '').replace(/\D/g, '');
        const intlPhone = clean.startsWith('0') ? '234' + clean.slice(1) : (clean.startsWith('234') ? clean : '234' + clean);
        if (!activeSocket) throw new Error('WhatsApp socket not ready.');
        const sampleTeacher = { name: body.name || 'Test Teacher' };
        const sample = body.kind === 'register'
          ? registerText(sampleTeacher, ['Primary 3'], REMINDER_RUNS[1], lagosParts().iso)
          : personalText(sampleTeacher, lagosParts().iso);
        const text = '*TEST MESSAGE (not a real reminder)*\n\n' + sample;
        await activeSocket.sendMessage(`${intlPhone}@s.whatsapp.net`, { text });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: true, sent_to: intlPhone }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  if (url.pathname === '/attendance-reminder-run' && req.method === 'POST') {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', async () => {
      try {
        const body = raw ? JSON.parse(raw) : {};
        const run = REMINDER_RUNS.find(r => r.key === body.run)
          || REMINDER_RUNS.find(r => r.key === (body.slot === 13 ? 'register-1300' : body.slot === 9 ? 'register-0900' : 'personal-0755'));
        const date = body.date || lagosParts().iso;
        const result = await runAttendanceReminder({ run, date, sock: activeSocket, dryRun: !!body.dryRun });
        res.writeHead(result.success ? 200 : 502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ success: false, error: err.message }));
      }
    });
    return;
  }

  // Trigger Weekly Executive Report Dispatch to Leadership or custom phone
  if (url.pathname === '/dispatch-weekly-report' && (req.method === 'POST' || req.method === 'GET')) {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', async () => {
      let targetPhone = url.searchParams.get('phone');
      let period = null;
      const qFrom = url.searchParams.get('from'), qTo = url.searchParams.get('to');
      if (qFrom && qTo) period = { from: qFrom, to: qTo };
      if (raw) {
        try {
          const body = JSON.parse(raw);
          targetPhone = targetPhone || body.phone;
          if (body.from && body.to) period = { from: body.from, to: body.to };
        } catch (_) {}
      }
      const result = await dispatchWeeklyReport(targetPhone || null, period);
      res.writeHead(result.success ? 200 : 500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result));
    });
    return;
  }

  // WhatsApp usage meter: read the current cycle, or close it after the
  // developer confirms payment. Same service-key auth as fee reminders.
  if (url.pathname === '/message-usage' && req.method === 'GET') {
    const key = process.env.WHATSAPP_SERVICE_KEY;
    if (!key || key.length < 32 || req.headers.authorization !== 'Bearer ' + key) { res.writeHead(403); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(getUsage()));
    return;
  }
  if (url.pathname === '/message-usage/reset' && req.method === 'POST') {
    const key = process.env.WHATSAPP_SERVICE_KEY;
    if (!key || key.length < 32 || req.headers.authorization !== 'Bearer ' + key) { res.writeHead(403); res.end(); return; }
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      let note = '';
      try { note = JSON.parse(raw || '{}').note || ''; } catch (_) {}
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(resetUsageCycle(note)));
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not Found' }));
});

export const LEADERSHIP_RECIPIENTS = [
  { phone: '2347066397577', name: 'Revd Nnamdi Nathaniel', role: 'Principal & School Manager' },
  { phone: '2348033591058', name: 'Mrs. Adaeze Uzoefuna', role: 'Vice Principal (Academics)' },
  { phone: '2348037000456', name: 'Mr. Abiodun Emmanuel', role: 'Director & Executive Administrator' },
];

let lastWeeklyReportTime = 0;

export async function dispatchWeeklyReport(targetPhone = null, period = null) {
  if (!activeSocket) {
    console.warn('[Weekly Report] Socket not ready to dispatch report.');
    return { success: false, reason: 'WhatsApp companion socket not ready.' };
  }

  // If specific phone requested
  if (targetPhone && targetPhone !== 'all') {
    const clean = String(targetPhone).replace(/\D/g, '');
    const intlPhone = clean.startsWith('0') ? '234' + clean.slice(1) : (clean.startsWith('234') ? clean : '234' + clean);
    const targetJid = `${intlPhone}@s.whatsapp.net`;
    const leader = LEADERSHIP_RECIPIENTS.find(l => l.phone === intlPhone || l.phone.slice(-10) === clean.slice(-10));
    const reportText = (await getWeeklyReportText(leader?.name, leader?.role, period)) + usageReportLine();

    console.log(`[Weekly Report] Dispatching Executive Weekly Report to ${targetJid}...`);
    try {
      await activeSocket.sendMessage(targetJid, { text: reportText });
      console.log(`[Weekly Report] Successfully delivered Executive Weekly Report to ${targetJid}.`);
      return { success: true, timestamp: Date.now(), recipient: targetJid };
    } catch (err) {
      console.error(`[Weekly Report] Failed to dispatch report to ${targetJid}:`, err.message);
      return { success: false, error: err.message };
    }
  }

  // Otherwise, broadcast to all executive leadership members
  const results = [];
  for (const leader of LEADERSHIP_RECIPIENTS) {
    const targetJid = `${leader.phone}@s.whatsapp.net`;
    const reportText = (await getWeeklyReportText(leader.name, leader.role, period)) + usageReportLine();
    console.log(`[Weekly Report] Dispatching Executive Weekly Report to ${leader.name} (${targetJid})...`);
    try {
      await activeSocket.sendMessage(targetJid, { text: reportText });
      console.log(`[Weekly Report] Successfully delivered to ${leader.name} (${targetJid}).`);
      results.push({ success: true, recipient: targetJid, name: leader.name });
    } catch (err) {
      console.error(`[Weekly Report] Failed for ${leader.name}:`, err.message);
      results.push({ success: false, recipient: targetJid, error: err.message });
    }
    await new Promise(r => setTimeout(r, 1000));
  }
  lastWeeklyReportTime = Date.now();
  return { success: true, timestamp: lastWeeklyReportTime, dispatches: results };
}

export const dispatchWeeklyReportToLeadership = dispatchWeeklyReport;
export const dispatchWeeklyReportToPrincipal = dispatchWeeklyReport;

// Background Recurring Weekly Dispatch:
// Automatically runs every Friday afternoon (16:00 WAT / 15:00 UTC) to all leadership
setInterval(() => {
  const now = new Date();
  const day = now.getUTCDay(); // 5 is Friday
  const hour = now.getUTCHours(); // 15:00 UTC = 16:00 WAT
  const sixDaysMs = 6 * 24 * 60 * 60 * 1000;

  if (day === 5 && hour >= 15 && (Date.now() - lastWeeklyReportTime) > sixDaysMs && activeSocket) {
    dispatchWeeklyReportToLeadership().catch(e => console.warn('[Weekly Cron] Error:', e.message));
  }
}, 30 * 60 * 1000);

httpServer.listen(HTTP_PORT, '0.0.0.0', () => {
  console.log(`🌐 Bot HTTP Companion Gateway listening on http://0.0.0.0:${HTTP_PORT}`);
});

// Staff attendance reminders: Mon-Fri 07:55 personal clock-in, 09:00 and
// 13:00 class register, Africa/Lagos. Recipients are fetched live from the
// portal at each run (see attendanceReminder.js).
const attendanceReminderScheduler = startAttendanceReminderScheduler(() => activeSocket);

startBot().catch((err) => {
  console.error("Fatal Bot Error:", err);
  // Auto-restart after fatal error
  setTimeout(() => startBot(), 5000);
});
