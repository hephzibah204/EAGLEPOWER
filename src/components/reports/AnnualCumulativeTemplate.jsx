import React from 'react';
import { promotionDisplayText, promotionForAverage, cn, toDossierAnnualReport } from './shared';


const DEFAULT_TRAITS = [
  'Punctuality & Regularity',
  'Politeness & Courtesy',
  'Neatness & Personal Hygiene',
  'Honesty & Reliability',
  'Attentiveness in Class',
  'Leadership & Teamwork',
  'Handwriting & Presentation',
  'Sports & Physical Agility'
];

export const AnnualCumulativeTemplate = ({ data }) => {
  data = toDossierAnnualReport(data);
  const { school, student, scores = {}, extras, grades = [] } = data;
  const showPos = data.showPosition !== false;

  const subjectEntries = Object.entries(scores || {});

  // How many terms actually carry scores? The Annual Cumulative sheet is a
  // Third-Term document, but if it is ever rendered with fewer terms (old
  // links, previews), it must SAY so — never dress one term's scores up as
  // a full-session result.
  const subjectTerms = (sc) => {
    if (typeof sc.termsAssessed === 'number') return sc.termsAssessed;
    return [sc.term1Total, sc.term2Total, sc.term3Total].filter(v => v !== undefined && v !== '-').length;
  };
  const termsAssessed = student.termsAssessed ?? subjectEntries.reduce((m, [, sc]) => Math.max(m, subjectTerms(sc)), 0);
  const termsTotal = student.termsTotal ?? 3;
  const sessionComplete = student.sessionComplete ?? termsAssessed >= 3;
  const annualTotalMax = termsAssessed * 100;

  // Promotion comes ONLY from a saved decision, or — when the session is
  // complete — from the student's real average. Mid-session there is no
  // verdict at all: the card prints "Pending", never a default decision.
  const promotionText = promotionDisplayText(extras?.promotion || student.promotionStatus || (sessionComplete ? promotionForAverage(student.average) : null), student.className) || '';

  // Attendance renders ONLY recorded figures — previously a missing record
  // silently printed an invented 110 opened / 106 present / 4 absent for every
  // student. Unrecorded values now render as '—'.
  const attendanceObj = typeof extras?.attendance === 'object' && extras.attendance !== null
    ? extras.attendance
    : null;

  // Trait stars render ONLY a rating the teacher actually recorded.
  // Unrecorded traits return null and render '—' (previously every trait
  // defaulted to 5 stars for every student).
  const getTraitRating = (traitName) => {
    if (extras?.traits && extras.traits[traitName] !== undefined) {
      const n = Number(extras.traits[traitName]);
      return Number.isFinite(n) ? Math.max(0, Math.min(5, Math.round(n))) : null;
    }
    return null;
  };

  // The Next Academic Session box always renders: with no resumption
  // date set it leaves a write-in space (schools asked for the space
  // on the card, Austine/Zenith Point 2026-12-02).

  return (
    <div className="w-[210mm] max-w-[210mm] p-6 mx-auto bg-white text-slate-900 flex flex-col box-border border border-slate-300 shadow-2xl print:border-none print:shadow-none print:m-0 text-[11px] relative font-sans">
      <style>{`
        .t-muted { color: #5b6b82; }
        .t-faint { color: #7c8da6; }
        .t-faint2 { color: #94a3b8; }
        .t-accent5 { color: #c7d2fe; }
        .t-text { color: #0c1524; }
        .t-text2 { color: #334155; }
        .t-panel2 { background: #e0e7ff; }
        .t-line { border-color: #cbd5e1; }
        @media print { @page { size: A4 portrait; margin: 0; } body { print-color-adjust: exact; -webkit-print-color-adjust: exact; } }
      `}</style>


      {/* Top Banner & Header */}
      <div className="border-b-2 border-indigo-900 pb-3 mb-3 flex items-center justify-between gap-4">
        {/* School Logo */}
        <div className="w-20 h-20 rounded-xl border border-indigo-200 bg-indigo-50/50 p-1 flex items-center justify-center shrink-0 overflow-hidden shadow-xs">
          {school.logoUrl ? (
            <img src={school.logoUrl} alt="Logo" className="w-full h-full object-contain" />
          ) : (
            <div className="text-2xl font-black text-indigo-900 tracking-tighter">
              {school.name.substring(0, 2).toUpperCase()}
            </div>
          )}
        </div>

        {/* School Details */}
        <div className="text-center flex-grow px-2">
          <h1 className="text-[26px] font-[900] uppercase tracking-tight text-indigo-950 leading-tight">
            {school.name}
          </h1>
          {school.motto && (
            <p className="text-[10px] font-bold text-indigo-700 italic uppercase tracking-wider mt-0.5">
              &quot;{school.motto}&quot;
            </p>
          )}
          {school.address && (
            <p className="text-[10px] font-semibold t-faint2 leading-tight mt-0.5">
              {school.address}
            </p>
          )}
          <div className="inline-block mt-1.5 px-4 py-1 rounded-full bg-indigo-900 text-white font-black text-[10px] uppercase tracking-widest shadow-xs">
            Annual Cumulative Academic Report Sheet
          </div>
        </div>

        {/* Student Photo — only when a real photo exists; no empty placeholder box. */}
        {student.photoUrl && (
          <div className="w-20 h-20 rounded-xl border border-slate-300 bg-slate-50 p-0.5 flex items-center justify-center shrink-0 overflow-hidden shadow-xs">
            <img src={student.photoUrl} alt="Student" className="w-full h-full object-cover rounded-lg" />
          </div>
        )}
      </div>

      {/* Student Profile & Annual Metrics Card */}
      <div className="border border-indigo-900/40 rounded-xl p-3 bg-gradient-to-r from-indigo-50/60 via-slate-50 to-indigo-50/60 mb-3 shadow-xs">
        <div className="grid grid-cols-12 gap-2 items-center">
          <div className="col-span-4 border-r border-indigo-100 pr-2">
            <span className="text-[8px] font-black t-muted uppercase tracking-wider block">Student Name</span>
            <span className="text-sm font-black text-indigo-950 uppercase truncate block">{student.name}</span>
          </div>
          <div className="col-span-2 border-r border-indigo-100 px-1">
            <span className="text-[8px] font-black t-muted uppercase tracking-wider block">Admission No</span>
            <span className="text-xs font-bold text-slate-800 font-mono">{student.admissionNo}</span>
          </div>
          <div className="col-span-2 border-r border-indigo-100 px-1">
            <span className="text-[8px] font-black t-muted uppercase tracking-wider block">Class & Session</span>
            <span className="text-xs font-black text-indigo-900">{student.className}</span>
            <span className="text-[9px] font-bold t-faint block leading-tight">{school.session}</span>
          </div>
          {showPos ? (
          <div className="col-span-2 border-r border-indigo-100 px-1 text-center">
            <span className="text-[8px] font-black t-muted uppercase tracking-wider block">{sessionComplete ? 'Annual Rank' : 'Rank (To Date)'}</span>
            <span className="text-sm font-black text-indigo-700">
              {student.position || '-'}
              {student.totalStudents ? <span className="text-[10px] font-normal t-faint"> / {student.totalStudents}</span> : ''}
            </span>
          </div>
          ) : (
          <div className="col-span-2 border-r border-indigo-100 px-1"></div>
          )}
          <div className="col-span-2 text-center">
            <span className="text-[8px] font-black t-muted uppercase tracking-wider block">{sessionComplete ? 'Annual Average' : 'Cumulative Average'}</span>
            <span className="text-sm font-black text-emerald-700">
              {student.average !== null && student.average !== undefined ? `${student.average}%` : '-'}
            </span>
          </div>
        </div>

        {/* Promotion Status Alert Bar */}
        <div className="mt-2 pt-2 border-t border-indigo-100/80 flex items-center justify-between text-[10px]">
          <div className="flex items-center gap-1.5">
            <span className="font-extrabold text-slate-700 uppercase tracking-wider text-[9px]">Promotion Decision:</span>
            {promotionText ? (
              <span className={cn(
                "px-2.5 py-0.5 rounded-md font-black uppercase text-[10px] tracking-wider",
                promotionText.toUpperCase().includes('REPEAT')
                  ? "bg-rose-100 text-rose-800 border border-rose-200"
                  : "bg-emerald-100 text-emerald-900 border border-emerald-300"
              )}>
                {promotionText}
              </span>
            ) : (
              <span className="px-2.5 py-0.5 rounded-md font-black uppercase text-[10px] tracking-wider bg-slate-100 t-faint2 border border-slate-300">
                Pending — End of Session
              </span>
            )}
          </div>
          <div className="t-faint2 font-bold text-[9px]">
            Evaluation: <span className="text-indigo-950 font-black">{sessionComplete ? 'Full 3-Term Cumulative Assessment' : `Cumulative Assessment — ${termsAssessed} of ${termsTotal} terms recorded (session in progress)`}</span>
          </div>
        </div>
      </div>

      {/* CUMULATIVE COGNITIVE PERFORMANCE TABLE — every term shown the same
          way (one total column each); the old sheet split only the 3rd term
          into CA/Exam, which made the table wider and harder to read. */}
      <div className="border border-indigo-900 rounded-xl overflow-hidden mb-3 shadow-xs">
        <table className="w-full text-left border-collapse text-[10px]">
          <thead>
            <tr className="bg-indigo-950 text-white font-black uppercase tracking-wider text-[8px] text-center">
              <th className="py-1.5 px-2 text-left">Subject</th>
              <th className="py-1.5 px-1 w-14 border-l border-indigo-900/60">1st Term (100)</th>
              <th className="py-1.5 px-1 w-14 border-l border-indigo-900/60">2nd Term (100)</th>
              <th className="py-1.5 px-1 w-14 border-l border-indigo-900/60">3rd Term (100)</th>
              <th className="py-1.5 px-1 w-16 border-l border-indigo-900/60 bg-indigo-900 font-extrabold text-amber-300">Annual Total ({annualTotalMax})</th>
              <th className="py-1.5 px-1 w-14 border-l border-indigo-900/60 bg-indigo-900 text-amber-300">Annual Avg (%)</th>
              <th className="py-1.5 px-1 w-10 border-l border-indigo-900/60">Grade</th>
              {showPos && <th className="py-1.5 px-1 w-11 border-l border-indigo-900/60 bg-indigo-800 text-white font-black">Subj Pos</th>}
              <th className="py-1.5 px-1 w-11 border-l border-indigo-900/60 t-text2">Class Avg</th>
              <th className="py-1.5 px-2 text-left w-24 border-l border-indigo-900/60">Remark</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-200 font-semibold text-slate-800 text-[10px]">
            {subjectEntries.length === 0 ? (
              <tr>
                <td colSpan={showPos ? 10 : 9} className="py-4 text-center t-muted italic font-bold">
                  No academic subject scores recorded for this session yet.
                </td>
              </tr>
            ) : (
              subjectEntries.map(([subject, sc], idx) => {
                const t1 = sc.term1Total !== undefined ? sc.term1Total : '-';
                const t2 = sc.term2Total !== undefined ? sc.term2Total : '-';
                const t3Total = sc.term3Total !== undefined ? sc.term3Total : (sc.total ?? '-');
                const cumTotal = sc.cumulativeTotal !== undefined ? sc.cumulativeTotal : (sc.total ?? '-');
                const cumAvg = sc.cumulativeAvg !== undefined ? `${sc.cumulativeAvg}%` : (sc.total ? `${sc.total}%` : '-');
                const subjPos = sc.position || sc.annualPosition || '-';

                return (
                  <tr key={subject} className={cn("text-center", idx % 2 === 1 ? "bg-slate-50/50" : "bg-white")}>
                    <td className="py-1 px-2 text-left font-black uppercase text-indigo-950 truncate max-w-[170px]">
                      {subject}
                    </td>
                    <td className="py-1 px-1 border-l border-slate-200 text-slate-700">{t1}</td>
                    <td className="py-1 px-1 border-l border-slate-200 text-slate-700">{t2}</td>
                    <td className="py-1 px-1 border-l border-slate-200 font-bold text-slate-900 bg-indigo-50/30">
                      {t3Total}
                    </td>
                    <td className="py-1 px-1 border-l border-slate-200 font-black text-indigo-950 bg-amber-50/50">
                      {cumTotal}
                    </td>
                    <td className="py-1 px-1 border-l border-slate-200 font-black text-indigo-700 bg-amber-50/50">
                      {cumAvg}
                    </td>
                    <td className="py-1 px-1 border-l border-slate-200 font-black text-indigo-950">
                      {sc.grade || '-'}
                    </td>
                    {showPos && (
                    <td className="py-1 px-1 border-l border-slate-200 font-black text-indigo-700 bg-indigo-50/60">
                      {subjPos}
                    </td>
                    )}
                    <td className="py-1 px-1 border-l border-slate-200 t-faint text-[9px]">
                      {sc.classAvg ? `${sc.classAvg}%` : '-'}
                    </td>
                    <td className="py-1 px-2 text-left border-l border-slate-200 italic t-faint2 text-[9px] truncate max-w-[110px]">
                      {sc.remark || '-'}
                    </td>
                  </tr>
                );
              })
            )}

            {/* Grand Summary Row */}
            <tr className="bg-indigo-950 text-white font-extrabold text-[9px]">
              <td className="py-1.5 px-2 text-right uppercase tracking-wider font-black">
                {sessionComplete ? 'Annual Session Grand Total:' : 'Cumulative Grand Total:'}
              </td>
              <td colSpan={showPos ? 3 : 7} className="py-1.5 px-1 text-center font-normal t-accent5 italic">
                Aggregate of {termsAssessed} of {termsTotal} Terms
              </td>
              <td className="py-1.5 px-1 text-center font-black text-amber-300">
                {student.grandTotal ?? '-'}{student.maxGrandTotal ? <span className="t-accent5 font-bold"> / {student.maxGrandTotal}</span> : ''}
              </td>
              <td className="py-1.5 px-1 text-center font-black text-amber-300">
                {student.average !== null && student.average !== undefined ? `${student.average}%` : '-'}
              </td>
              {showPos && (
              <td colSpan={4} className="py-1.5 px-2 text-center t-accent5">
                {sessionComplete ? 'Overall Annual Rank: ' : 'Overall Rank (To Date): '}<span className="t-text font-black">{student.position || '-'}</span>
              </td>
              )}
            </tr>
          </tbody>
        </table>
      </div>

      {/* DOMAINS, ATTENDANCE & GRADING SCALE GRID */}
      <div className="grid grid-cols-12 gap-3 mb-3 text-[9px]">
        {/* Affective & Psychomotor Traits (Cols 1-5) */}
        <div className="col-span-5 border border-slate-300 rounded-xl overflow-hidden p-2 bg-slate-50/40">
          <div className="bg-indigo-900 text-white text-center font-black uppercase py-1 tracking-wider rounded text-[8px] mb-1">
            Affective & Psychomotor Traits
          </div>
          <div className="space-y-0.5 divide-y divide-slate-200">
            {DEFAULT_TRAITS.map(t => {
              const rating = getTraitRating(t);
              return (
                <div key={t} className="flex justify-between items-center py-[3px] px-1">
                  <span className="font-bold text-slate-700 truncate max-w-[150px]">{t}</span>
                  <span className="text-amber-500 font-black tracking-widest text-[10px]">
                    {rating === null ? <span className="t-text2">—</span> : <>{'★'.repeat(rating)}{'☆'.repeat(5 - rating)}</>}
                  </span>
                </div>
              );
            })}
          </div>
        </div>

        {/* Attendance & Session Calendar (Cols 6-8) */}
        <div className="col-span-3 flex flex-col gap-2">
          <div className="border border-slate-300 rounded-xl overflow-hidden bg-slate-50/40">
            <div className="t-panel2 t-text text-center font-black uppercase py-1 tracking-wider text-[8px]">
              Attendance Record
            </div>
            <div className="p-2 grid grid-cols-3 text-center gap-1">
              <div>
                <span className="text-[8px] font-bold t-muted block uppercase">Opened</span>
                <span className="font-black text-slate-900 text-xs">{attendanceObj?.opened ?? '—'}</span>
              </div>
              <div>
                <span className="text-[8px] font-bold t-muted block uppercase">Present</span>
                <span className="font-black text-indigo-700 text-xs">{attendanceObj?.present ?? '—'}</span>
              </div>
              <div>
                <span className="text-[8px] font-bold t-muted block uppercase">Absent</span>
                <span className="font-black text-rose-600 text-xs">{attendanceObj?.absent ?? '—'}</span>
              </div>
            </div>
          </div>

          <div className="border border-slate-300 rounded-xl overflow-hidden bg-slate-50/40 p-2 space-y-1">
            <div className="t-panel2 t-text text-center font-black uppercase py-1 tracking-wider text-[8px] rounded">
              Next Academic Session
            </div>
            <div className="text-[9px] font-bold">
              <span className="t-muted block">Resumption Date:</span>
              {school.resumptionDate
                ? <span className="text-indigo-950 font-black block">{school.resumptionDate}</span>
                : <span className="inline-block min-w-[110px] border-b border-dotted border-slate-400"></span>}
            </div>
              {school.nextTermFees && (
                <div className="text-[9px] font-bold pt-0.5 border-t border-slate-200">
                  <span className="t-muted block">Next Term School Fees:</span>
                  <span className="text-emerald-700 font-black block">{school.nextTermFees}</span>
                </div>
              )}
          </div>
        </div>

        {/* Grading Key Table (Cols 9-12) */}
        <div className="col-span-4 border border-slate-300 rounded-xl overflow-hidden bg-slate-50/40">
          <div className="t-panel2 t-text text-center font-black uppercase py-1 tracking-wider text-[8px]">
            Grading Key & Standards
          </div>
          <table className="w-full border-collapse text-left text-[9px]">
            <thead>
              <tr className="border-b border-slate-200 t-faint font-bold bg-white">
                <th className="py-1 px-1.5 text-center w-8">Grade</th>
                <th className="py-1 px-1 text-center w-14">Range</th>
                <th className="py-1 px-1.5">Remark</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 font-semibold text-slate-700">
              {grades.map(g => (
                <tr key={g.grade}>
                  <td className="py-1 px-1.5 text-center font-black text-indigo-900 bg-indigo-50/30">{g.grade}</td>
                  <td className="py-1 px-1 text-center font-mono">{g.min}-{g.max}%</td>
                  <td className="py-1 px-1.5 font-bold uppercase text-[8px]">{g.remark}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* FOOTER COMMENTS, PROMOTION VERDICT & SIGNATURES */}
      <div className="border-t-2 border-indigo-950 pt-3 text-[10px]">
        <div className="grid grid-cols-12 gap-3 mb-3">
          {/* Remarks Box — an unrecorded remark prints as a blank writing
              line, never as a quoted dash placeholder. */}
          <div className="col-span-8 space-y-2.5">
            <div className="flex gap-1 items-end">
              <span className="font-black text-indigo-950 uppercase whitespace-nowrap text-[9px]">
                Class Teacher&apos;s Observation:
              </span>
              <span className="border-b border-dotted border-slate-400 flex-grow italic text-slate-700 pb-0.5 truncate leading-none min-h-[13px]">
                {extras?.comments?.teacher || ''}
              </span>
            </div>

            <div className="flex gap-1 items-end">
              <span className="font-black text-indigo-950 uppercase whitespace-nowrap text-[9px]">
                Principal&apos;s Official Remark:
              </span>
              <span className="border-b border-dotted border-slate-400 flex-grow italic text-slate-700 pb-0.5 truncate leading-none min-h-[13px]">
                {extras?.comments?.principal || ''}
              </span>
            </div>
          </div>

          {/* Promotion Stamp & Decision Badge */}
          <div className="col-span-4 border border-indigo-900 rounded-xl p-2 bg-indigo-50/40 text-center flex flex-col justify-center">
            <span className="text-[8px] font-black t-faint uppercase tracking-wider block">Official Decision</span>
            <span className="text-xs font-black text-indigo-950 uppercase underline tracking-tight block">
              {promotionText || 'Pending'}
            </span>
          </div>
        </div>

        {/* Dual Signatures */}
        <div className="grid grid-cols-2 gap-12 text-center text-[9px] font-black uppercase tracking-wider pt-1">
          <div>
            <div className="border-b t-line h-7 mb-1" />
            <p className="t-faint2">Class Teacher&apos;s Signature & Date</p>
          </div>
          <div>
            <div className="border-b t-line h-7 flex items-center justify-center italic font-serif lowercase text-sm text-indigo-950 mb-1">
              {school.principal || 'Authorized Signatory'}
            </div>
            <p className="text-indigo-950">Principal&apos;s Signature & Official Seal</p>
          </div>
        </div>

        {/* Notice */}
        <div className="text-center text-[7.5px] t-muted italic mt-1.5 border-t border-slate-100 pt-1">
          This annual cumulative report card is an official academic evaluation record issued under the authority of {school.name}. Alteration renders it completely invalid.
        </div>
      </div>

    </div>
  );
};

