import React from 'react';
import { subjectTotal, cn, toDossierReport } from './shared';

// Nursery 1-3 FULL report card (Abiodun, 2026-12-09): nursery pupils do
// real scored work, so their card carries everything the other levels
// get - the actual CA and exam scores behind each grade, the term
// summary (grand total, overall average, position, class size),
// attendance, the behaviour domains the teacher graded, and both
// comments. The playful Creche design (NurseryColorfulTemplate) stays
// for Creche and Pre-Nursery, who are assessed by observation.
// Warm nursery styling is kept; the information is complete.

const AFFECTIVE_TRAITS = [
  ['attentiveness', 'Attentiveness'],
  ['honesty', 'Honesty'],
  ['neatness', 'Neatness'],
  ['politeness', 'Politeness'],
  ['punctuality', 'Punctuality/Assembly'],
  ['selfControl', 'Self Control/Calmness'],
  ['obedience', 'Obedience'],
  ['reliability', 'Reliability'],
  ['responsibility', 'Sense Of Responsibility'],
  ['relationship', 'Relationship With Others'],
  ['attendance', 'Attendance'],
  ['initiative', 'Initiative'],
  ['cooperation', 'Cooperation']
];
const PSYCHOMOTOR_SKILLS = [
  ['tools', 'Handling Of Tools'],
  ['drawing', 'Drawing/Painting'],
  ['handwriting', 'Handwriting'],
  ['speaking', 'Public Speaking'],
  ['speech', 'Speech Fluency'],
  ['fluency', 'Fluency'],
  ['sports', 'Sports & Games'],
  ['club', 'Club/Society']
];

const ratingOf = (bag, key) => {
  if (!bag || bag[key] === undefined) return null;
  const n = Number(bag[key]);
  return Number.isFinite(n) && n >= 1 && n <= 5 ? n : null;
};
const gradedEntries = (list, bag) =>
  list.map(([key, label]) => ({ key, label, rating: ratingOf(bag, key) })).filter(e => e.rating !== null);

const Stars = ({ n }) => (
  <span className="font-black tracking-wider text-amber-500">
    {'★'.repeat(n)}<span className="text-gray-300">{'★'.repeat(5 - n)}</span>
  </span>
);

export const NurseryFullTemplate = ({ data }) => {
  data = toDossierReport(data);
  const { school, student, scores, extras } = data;
  const showPos = data.showPosition !== false;

  const caList = extras?.caComponents && extras.caComponents.length > 0
    ? extras.caComponents
    : [{ id: 'ca1', name: 'CA', max: extras?.ca1Max ?? 20 }];

  const totalObtainable = Object.values(scores || {}).filter(s => subjectTotal(s) !== null).length * 100;
  const att = extras?.attendance;
  const affective = gradedEntries(AFFECTIVE_TRAITS, extras?.traits);
  const psychomotor = gradedEntries(PSYCHOMOTOR_SKILLS, extras?.psychomotor);

  return (
    <div className="bg-white w-full max-w-[210mm] print:w-[210mm] p-[6mm] box-border font-sans text-gray-800 mx-auto print:m-0 print:shadow-none relative flex flex-col">
      <style>{`
        @media print {
          @page {
            size: A4 portrait;
            margin: 0;
          }
          body {
            print-color-adjust: exact;
            -webkit-print-color-adjust: exact;
          }
        }
        .nursery-table th, .nursery-table td {
          border: 1px solid #fcd34d;
          padding: 3px 5px;
        }
        .nursery-table th {
          background-color: #fffbeb;
        }
      `}</style>

      <div className="border-[4px] border-amber-400 rounded-2xl p-4 relative flex flex-col">
        {/* Header */}
        <div className="text-center mb-3">
          <div className="w-14 h-14 bg-white rounded-full shadow-xs mx-auto mb-1 flex items-center justify-center border-2 border-amber-400 p-1 overflow-hidden">
            {school.logoUrl ? (
              <img src={school.logoUrl} alt="Logo" className="w-full h-full object-contain" />
            ) : (
              <span className="text-xl">🏫</span>
            )}
          </div>
          <h1 className="text-xl font-black text-amber-600 tracking-tight uppercase leading-none mb-0.5">{school.name}</h1>
          {school.motto && <p className="text-[8px] font-bold text-gray-400 italic mb-1">"{school.motto}"</p>}
          {school.address && <p className="text-[8px] font-semibold text-gray-400 leading-tight mb-1">{school.address}</p>}
          <div className="inline-block px-4 py-0.5 bg-sky-500 text-white rounded-full font-black text-[8px] uppercase tracking-[0.2em] shadow-xs mb-1">
            Termly Progress Report
          </div>
          <p className="text-[9px] font-bold text-gray-400">{school.term} • {school.session}</p>
        </div>

        {/* Student Info */}
        <div className="bg-white rounded-xl p-2.5 shadow-xs border border-dashed border-gray-200 mb-3 flex items-center gap-3">
          <div className="w-10 h-10 rounded-lg bg-violet-100 flex items-center justify-center text-2xl shadow-inner shrink-0">
            {/^f/i.test(student.gender || '') ? '👧' : /^m/i.test(student.gender || '') ? '👦' : '⭐'}
          </div>
          <div className="grid grid-cols-2 gap-x-4 gap-y-1 flex-grow text-xs">
            <div>
              <span className="text-[7px] font-black text-gray-400 uppercase block leading-none mb-0.5">Superstar Name</span>
              <span className="text-sm font-black text-gray-700 leading-none truncate block">{student.name}</span>
            </div>
            <div>
              <span className="text-[7px] font-black text-gray-400 uppercase block leading-none mb-0.5">Class Room</span>
              <span className="text-sm font-black text-amber-500 leading-none truncate block">{student.className}</span>
            </div>
            <div>
              <span className="text-[7px] font-black text-gray-400 uppercase block leading-none mb-0.5">Admission No</span>
              <span className="text-[11px] font-black text-gray-600 leading-none block">{student.admissionNo || '—'}</span>
            </div>
            <div>
              <span className="text-[7px] font-black text-gray-400 uppercase block leading-none mb-0.5">Gender</span>
              <span className="text-[11px] font-black text-gray-600 leading-none block">{student.gender || '—'}</span>
            </div>
          </div>
        </div>

        {/* Scores Table - the real marks behind the grades */}
        <div className="rounded-xl border border-amber-200 overflow-hidden mb-3 break-inside-avoid">
          <table className="nursery-table w-full border-collapse text-[11px]">
            <thead>
              <tr className="text-[9px] font-black uppercase text-amber-700">
                <th className="text-left">Subject</th>
                {caList.map(ca => (
                  <th key={ca.id} className="text-center">{ca.name} ({ca.max})</th>
                ))}
                <th className="text-center">Exam ({extras?.examMax ?? 80})</th>
                <th className="text-center">Total (100)</th>
                <th className="text-center">Grade</th>
                {showPos && <th className="text-center">Pos</th>}
                <th className="text-left">Remark</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(scores || {}).length === 0 ? (
                <tr>
                  <td colSpan={5 + caList.length + (showPos ? 1 : 0)} className="text-center text-[11px] font-bold text-gray-400 italic py-3">
                    No assessments recorded for this term yet.
                  </td>
                </tr>
              ) : Object.entries(scores).map(([subject, score]) => (
                <tr key={subject} className="break-inside-avoid">
                  <td className="font-extrabold text-gray-800 uppercase text-[10px]">{subject}</td>
                  {caList.map(ca => (
                    <td key={ca.id} className="text-center font-semibold text-gray-600">{score[ca.id] ?? '—'}</td>
                  ))}
                  <td className="text-center font-semibold text-gray-600">{score.exam ?? '—'}</td>
                  <td className="text-center">
                    <span className="inline-block px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-800 font-black text-[10px]">
                      {subjectTotal(score) ?? '—'}
                    </span>
                  </td>
                  <td className="text-center font-black text-sky-600">{score.grade ?? '—'}</td>
                  {showPos && <td className="text-center font-black text-amber-600">{score.position ?? '—'}</td>}
                  <td className="text-[10px] font-semibold text-gray-500 italic">{score.remark || ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        {/* Term Summary + Attendance */}
        {(student.grandTotal !== undefined && student.average !== undefined) || att ? (
          <div className="flex flex-wrap items-stretch gap-2 mb-3">
            {student.grandTotal !== undefined && student.average !== undefined && (
              <div className="flex-grow flex items-center justify-between text-center bg-sky-50 border border-sky-100 rounded-xl px-3 py-2 break-inside-avoid">
                <div>
                  <div className="text-[7px] font-black text-sky-500 uppercase tracking-wider">Grand Total</div>
                  <div className="text-xs font-black text-gray-800">{student.grandTotal}<span className="text-gray-400 font-bold"> / {totalObtainable}</span></div>
                </div>
                <div>
                  <div className="text-[7px] font-black text-sky-500 uppercase tracking-wider">Overall Average</div>
                  <div className="text-xs font-black text-sky-600">{student.average}%</div>
                </div>
                {showPos && (
                  <div>
                    <div className="text-[7px] font-black text-sky-500 uppercase tracking-wider">Position</div>
                    <div className="text-xs font-black text-gray-800">{student.position ?? '—'}</div>
                  </div>
                )}
                <div>
                  <div className="text-[7px] font-black text-sky-500 uppercase tracking-wider">Class Size</div>
                  <div className="text-xs font-black text-gray-800">{student.totalStudents ?? student.classSize ?? '—'}</div>
                </div>
              </div>
            )}
            {att && (
              <div className="flex items-center justify-between text-center bg-rose-50 border border-rose-100 rounded-xl px-3 py-2 gap-4 break-inside-avoid">
                <div>
                  <div className="text-[7px] font-black text-rose-500 uppercase tracking-wider">Days Opened</div>
                  <div className="text-xs font-black text-gray-800">{att.opened ?? '—'}</div>
                </div>
                <div>
                  <div className="text-[7px] font-black text-rose-500 uppercase tracking-wider">Present</div>
                  <div className="text-xs font-black text-emerald-600">{att.present ?? '—'}</div>
                </div>
                <div>
                  <div className="text-[7px] font-black text-rose-500 uppercase tracking-wider">Absent</div>
                  <div className="text-xs font-black text-rose-600">{att.absent ?? '—'}</div>
                </div>
              </div>
            )}
          </div>
        ) : null}

        {/* Behaviour Domains - only the domains the teacher graded */}
        {(affective.length > 0 || psychomotor.length > 0) && (
          <div className="grid grid-cols-1 min-[560px]:grid-cols-2 print:grid-cols-2 gap-2 mb-3">
            {affective.length > 0 && (
              <div className="bg-violet-50 border border-violet-100 rounded-xl p-2.5 break-inside-avoid">
                <h3 className="text-[8px] font-black text-violet-600 uppercase mb-1">🌈 Affective Domain</h3>
                <div className="space-y-0.5">
                  {affective.map(e => (
                    <div key={e.key} className="flex items-center justify-between gap-2 text-[10px]">
                      <span className="font-bold text-gray-600">{e.label}</span>
                      <Stars n={e.rating} />
                    </div>
                  ))}
                </div>
              </div>
            )}
            {psychomotor.length > 0 && (
              <div className="bg-emerald-50 border border-emerald-100 rounded-xl p-2.5 break-inside-avoid">
                <h3 className="text-[8px] font-black text-emerald-600 uppercase mb-1">✋ Psychomotor Skills</h3>
                <div className="space-y-0.5">
                  {psychomotor.map(e => (
                    <div key={e.key} className="flex items-center justify-between gap-2 text-[10px]">
                      <span className="font-bold text-gray-600">{e.label}</span>
                      <Stars n={e.rating} />
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Comments */}
        <div className="space-y-2 mb-2">
          <div className="bg-emerald-50 border border-emerald-100 rounded-xl p-2.5 break-inside-avoid">
            <h3 className="text-[8px] font-black text-emerald-600 uppercase mb-0.5 flex items-center gap-1">
              <span>🌟</span> Class Teacher's Comment
            </h3>
            <p className="text-[11px] font-bold text-emerald-900 leading-snug italic min-h-[16px]">
              {extras?.comments?.teacher || ''}
            </p>
          </div>
          <div className="bg-sky-50 border border-sky-100 rounded-xl p-2.5 break-inside-avoid">
            <h3 className="text-[8px] font-black text-sky-600 uppercase mb-0.5 flex items-center gap-1">
              <span>🏫</span> Principal's Comment
            </h3>
            <p className="text-[11px] font-bold text-sky-900 leading-snug italic min-h-[16px]">
              {extras?.comments?.principal || ''}
            </p>
          </div>
        </div>

        {/* Next Term Begins */}
        <div className="flex items-center gap-2 bg-amber-50 border border-amber-100 rounded-xl px-2.5 py-1.5 mb-2 w-fit">
          <span className="text-[9px] font-black text-amber-600 uppercase">📅 Next Term Begins:</span>
          {school.resumptionDate
            ? <span className="text-[11px] font-black text-amber-900">{school.resumptionDate}</span>
            : <span className="inline-block min-w-[110px] border-b border-dotted border-amber-400"></span>}
        </div>

        {/* Footer */}
        <div className="flex items-end justify-between pt-2 mt-1 border-t border-dashed border-gray-200">
          <div className="text-left">
            <div className="text-[7px] font-black text-gray-400 uppercase mb-1">Teacher's Stamp</div>
            <div className="w-12 h-12 rounded-full border-2 border-rose-400/30 flex items-center justify-center text-rose-500 font-black text-[7px] rotate-12 uppercase text-center p-1 leading-tight">
              Approved<br />With Love
            </div>
          </div>
          <div className="text-right pb-1">
            <p className="text-[10px] font-black text-gray-600 uppercase leading-none mb-0.5">{school.principal}</p>
            <p className="text-[8px] font-bold text-gray-400 leading-none uppercase">School Principal</p>
          </div>
        </div>
      </div>
    </div>
  );
};
