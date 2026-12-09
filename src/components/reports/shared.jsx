// Shared helpers for the report-card templates.
//
// The six designs are faithful ports of the Dossier (skoolfin-web)
// templates - the polished originals these EaglePower copies descended
// from. This module carries the grading helpers they import (ported from
// Dossier's lib/grading + lib/score-components) and the adapter that maps
// EaglePower's standard_report payload onto the Dossier ReportData shape,
// so the ported templates run near-verbatim.

export function cn(...parts) {
  return parts.filter(Boolean).join(' ');
}

export function parseScoreComponent(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string') {
    const t = v.trim();
    if (t === '') return null;
    const n = Number(t);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

export function caComponentIds(score) {
  if (Array.isArray(score?._caComponentIds)) {
    return [...new Set(score._caComponentIds.filter(id =>
      typeof id === 'string' && id.length > 0 && !['exam', 'total', 'grade', 'remark', '_caComponentIds'].includes(id)
    ))];
  }
  return [...new Set(['ca1', 'ca2', ...Object.keys(score || {}).filter(id => /^ca\d+$/.test(id))])];
}

// A subject's total: the sum of the components actually present. When NO
// component is present, fall back to a stored finite total. Otherwise null.
export function subjectTotal(score) {
  if (!score || typeof score !== 'object') return null;
  const parts = [...caComponentIds(score).map(id => score[id]), score.exam].map(parseScoreComponent);
  if (parts.some(p => p !== null)) {
    return parts.reduce((sum, p) => sum + (p ?? 0), 0);
  }
  return parseScoreComponent(score.total);
}

export function termOrdinal(termName) {
  if (termName === null || termName === undefined) return null;
  const s = String(termName).toLowerCase();
  if (!s.trim()) return null;
  if (/\bfirst\b/.test(s) || /\b1st\b/.test(s) || /(?:^|[^0-9])1(?:st)?(?:[^0-9]|$)/.test(s)) return 1;
  if (/\bsecond\b/.test(s) || /\b2nd\b/.test(s) || /(?:^|[^0-9])2(?:nd)?(?:[^0-9]|$)/.test(s)) return 2;
  if (/\bthird\b/.test(s) || /\b3rd\b/.test(s) || /(?:^|[^0-9])3(?:rd)?(?:[^0-9]|$)/.test(s)) return 3;
  return null;
}

export function isFinalTerm(termName) {
  return termOrdinal(termName) === 3;
}

const CLASS_STAGES = [
  { keys: ['CRECHE', 'PRE NURSERY', 'PRE-NURSERY', 'TODDLER', 'PLAYGROUP'], label: 'Creche', max: null },
  { keys: ['KG', 'KINDERGARTEN'], label: 'KG', max: 2 },
  { keys: ['NURSERY', 'NUR'], label: 'Nursery', max: 2 },
  { keys: ['PRIMARY', 'BASIC', 'PRY'], label: 'Primary', max: 6 },
  { keys: ['JSS', 'JS', 'JUNIOR SECONDARY'], label: 'JSS', max: 3 },
  { keys: ['SS', 'SSS', 'SENIOR SECONDARY'], label: 'SS', max: 3 },
];

function parseClassName(className) {
  if (!className) return null;
  const clean = String(className).trim().replace(/\s+/g, ' ');
  if (!clean) return null;
  const withNum = clean.match(/^([A-Za-z][A-Za-z\- ]*?)\s*(\d+)\s*([A-Za-z])?$/);
  const bare = withNum ? null : clean.match(/^([A-Za-z][A-Za-z\- ]+)$/);
  const m = withNum || bare;
  if (!m) return null;
  const word = (m[1] || '').trim().toUpperCase();
  const stageIdx = CLASS_STAGES.findIndex(s => s.keys.some(k => word === k || word.startsWith(k + ' ')));
  if (stageIdx < 0) return null;
  return {
    stageIdx,
    stageWord: (m[1] || '').trim().split(' ')[0],
    num: withNum ? parseInt(withNum[2], 10) : null,
    arm: withNum && withNum[3] ? withNum[3].toUpperCase() : '',
  };
}

export function nextClassLabel(className) {
  const p = parseClassName(className);
  if (!p) return null;
  const stage = CLASS_STAGES[p.stageIdx];
  const withArm = (label) => (p.arm ? `${label} ${p.arm}` : label);
  if (stage.max === null) return withArm('Nursery 1');
  const num = p.num ?? 1;
  if (num < stage.max) return withArm(`${p.stageWord} ${num + 1}`);
  if (p.stageIdx >= CLASS_STAGES.length - 1) return null;
  const nextStage = CLASS_STAGES[p.stageIdx + 1];
  if (nextStage.max === null) return null;
  return withArm(`${nextStage.label} 1`);
}

export function isGraduatingClass(className) {
  const p = parseClassName(className);
  if (!p) return false;
  const stage = CLASS_STAGES[p.stageIdx];
  return p.stageIdx === CLASS_STAGES.length - 1 && stage.max !== null && (p.num ?? 0) >= stage.max;
}

// Compose the promotion verdict text for a card. A bare verdict gains its
// target class ("PROMOTED TO Primary 3") or becomes "GRADUATED" for SS 3.
// A school's own fuller saved text and any repeat verdict pass through.
export function promotionDisplayText(raw, className) {
  if (!raw) return undefined;
  const t = String(raw).trim();
  if (!t) return undefined;
  if (/repeat|retain|not\s+promot|resit/i.test(t)) return t;
  const bare = /^promoted(\s+on\s+trial)?(\s+to\s+(the\s+)?next\s+class)?$/i.test(t);
  if (!bare) return t;
  const next = nextClassLabel(className);
  if (next) return /on\s+trial/i.test(t) ? `PROMOTED ON TRIAL TO ${next}` : `PROMOTED TO ${next}`;
  if (isGraduatingClass(className)) return 'GRADUATED';
  return /on\s+trial/i.test(t) ? 'PROMOTED ON TRIAL' : 'PROMOTED TO NEXT CLASS';
}

export function ordinal(num) {
  const n = Number(num);
  if (!Number.isFinite(n)) return String(num ?? '');
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

function schemeForDivision(division) {
  const div = (division || '').toLowerCase();
  // Fallbacks only - the payload's own scheme wins when present (see
  // toDossierReport). Nursery: ONE CA out of 20, Exam 80. Secondary:
  // three CAs of 10 (Test 1, Test 2, Project), Exam 70.
  if (div.includes('nursery') || div.includes('creche') || div.includes('eyfs')) {
    return { ca1Max: 20, ca2Max: 0, projectMax: 0, caMax: 20, examMax: 80, nursery: true };
  }
  const primary = div.includes('primary') || div.includes('basic');
  return primary
    ? { ca1Max: 20, ca2Max: 20, projectMax: 0, caMax: 40, examMax: 60 }
    : { ca1Max: 10, ca2Max: 10, projectMax: 10, caMax: 30, examMax: 70 };
}

export function isNurseryReport(data) {
  const div = `${data?.student?.division || ''} ${data?.student?.className || ''}`.toLowerCase();
  return div.includes('nursery') || div.includes('creche') || div.includes('pre-nursery') || div.includes('eyfs');
}

// Creche and Pre-Nursery are play-based: their card is the colourful
// developmental one. Nursery 1-3 do scored work (CA + exam), so their
// card is the full report (Abiodun, 2026-12-09).
export function isCrecheReport(data) {
  const cls = `${data?.student?.className || ''}`.toLowerCase();
  return cls.includes('creche') || cls.includes('crèche') || cls.includes('pre-nursery') || cls.includes('prenursery');
}

export function defaultTemplateForReport(data) {
  if (!isNurseryReport(data)) return null;
  return isCrecheReport(data) ? 'CRECHE' : 'NURSERY';
}

// Map EaglePower's standard_report payload onto the Dossier ReportData
// shape the ported templates consume. Only real payload values are mapped;
// anything the payload does not carry stays undefined and the templates
// render their own honest blank for it.
export function toDossierReport(data) {
  if (!data) return data;
  const school = data.school || {};
  const student = data.student || {};
  const extrasIn = data.extras || {};
  const scheme = (data.scheme && Number.isFinite(data.scheme.ca1Max))
    ? {
        ca1Max: data.scheme.ca1Max,
        ca2Max: data.scheme.ca2Max,
        projectMax: data.scheme.projectMax || 0,
        caMax: data.scheme.caMax,
        examMax: data.scheme.examMax,
        nursery: !!data.scheme.nursery
      }
    : schemeForDivision(student.division || student.className);

  // The CA columns a card prints, in the school's own structure. The
  // ported templates take their columns from extras.caComponents when
  // present; without this, secondary cards showed only two CA columns
  // headed (15)/(15) and the third entered CA vanished from view.
  const caComponents = scheme.nursery
    ? [{ id: 'ca1', name: 'CA', max: scheme.caMax ?? scheme.ca1Max }]
    : scheme.projectMax > 0
      ? [
          { id: 'ca1', name: 'CA 1', max: scheme.ca1Max },
          { id: 'ca2', name: 'CA 2', max: scheme.ca2Max },
          { id: 'project', name: 'CA 3', max: scheme.projectMax }
        ]
      : undefined;

  const scores = {};
  for (const [name, s] of Object.entries(data.scores || {})) {
    const entry = { ...s };
    // Secondary totals include the project score; tell subjectTotal to
    // sum it so a ported template's computed total matches the card total.
    if (entry.project !== null && entry.project !== undefined) {
      entry._caComponentIds = ['ca1', 'ca2', 'project'];
    }
    // Some marks were entered as one combined CA figure with no component
    // split (ca1/ca2 empty, exam untouched at 0). The stored total is the
    // truth there; when the components cannot reproduce it, force
    // subjectTotal onto its stored-total fallback instead of printing 0.
    const components = [entry.ca1, entry.ca2, entry.project, entry.exam];
    const compSum = components.reduce((a, v) => a + (typeof v === 'number' ? v : 0), 0);
    if (components.some(v => v !== null && v !== undefined)
      && entry.total !== null && entry.total !== undefined && compSum !== entry.total) {
      entry._caComponentIds = [];
      entry.exam = null;
    }
    scores[name] = entry;
  }
  const totals = Object.values(scores).map(s => subjectTotal(s)).filter(t => t !== null);
  const grandTotal = totals.reduce((a, b) => a + b, 0);
  const average = totals.length ? Math.round((grandTotal / totals.length) * 10) / 10 : undefined;

  // Promotion is an annual decision: expose the raw verdict only on a
  // final-term card whose annual record is complete.
  const annual = data.annual_progression || {};
  const finalTerm = termOrdinal(school.term) === 3;
  const promotionStatus = (finalTerm && annual.annual_complete && annual.annual_promotion_status && annual.annual_promotion_status !== 'PROGRESSING')
    ? annual.annual_promotion_status
    : undefined;

  return {
    ...data,
    school: {
      ...school,
      resumptionDate: extrasIn.nextTermBegins || undefined,
    },
    student: {
      ...student,
      totalStudents: student.classSize ?? student.totalEnrolled,
      grandTotal: totals.length ? grandTotal : undefined,
      average,
      promotionStatus,
    },
    scores,
    extras: {
      ...extrasIn,
      ca1Max: scheme.ca1Max,
      ca2Max: scheme.ca2Max,
      projectMax: scheme.projectMax,
      examMax: scheme.examMax,
      ...(caComponents ? { caComponents } : {}),
      attendanceSummary: extrasIn.attendance || undefined,
    },
  };
}

// Promotion decision from a REAL average. No average -> null (blank on
// the card), never a default verdict.
export function promotionForAverage(avg) {
  if (avg === null || avg === undefined || !Number.isFinite(Number(avg))) return null;
  return Number(avg) >= 50 ? 'PROMOTED' : 'ADVISED TO REPEAT';
}

// Map EaglePower's standard_report onto the Annual Cumulative template's
// data shape, fed by the payload's annual_progression matrix. Figures for
// terms with no marks stay undefined and render as dashes; the promotion
// verdict is exposed only when the annual record is complete.
export function toDossierAnnualReport(data) {
  if (!data) return data;
  const school = data.school || {};
  const student = data.student || {};
  const extrasIn = data.extras || {};
  const annual = data.annual_progression || {};
  const matrix = Array.isArray(annual.subjects_matrix) ? annual.subjects_matrix : [];

  const scores = {};
  let grandTotal = 0;
  let anyScore = false;
  for (const row of matrix) {
    const present = [row.term1, row.term2, row.term3].filter(v => v !== null && v !== undefined);
    const cumulativeTotal = present.length ? present.reduce((a, b) => a + b, 0) : undefined;
    if (cumulativeTotal !== undefined) { grandTotal += cumulativeTotal; anyScore = true; }
    scores[row.subject] = {
      term1Total: row.term1 ?? undefined,
      term2Total: row.term2 ?? undefined,
      term3Total: row.term3 ?? undefined,
      cumulativeTotal,
      cumulativeAvg: row.annual_average ?? undefined,
      grade: row.annual_grade || undefined,
      remark: row.annual_remark || undefined,
      termsAssessed: row.terms_present ?? present.length,
    };
  }
  // Terms assessed: derived from the matrix itself (a term counts when at
  // least one subject carries a total for it).
  const termHas = (key) => matrix.some(r => r[key] !== null && r[key] !== undefined);
  const termsAssessed = ['term1', 'term2', 'term3'].filter(termHas).length;
  const subjectCount = matrix.length;
  const finalTerm = termOrdinal(school.term) === 3;
  const annualPosition = (annual.annual_position && annual.annual_position !== '—' ? annual.annual_position : undefined)
    ?? (student.position && student.position !== '—' ? student.position : undefined);

  // The annual card's trait rows use display names; map the pupil's
  // entered ratings onto them. Unentered traits stay absent (dash).
  const traits = {};
  const t = extrasIn.traits || {};
  const p = extrasIn.psychomotor || {};
  const put = (label, v) => { if (v !== null && v !== undefined) traits[label] = v; };
  put('Punctuality & Regularity', t.punctuality);
  put('Politeness & Courtesy', t.politeness);
  put('Neatness & Personal Hygiene', t.neatness);
  put('Honesty & Reliability', t.honesty);
  put('Attentiveness in Class', t.attentiveness);
  put('Leadership & Teamwork', t.relationship);
  put('Handwriting & Presentation', p.handwriting);
  put('Sports & Physical Agility', p.sports);

  return {
    ...data,
    school: {
      ...school,
      resumptionDate: extrasIn.nextTermBegins || undefined,
    },
    student: {
      ...student,
      totalStudents: annual.annual_class_size ?? student.classSize ?? student.totalEnrolled,
      position: annualPosition,
      grandTotal: anyScore ? grandTotal : undefined,
      maxGrandTotal: subjectCount && termsAssessed ? subjectCount * termsAssessed * 100 : undefined,
      average: annual.annual_cumulative_average ?? undefined,
      termsAssessed,
      termsTotal: 3,
      sessionComplete: !!annual.annual_complete,
      promotionStatus: (annual.annual_complete && annual.annual_promotion_status && annual.annual_promotion_status !== 'PROGRESSING')
        ? annual.annual_promotion_status
        : undefined,
    },
    scores,
    extras: {
      comments: extrasIn.comments || {},
      attendance: extrasIn.attendance || undefined,
      traits: Object.keys(traits).length ? traits : undefined,
      promotion: finalTerm ? (extrasIn.promotion || undefined) : undefined,
      nextTermBegins: extrasIn.nextTermBegins || undefined,
    },
    grades: data.grades || [],
  };
}
