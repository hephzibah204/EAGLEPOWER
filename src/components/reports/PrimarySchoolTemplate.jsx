import React from 'react';
import { subjectTotal, cn, toDossierReport } from './shared';



export const PrimarySchoolTemplate = ({ data }) => {
  data = toDossierReport(data);
  const { school, student, scores, extras, grades } = data;
  const showPos = data.showPosition !== false;

  const caList = extras?.caComponents && extras.caComponents.length > 0
    ? extras.caComponents
    : [
        { id: 'ca1', name: 'CA 1', max: extras?.ca1Max ?? 20 },
        { id: 'ca2', name: 'CA 2', max: extras?.ca2Max ?? 20 }
      ];

  const subjectKeys = Object.keys(scores);
  // Totals count ONLY subjects with a real total (subjectTotal also derives
  // CA + exam when no stored total exists); blank subjects are excluded
  // from both sides of the fraction instead of silently scoring 0.
  const scoredSubjects = subjectKeys
    .map(sub => ({ sub, total: subjectTotal(scores[sub]) }))
    .filter(s => s.total !== null);
  const totalScoreObtained = scoredSubjects.reduce((acc, s) => acc + s.total, 0);
  const totalObtainable = scoredSubjects.length * 100;
  const percentage = totalObtainable > 0 ? Number(((totalScoreObtained / totalObtainable) * 100).toFixed(1)) : 0;

  // Attendance renders ONLY recorded figures: an unrecorded register must
  // print '—', never an invented 0 / 0 / 0.
  const attendanceObj = typeof extras?.attendance === 'string'
    ? (() => {
        try { return JSON.parse(extras.attendance); }
        catch { return null; }
      })()
    : (extras?.attendance || null);

  return (
    <div className="bg-[#f0f9ff] w-[210mm] max-w-[210mm] p-[6mm] box-border font-sans text-slate-800 mx-auto print:m-0 print:shadow-none print:bg-white relative border-[4px] border-sky-400/20 rounded-2xl flex flex-col">
      <style>{`
        .t-muted { color: #5b6b82; }
        .t-faint { color: #7c8da6; }
        .t-faint2 { color: #94a3b8; }
        .t-accent5 { color: $#bae6fd; }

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
          {/* Header Section */}
          <div className="flex flex-col items-center justify-center text-center border-b-2 border-sky-400 pb-2 mb-2 relative">
            <div className="flex items-center gap-3 w-full">
              <div className="w-14 h-14 rounded-full border-2 border-sky-300 bg-white shadow-xs p-1 flex-shrink-0 flex items-center justify-center overflow-hidden">
                {school.logoUrl ? (
                  <img src={school.logoUrl} alt="Logo" className="w-full h-full object-contain" />
                ) : (
                  <div className="text-sky-600 font-black text-sm leading-none">{school.name.substring(0, 2).toUpperCase()}</div>
                )}
              </div>
              <div className="flex-grow">
                <h1 className="text-lg font-black text-sky-800 uppercase tracking-tight leading-none mb-0.5">{school.name}</h1>
                {school.motto && <p className="text-[9px] font-bold text-sky-600/70 uppercase tracking-widest mb-0.5 italic">"{school.motto}"</p>}
                <p className="text-[8px] font-semibold t-faint max-w-sm mx-auto leading-tight">{school.address}</p>
                {(school.contact || school.email) && (
                  <p className="text-[9px] font-semibold t-faint mt-0.5">{[school.contact, school.email].filter(Boolean).join(' | ')}</p>
                )}
              </div>
              {student.photoUrl && (
                <div className="w-12 h-14 rounded-lg border border-slate-200 bg-slate-50 shadow-inner flex-shrink-0 overflow-hidden">
                  <img src={student.photoUrl} alt="Student" className="w-full h-full object-cover" />
                </div>
              )}
            </div>
            <div className="absolute -bottom-2.5 bg-sky-500 text-white px-4 py-0.5 rounded-full text-[8px] font-black uppercase tracking-[0.2em] shadow-sm border border-white">
              Pupil's Performance Report
            </div>
          </div>

          <div className="text-center font-black text-sky-900 mb-1.5 text-xs">
            {school.term.toUpperCase()} - {school.session} SESSION
          </div>

          {/* Pupil Info Grid */}
          <div className="bg-white rounded-xl p-2 shadow-xs border border-sky-100 mb-2 grid grid-cols-4 gap-1.5 text-[10px] font-bold t-faint2">
            <div className="col-span-2 flex items-center gap-1"><span className="text-sky-500 uppercase tracking-wider text-[8px] w-12">Name:</span> <span className="text-slate-900 text-xs truncate uppercase">{student.name}</span></div>
            <div className="col-span-1 flex items-center gap-1"><span className="text-sky-500 uppercase tracking-wider text-[8px] w-10">Adm No:</span> <span className="text-slate-900">{student.admissionNo}</span></div>
            <div className="col-span-1 flex items-center gap-1"><span className="text-sky-500 uppercase tracking-wider text-[8px] w-10">Gender:</span> <span className="text-slate-900 uppercase">{student.gender || '—'}</span></div>
            <div className="col-span-1 flex items-center gap-1"><span className="text-sky-500 uppercase tracking-wider text-[7px] w-12">Class:</span> <span className="text-sky-700 font-black">{student.className}</span></div>
            {showPos && <div className="col-span-1 flex items-center gap-1"><span className="text-sky-500 uppercase tracking-wider text-[7px] w-10">Position:</span> <span className="text-sky-700 font-black">{student.position || '-'}</span></div>}
            <div className="col-span-1 flex items-center gap-1"><span className="text-sky-500 uppercase tracking-wider text-[7px] w-10">Average:</span> <span className="text-sky-700 font-black">{percentage}%</span></div>
            <div className="col-span-1 flex items-center gap-1"><span className="text-sky-500 uppercase tracking-wider text-[7px] w-10">Total:</span> <span className="text-slate-900 font-black">{totalScoreObtained}/{totalObtainable}</span></div>
          </div>

          {/* Main Scores Table */}
          <div className="bg-white rounded-xl overflow-hidden shadow-xs border border-sky-100 mb-2">
            <table className="w-full text-left border-collapse text-[10.5px]">
              <thead>
                <tr className="bg-sky-50 text-sky-800">
                  <th className="px-2 py-1 font-black uppercase tracking-wider border-b border-sky-100 border-r w-1/3">Subject</th>
                  {caList.map(ca => (
                    <th key={ca.id} className="px-1 py-1 font-black uppercase tracking-wider border-b border-sky-100 border-r text-center w-8">{ca.name} ({ca.max})</th>
                  ))}
                  <th className="px-1 py-1 font-black uppercase tracking-wider border-b border-sky-100 border-r text-center w-8">Exam ({extras?.examMax ?? 60})</th>
                  <th className="px-1.5 py-1 font-black uppercase tracking-wider border-b border-sky-100 border-r text-center w-10">Total</th>
                  <th className="px-1 py-1 font-black uppercase tracking-wider border-b border-sky-100 border-r text-center w-10">Grade</th>
                  {showPos && <th className="px-1 py-1 font-black uppercase tracking-wider border-b border-sky-100 border-r text-center w-8 text-sky-900 bg-sky-100/50">Pos</th>}
                  <th className="px-2 py-1 font-black uppercase tracking-wider border-b border-sky-100">Remark</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 font-semibold text-slate-700">
                {subjectKeys.map((sub, idx) => {
                  const score = scores[sub];
                  return (
                    <tr key={sub} className={idx % 2 === 0 ? 'bg-white' : 'bg-slate-50/50'}>
                      <td className="px-2 py-0.5 border-r border-slate-100 font-bold uppercase truncate max-w-[120px] text-slate-900">{sub}</td>
                      {caList.map(ca => (
                        <td key={ca.id} className="px-1 py-0.5 border-r border-slate-100 text-center">
                          {score?.[ca.id] ?? '-'}
                        </td>
                      ))}
                      <td className="px-1 py-0.5 border-r border-slate-100 text-center">{score?.exam ?? '-'}</td>
                      <td className="px-1.5 py-0.5 border-r border-slate-100 text-center font-black text-sky-700 bg-sky-50/30">
                        {subjectTotal(score) ?? '-'}
                      </td>
                      <td className="px-1 py-0.5 border-r border-slate-100 text-center font-black text-sky-600">{score?.grade ?? '-'}</td>
                      {showPos && <td className="px-1 py-0.5 border-r border-slate-100 text-center font-black text-sky-700 bg-sky-50/50">{score?.position ?? '-'}</td>}
                      <td className="px-2 py-0.5 italic t-faint text-[9.5px] truncate">{score?.remark ?? '-'}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Lower Matrix & Comments */}
          <div className="grid grid-cols-12 gap-2 mb-2">
            {/* Attendance & Grading */}
            <div className="col-span-5 space-y-1">
              <div className="bg-white rounded-lg shadow-xs border border-sky-100 overflow-hidden">
                <div className="bg-sky-50 text-sky-800 text-center font-black uppercase tracking-widest text-[8px] py-0.5 border-b border-sky-100">Attendance</div>
                <div className="p-1 flex justify-between text-[9px] font-bold t-faint2">
                  <div className="text-center"><div className="text-xs font-black text-slate-900">{attendanceObj?.opened ?? '—'}</div><div>Opened</div></div>
                  <div className="text-center"><div className="text-xs font-black text-emerald-600">{attendanceObj?.present ?? '—'}</div><div>Present</div></div>
                  <div className="text-center"><div className="text-xs font-black text-rose-500">{attendanceObj?.absent ?? '—'}</div><div>Absent</div></div>
                </div>
              </div>
              <div className="bg-white rounded-lg p-1.5 shadow-xs border border-sky-100">
                <h3 className="text-[8px] font-black uppercase text-sky-500 mb-0.5 tracking-widest">Grading Scale</h3>
                <div className="space-y-0.5 text-[9px]">
                  {grades.map(g => (
                    <div key={g.grade} className="flex items-center justify-between font-bold t-faint2">
                      <div className="flex items-center gap-1 w-12">
                        <span className="w-3.5 h-3.5 rounded bg-sky-100 text-sky-700 flex items-center justify-center font-black">{g.grade}</span>
                        <span>{g.min}-{g.max}%</span>
                      </div>
                      <span className="uppercase t-faint truncate">{g.remark}</span>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            {/* Comments Section */}
            <div className="col-span-7 space-y-1">
              <div className="bg-white rounded-lg p-1.5 shadow-xs border border-sky-100">
                <h3 className="text-[8px] font-black uppercase text-sky-500 mb-0.5 tracking-widest">Class Teacher's Remark</h3>
                <p className="text-[10px] font-bold text-slate-800 leading-snug italic border-b border-dashed border-slate-200 pb-0.5 min-h-[15px]">
                  {extras?.comments?.teacher || ''}
                </p>
              </div>
              <div className="bg-white rounded-lg p-1.5 shadow-xs border border-sky-100">
                <h3 className="text-[8px] font-black uppercase text-sky-500 mb-0.5 tracking-widest">Head Teacher's Remark</h3>
                <p className="text-[10px] font-bold text-slate-800 leading-snug italic border-b border-dashed border-slate-200 pb-0.5 min-h-[15px]">
                  {extras?.comments?.principal || ''}
                </p>
              </div>
            </div>
          </div>
        </div>

        {/* Signatures & Footer */}
        <div className="pt-2 mt-3 border-t-2 border-dashed border-sky-200 grid grid-cols-3 gap-4 text-center text-[9px] font-black t-faint uppercase tracking-widest">
          <div className="space-y-0.5">
            <div className="border-b-2 border-slate-300 h-4"></div>
            <div>Class Teacher's Sign</div>
          </div>
          <div className="space-y-0.5 relative">
            <div className="border-b-2 border-slate-300 h-4 flex items-end justify-center pb-0.5 text-slate-900 text-[8px] font-bold">{school.principal}</div>
            <div>Head Teacher's Sign</div>
          </div>
          <div className="space-y-0.5">
            <div className="border-b-2 border-slate-300 h-4 flex items-end justify-center pb-0.5 text-slate-900 font-bold">{extras?.nextTermBegins || school.resumptionDate || ''}</div>
            <div>Next Term Begins</div>
          </div>
        </div>
      </div>
    </div>
  );
};
