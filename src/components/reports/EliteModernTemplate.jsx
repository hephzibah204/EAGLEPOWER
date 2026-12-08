import { subjectTotal, promotionDisplayText, termOrdinal, cn, toDossierReport } from './shared';
import React from 'react';



export const EliteModernTemplate = ({ data }) => {
  data = toDossierReport(data);
  const { school, student, scores, extras, grades } = data;
  const showPos = data.showPosition !== false;
  const isFinalTermCard = termOrdinal(school.term) === 3;

  const caList = extras?.caComponents && extras.caComponents.length > 0
    ? extras.caComponents
    : [
        { id: 'ca1', name: 'CA 1', max: extras?.ca1Max ?? 20 },
        { id: 'ca2', name: 'CA 2', max: extras?.ca2Max ?? 20 }
      ];

  // Term obtainable for the performance summary strip (same scored-only
  // counting the adapter uses for the average itself).
  const totalObtainable = Object.values(scores).filter(s => subjectTotal(s) !== null).length * 100;

  return (
    <div className="bg-[#f8f9ff] w-[210mm] max-w-[210mm] p-[6mm] box-border font-['Plus_Jakarta_Sans',sans-serif] text-[#0b1c30] mx-auto print:m-0 print:shadow-none print:bg-white relative flex flex-col">
      <style>{`
        .t-muted { color: #5b6b82; }
        .t-faint { color: #7c8da6; }
        .t-faint2 { color: #94a3b8; }
        .t-accent5 { color: $#c7d2fe; }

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
      `}</style>

      <div className="flex flex-col">
        <div>
          {/* Glass Header Card */}
          <div className="bg-white/95 border border-white/60 rounded-2xl p-3 shadow-md shadow-[#0b1c30]/5 flex items-center justify-between gap-3 mb-2">
            <div className="flex items-center gap-3">
              <div className="w-12 h-12 rounded-xl bg-indigo-50 p-1.5 flex items-center justify-center border border-indigo-100/50 shrink-0">
                {school.logoUrl ? (
                  <img src={school.logoUrl} alt="Logo" className="w-full h-full object-contain" />
                ) : (
                  <div className="text-lg font-black text-indigo-600">{school.name.split(/\s+/).slice(0, 2).map(w => w.charAt(0)).join('').toUpperCase()}</div>
                )}
              </div>
              <div>
                <h1 className="text-lg font-[900] tracking-tight leading-none text-slate-900 mb-0.5">{school.name}</h1>
                {school.motto && <p className="text-[9px] font-bold text-indigo-600 italic tracking-wider uppercase">{school.motto}</p>}
                <p className="text-[8px] font-medium t-faint leading-tight">{school.address}</p>
              </div>
            </div>
            <div className="text-right flex flex-col items-end shrink-0">
              <div className="inline-block px-2.5 py-0.5 rounded-full bg-indigo-600 text-white text-[8px] font-black tracking-widest uppercase mb-0.5 shadow-sm whitespace-nowrap">
                {isFinalTermCard ? 'Official Terminal Report' : 'Official Term Report'}
              </div>
              <div className="text-xs font-extrabold text-slate-900 whitespace-nowrap">{school.term}</div>
              <div className="text-[9px] font-bold t-faint whitespace-nowrap">{school.session} Session</div>
            </div>
          </div>

          {/* Student Profile Card */}
          <div className="bg-white/95 border border-white/60 rounded-2xl p-2.5 shadow-sm flex items-center gap-3 mb-2">
            <div className="w-11 h-11 rounded-lg bg-indigo-50 border border-white overflow-hidden shadow-xs flex-shrink-0">
              {student.photoUrl ? (
                <img src={student.photoUrl} alt="Student" className="w-full h-full object-cover" />
              ) : (
                <div className="w-full h-full flex items-center justify-center bg-indigo-100 text-indigo-600 font-extrabold text-sm uppercase">
                  {student.name.charAt(0)}
                </div>
              )}
            </div>
            <div className="grid grid-cols-5 gap-2 flex-grow text-[11px]">
              <div className="col-span-2">
                <div className="text-[7px] font-black t-muted uppercase tracking-wider">Student Name</div>
                <div className="font-extrabold text-slate-900 leading-tight text-xs truncate">{student.name}</div>
              </div>
              <div>
                <div className="text-[7px] font-black t-muted uppercase tracking-wider">Admission No</div>
                <div className="font-bold text-slate-800">{student.admissionNo}</div>
              </div>
              <div>
                <div className="text-[7px] font-black t-muted uppercase tracking-wider">Class / Grade</div>
                <div className="font-extrabold text-indigo-600">{student.className}</div>
              </div>
              <div>
                <div className="text-[7px] font-black t-muted uppercase tracking-wider">Gender</div>
                <div className="font-bold text-slate-800">{student.gender || '—'}</div>
              </div>
            </div>
          </div>

          {/* Promotion Status Alert Banner (if applicable) */}
          {student.promotionStatus && (
            <div className="mb-2 p-1.5 rounded-lg bg-emerald-50 border border-emerald-500/30 flex items-center justify-between text-[10px]">
              <span className="font-bold text-slate-700 uppercase tracking-wider text-[8px]">Promotion Decision:</span>
              <span className="font-black text-emerald-700 px-2 py-0.2 rounded bg-emerald-100 text-[9px]">
                {promotionDisplayText(student.promotionStatus, student.className)}
              </span>
            </div>
          )}

          {/* Scores Table Card */}
          <div className="bg-white/95 border border-white/60 rounded-2xl overflow-hidden shadow-sm mb-2">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-indigo-600 text-white text-[9px] font-[800] uppercase tracking-wider">
                  <th className="px-2.5 py-1.5">Subject</th>
                  {caList.map(ca => (
                    <th key={ca.id} className="px-1 py-1.5 text-center">{ca.name} ({ca.max})</th>
                  ))}
                  <th className="px-1 py-1.5 text-center">Exam ({extras?.examMax ?? 60})</th>
                  <th className="px-1.5 py-1.5 text-center">Total (100)</th>
                  <th className="px-1 py-1.5 text-center">Grade</th>
                  {showPos && <th className="px-1 py-1.5 text-center text-amber-300 font-black">Pos</th>}
                  <th className="px-1 py-1.5 text-center t-accent5">High</th>
                  <th className="px-1 py-1.5 text-center t-accent5">Avg</th>
                  <th className="px-2 py-1.5 text-right">Remark</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-[11px]">
                {Object.entries(scores || {}).length === 0 ? (
                  <tr>
                    <td colSpan={(showPos ? 8 : 7) + caList.length} className="px-4 py-4 text-center text-[10px] font-bold t-muted italic">
                      No score records recorded for this term yet.
                    </td>
                  </tr>
                ) : (
                  Object.entries(scores).map(([subject, score]) => (
                    <tr key={subject} className="hover:bg-indigo-50/20 transition-colors">
                      <td className="px-2.5 py-1 font-extrabold text-slate-900 truncate max-w-[120px]">{subject}</td>
                      {caList.map(ca => (
                        <td key={ca.id} className="px-1 py-1 text-center font-semibold t-faint2">
                          {score[ca.id] ?? '-'}
                        </td>
                      ))}
                      <td className="px-1 py-1 text-center font-semibold t-faint2">{score.exam ?? '-'}</td>
                      <td className="px-1.5 py-1 text-center">
                        <span className="inline-block px-1.5 py-0.2 rounded-full bg-indigo-50 text-indigo-700 font-black text-[10px]">
                          {subjectTotal(score) ?? '-'}
                        </span>
                      </td>
                      <td className="px-1 py-1 text-center font-black text-indigo-600">{score.grade ?? '-'}</td>
                      {showPos && <td className="px-1 py-1 text-center font-black text-indigo-700 bg-indigo-50/50">{score.position ?? '-'}</td>}
                      <td className="px-1 py-1 text-center text-[10px] font-bold t-muted">{score.classHighest ?? '-'}</td>
                      <td className="px-1 py-1 text-center text-[10px] font-bold t-muted">{score.classAvg ? `${score.classAvg}%` : '-'}</td>
                      <td className="px-2 py-1 text-right text-[10px] font-semibold t-faint italic">{score.remark ?? '-'}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          {/* Term Performance Summary - the pupil's own grand total and
              overall average. This template never printed one (the other
              templates carry theirs), so a card showed each subject's
              class average but not the pupil's overall average
              (Abiodun, 2026-12-08). */}
          {student.grandTotal !== undefined && student.average !== undefined && (
            <div className="bg-white/95 border border-white/60 rounded-xl px-3 py-2 shadow-xs mb-2 flex items-center justify-between text-center">
              <div>
                <div className="text-[7px] font-black t-muted uppercase tracking-wider">Grand Total</div>
                <div className="text-xs font-black text-slate-900">{student.grandTotal}<span className="t-faint font-bold"> / {totalObtainable}</span></div>
              </div>
              <div>
                <div className="text-[7px] font-black t-muted uppercase tracking-wider">Overall Average</div>
                <div className="text-xs font-black text-indigo-600">{student.average}%</div>
              </div>
              {showPos && (
                <div>
                  <div className="text-[7px] font-black t-muted uppercase tracking-wider">Position</div>
                  <div className="text-xs font-black text-slate-900">{student.position ?? '-'}</div>
                </div>
              )}
              <div>
                <div className="text-[7px] font-black t-muted uppercase tracking-wider">Class Size</div>
                <div className="text-xs font-black text-slate-900">{student.totalStudents ?? '-'}</div>
              </div>
            </div>
          )}

          {/* Observations, Behavioral Traits & Grading Interpretation */}
          <div className="grid grid-cols-2 gap-2 mb-2">
            {/* Remarks & Traits */}
            <div className="space-y-1.5">
              <div className="bg-white/95 border border-white/60 rounded-xl p-2 shadow-xs">
                <h3 className="text-[7px] font-black t-muted uppercase tracking-wider mb-0.5 flex items-center gap-1">
                  <span className="w-1 h-1 rounded-full bg-indigo-600" />
                  Class Teacher's Observation
                </h3>
                <p className="text-[10px] font-bold text-slate-800 leading-snug italic min-h-[15px]">
                  {extras?.comments?.teacher || ''}
                </p>
              </div>

              <div className="bg-white/95 border border-white/60 rounded-xl p-2 shadow-xs">
                <h3 className="text-[7px] font-black t-muted uppercase tracking-wider mb-0.5 flex items-center gap-1">
                  <span className="w-1 h-1 rounded-full bg-indigo-600" />
                  Principal's Official Remark
                </h3>
                <p className="text-[10px] font-bold text-slate-800 leading-snug italic min-h-[15px]">
                  {extras?.comments?.principal || ''}
                </p>
              </div>

              {/* Behavioral Traits Matrix */}
              {extras?.traits && Object.keys(extras.traits).length > 0 && (
                <div className="bg-white/95 border border-white/60 rounded-xl p-2 shadow-xs">
                  <h3 className="text-[7px] font-black t-muted uppercase tracking-wider mb-1">Affective & Psychomotor Traits</h3>
                  <div className="grid grid-cols-2 gap-1 text-[8px]">
                    {Object.entries(extras.traits).map(([trait, rating]) => (
                      <div key={trait} className="flex justify-between items-center px-1.5 py-0.5 bg-slate-50 rounded">
                        <span className="font-bold text-slate-700 truncate">{trait}</span>
                        <span className="font-black text-amber-500">{Number.isFinite(Number(rating)) && String(rating).trim() !== '' ? '★'.repeat(Math.max(0, Math.min(5, Math.round(Number(rating))))) : String(rating)}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Grading Key & Next Term Notice */}
            <div className="space-y-1.5">
              <div className="bg-white/95 border border-white/60 rounded-xl p-2 shadow-xs">
                <h3 className="text-[7px] font-black t-muted uppercase tracking-wider mb-1">Grading Key</h3>
                <div className="grid grid-cols-2 gap-1 text-[8px]">
                  {grades.map((g) => (
                    <div key={g.grade} className="flex items-center justify-between p-1 rounded bg-indigo-50/50 border border-indigo-100/40">
                      <span className="w-4 h-4 rounded bg-white flex items-center justify-center font-black text-indigo-600 text-[8px]">{g.grade}</span>
                      <span className="font-bold text-slate-700 truncate px-0.5">{g.remark}</span>
                      <span className="text-[7px] font-black t-muted">{g.min}-{g.max}</span>
                    </div>
                  ))}
                </div>
              </div>

              {/* Calendar & Next Term Fees Card */}
              <div className="bg-indigo-50/70 border border-indigo-100 rounded-xl p-2 text-[9px] space-y-0.5">
                <div className="flex justify-between font-bold">
                  <span className="t-faint">Vacation Date:</span>
                  <span className="text-slate-800">{school.vacationDate || '—'}</span>
                </div>
                <div className="flex justify-between font-bold">
                  <span className="text-indigo-600">Next Term Resumes:</span>
                  <span className="text-indigo-900 font-extrabold">{school.resumptionDate || <span className="inline-block min-w-[90px] border-b border-dotted border-indigo-300">&nbsp;</span>}</span>
                </div>
                {school.nextTermFees && (
                  <div className="flex justify-between font-bold pt-0.5 border-t border-indigo-100">
                    <span className="t-faint">Next Term Bill:</span>
                    <span className="text-emerald-700 font-black">{school.nextTermFees}</span>
                  </div>
                )}
              </div>
            </div>
          </div>
        </div>

        {/* Signatures & Tamper-Proof Stamp */}
        <div className="border-t border-slate-200/80 pt-2 flex items-center justify-between text-center px-4">
          <div>
            <div className="h-6 flex items-center justify-center mb-0.5 font-serif italic t-muted text-[10px]">
              Authorized
            </div>
            <div className="text-[8px] font-black text-slate-800 uppercase tracking-widest">Class Teacher</div>
          </div>

          {/* School Official Stamp Watermark */}
          <div className="w-12 h-12 rounded-full border-2 border-indigo-600/30 flex flex-col items-center justify-center text-[6px] font-black text-indigo-700 uppercase tracking-tighter transform -rotate-12 bg-white/50 shadow-xs">
            <span>Official</span>
            <span className="text-[7px] font-extrabold">SEAL</span>
            <span>Verified</span>
          </div>

          <div>
            <div className="h-6 flex items-center justify-center mb-0.5 font-['Dancing_Script',cursive] text-sm text-indigo-600">
              {school.principal || 'School Administrator'}
            </div>
            <div className="text-[8px] font-black text-slate-800 uppercase tracking-widest">School Principal</div>
          </div>
        </div>
      </div>
    </div>
  );
};
