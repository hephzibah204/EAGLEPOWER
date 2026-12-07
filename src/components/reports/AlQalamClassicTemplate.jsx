import React from 'react';
import { subjectTotal, promotionDisplayText, termOrdinal, cn, toDossierReport } from './shared';



export const AlQalamClassicTemplate = ({ data }) => {
  data = toDossierReport(data);
  const { school, student, scores, extras, grades } = data;
  const showPos = data.showPosition !== false;
  const isFinalTermCard = termOrdinal(school.term) === 3;

  // Compute stats — ONLY subjects with a real total count, on both sides
  // of the fraction (blank subjects used to score 0 and drag the average).
  const subjectKeys = Object.keys(scores);
  const scoredSubjects = subjectKeys
    .map(sub => ({ sub, total: subjectTotal(scores[sub]) }))
    .filter(s => s.total !== null);
  const totalScoreObtained = scoredSubjects.reduce((acc, s) => acc + s.total, 0);
  const totalObtainable = scoredSubjects.length * 100;
  const percentage = totalObtainable > 0 ? Number(((totalScoreObtained / totalObtainable) * 100).toFixed(1)) : 0;

  // No scored subjects -> no grade at all (previously a hard-coded 'F'
  // with remark 'Pass' printed even for a pupil with no scores).
  const matchedGrade = scoredSubjects.length > 0 ? grades.find(g => percentage >= g.min && percentage <= g.max) : undefined;
  const overallGrade = matchedGrade?.grade || '—';
  const overallRemark = matchedGrade?.remark || '';

  // Attendance renders ONLY recorded figures — never an invented 0/0/0.
  const attendanceObj = typeof extras?.attendance === 'string'
    ? (() => {
        try { return JSON.parse(extras.attendance); }
        catch { return null; }
      })()
    : (extras?.attendance || null);

  // Prior-term / session columns exist ONLY when annual data is actually
  // present. In termly mode this template used to print the current term's
  // total under a fixed "3RD TERM (100)" header — a First Term score
  // wearing a Third Term label.
  const hasAnnualData = subjectKeys.some(sub => {
    const s = scores[sub];
    return s?.term1Total !== undefined || s?.term2Total !== undefined || s?.cumulativeAvg !== undefined;
  });

  // Affective & Psychomotor rating arrays
  const affectiveTraits = [
    { name: 'Attentiveness', key: 'attentiveness' },
    { name: 'Honesty', key: 'honesty' },
    { name: 'Neatness', key: 'neatness' },
    { name: 'Politeness', key: 'politeness' },
    { name: 'Punctuality/Assembly', key: 'punctuality' },
    { name: 'Self Control/Calmness', key: 'selfControl' },
    { name: 'Obedience', key: 'obedience' },
    { name: 'Reliability', key: 'reliability' },
    { name: 'Sense Of Responsibility', key: 'responsibility' },
    { name: 'Relationship With Others', key: 'relationship' },
  ];

  const psychomotorSkills = [
    { name: 'Handling Of Tools', key: 'tools' },
    { name: 'Drawing/Painting', key: 'drawing' },
    { name: 'Handwriting', key: 'handwriting' },
    { name: 'Public Speaking', key: 'speaking' },
    { name: 'Speech Fluency', key: 'speech' },
    { name: 'Sports & Games', key: 'sports' },
  ];

  // Retrieve rating value for trait; 0 means not yet assessed
  const getTraitRating = (key) => {
    if (extras?.traits && extras.traits[key] !== undefined) {
      return Number(extras.traits[key]) || 0;
    }
    return 0;
  };

  // Psychomotor ratings are stored separately from affective traits;
  // reading only extras.traits here left this whole section blank.
  const getPsychomotorRating = (key) => {
    if (extras?.psychomotor && extras.psychomotor[key] !== undefined) {
      return Number(extras.psychomotor[key]) || 0;
    }
    return getTraitRating(key);
  };

  return (
    <div className="bg-white w-[210mm] max-w-[210mm] p-[6mm] box-border font-sans text-slate-800 mx-auto print:m-0 print:shadow-none print:bg-white relative flex flex-col">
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
        .report-table th, .report-table td {
          border: 1px solid #94a3b8;
          padding: 3px 5px;
          text-align: left;
        }
        .report-table th {
          background-color: #f1f5f9;
          font-weight: 800;
          font-size: 9.5px;
        }
      `}</style>

      <div>
        {/* HEADER SECTION */}
        <div className="flex items-center justify-between border-b-2 border-indigo-900 pb-2 mb-2">
          {/* Logo */}
          <div className="w-20 h-20 flex items-center justify-center">
            {school.logoUrl ? (
              <img src={school.logoUrl} alt="Logo" className="w-full h-full object-contain" />
            ) : (
              <div className="w-16 h-16 bg-red-100 rounded-full border-4 border-red-800 flex items-center justify-center font-bold text-red-800 text-[10px] text-center p-1 leading-none">
                {school.name.substring(0, 2).toUpperCase()}
              </div>
            )}
          </div>

          {/* School Details */}
          <div className="text-center flex-grow px-4">
            <h1 className="text-xl font-black text-indigo-950 uppercase leading-none tracking-tight">{school.name}</h1>
            {school.motto && <p className="text-[10px] font-black uppercase text-[#464555] mt-0.5 tracking-wider">Motto: {school.motto}</p>}
            <p className="text-[9px] font-semibold text-[#464555]/80 leading-tight mt-1 max-w-md mx-auto">{school.address}</p>
            {(school.contact || school.email) && (
              <p className="text-[9px] font-semibold text-[#464555]/70 mt-0.5">{[school.contact, school.email].filter(Boolean).join(' | ')}</p>
            )}
          </div>

          {/* Student Photo — only when a real photo exists. */}
          {student.photoUrl && (
            <div className="w-[72px] h-[86px] border-2 border-slate-300 rounded-lg overflow-hidden bg-slate-50 shadow-inner shrink-0">
              <img src={student.photoUrl} alt="Student" className="w-full h-full object-cover" />
            </div>
          )}
        </div>

        {/* PERFORMANCE REPORT TITLE STRIP */}
        <div className="bg-indigo-950 text-white text-center py-1.5 rounded-lg mb-3 shadow-sm">
          <h2 className="text-xs font-black uppercase tracking-wider">
            {school.session} – {school.term.toUpperCase()} PUPIL'S PERFORMANCE REPORT
          </h2>
        </div>

        {/* INFO PANELS GRID (Personal Data, Attendance, Performance Summary) */}
        <div className="grid grid-cols-12 gap-2 mb-3 text-[9px]">
          {/* Personal Data (Cols 1-5) */}
          <div className="col-span-5 border border-slate-300 rounded-lg overflow-hidden">
            <div className="t-panel3 t-text text-center font-extrabold uppercase py-0.5 tracking-widest text-[8px]">Personal Data</div>
            <table className="w-full border-collapse">
              <tbody className="divide-y divide-slate-200">
                <tr>
                  <td className="w-16 bg-slate-100 font-extrabold px-2 py-0.5 border-r border-slate-200">NAME:</td>
                  <td className="font-bold px-2 py-0.5 text-indigo-950 truncate uppercase">{student.name}</td>
                </tr>
                <tr>
                  <td className="bg-slate-100 font-extrabold px-2 py-0.5 border-r border-slate-200">ADMN NO:</td>
                  <td className="font-bold px-2 py-0.5 text-indigo-950">{student.admissionNo}</td>
                </tr>
                <tr>
                  <td className="bg-slate-100 font-extrabold px-2 py-0.5 border-r border-slate-200">GENDER:</td>
                  <td className="font-bold px-2 py-0.5 text-indigo-950 uppercase">{student.gender}</td>
                </tr>
                <tr>
                  <td className="bg-slate-100 font-extrabold px-2 py-0.5 border-r border-slate-200">CLASS:</td>
                  <td className="font-bold px-2 py-0.5 text-indigo-950">{student.className}</td>
                </tr>
                <tr>
                  <td className="bg-slate-100 font-extrabold px-2 py-0.5 border-r border-slate-200">D.O.B:</td>
                  <td className="font-bold px-2 py-0.5 text-indigo-950">{student.dob}</td>
                </tr>
                <tr>
                  <td className="bg-slate-100 font-extrabold px-2 py-0.5 border-r border-slate-200">CLUB/SOC:</td>
                  <td className="font-semibold px-2 py-0.5 t-faint2 truncate">{student.club}</td>
                </tr>
              </tbody>
            </table>
          </div>

          {/* Attendance & Duration (Cols 6-8) */}
          <div className="col-span-3 flex flex-col gap-1.5 justify-between">
            <div className="border border-slate-300 rounded-lg overflow-hidden flex-1">
              <div className="t-panel3 t-text text-center font-extrabold uppercase py-0.5 tracking-widest text-[8px]">Attendance</div>
              <table className="w-full border-collapse text-center">
                <thead>
                  <tr className="bg-slate-100 text-[8px] font-extrabold t-faint border-b border-slate-200">
                    <th className="px-1 py-0.5 border-r border-slate-200">Opened</th>
                    <th className="px-1 py-0.5 border-r border-slate-200">Present</th>
                    <th className="px-1 py-0.5">Absent</th>
                  </tr>
                </thead>
                <tbody>
                  <tr className="font-bold text-slate-800 text-[11px]">
                    <td className="px-1 py-1 border-r border-slate-200">{attendanceObj?.opened ?? '—'}</td>
                    <td className="px-1 py-1 border-r border-slate-200 text-indigo-600">{attendanceObj?.present ?? '—'}</td>
                    <td className="px-1 py-1 text-rose-500">{attendanceObj?.absent ?? '—'}</td>
                  </tr>
                </tbody>
              </table>
            </div>

            <div className="border border-slate-300 rounded-lg overflow-hidden">
              <div className="t-panel3 t-text text-center font-extrabold uppercase py-0.5 tracking-widest text-[8px]">{isFinalTermCard ? 'Terminal Duration' : 'Term Duration'}</div>
              <table className="w-full border-collapse text-center">
                <thead>
                  <tr className="bg-slate-100 text-[7px] font-extrabold t-faint border-b border-slate-200">
                    <th className="px-1 py-0.5 border-r border-slate-200">Term Beginning</th>
                    <th className="px-1 py-0.5">Term Ending</th>
                  </tr>
                </thead>
                <tbody>
                  <tr className="font-bold text-slate-800">
                    <td className="px-1 py-0.5 border-r border-slate-200">{extras?.duration?.start}</td>
                    <td className="px-1 py-0.5">{extras?.duration?.end}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>

          {/* Performance Summary (Cols 9-12) */}
          <div className="col-span-4 border border-slate-300 rounded-lg overflow-hidden">
            <div className="t-panel3 t-text text-center font-extrabold uppercase py-0.5 tracking-widest text-[8px]">Performance Summary</div>
            <table className="w-full border-collapse">
              <tbody className="divide-y divide-slate-200 text-right">
                <tr>
                  <td className="bg-slate-100 font-extrabold text-left px-2 py-0.5 border-r border-slate-200">Total Score Obtainable:</td>
                  <td className="font-extrabold px-2 py-0.5 text-slate-800">{totalObtainable}.00</td>
                </tr>
                <tr>
                  <td className="bg-slate-100 font-extrabold text-left px-2 py-0.5 border-r border-slate-200">Total Score Obtained:</td>
                  <td className="font-extrabold px-2 py-0.5 text-indigo-600">{totalScoreObtained}.00</td>
                </tr>
                <tr>
                  <td className="bg-slate-100 font-extrabold text-left px-2 py-0.5 border-r border-slate-200">%TAGE:</td>
                  <td className="font-black px-2 py-0.5 text-emerald-600">{percentage}%</td>
                </tr>
                <tr>
                  <td className="bg-slate-100 font-extrabold text-left px-2 py-0.5 border-r border-slate-200">GRADE:</td>
                  <td className="font-black px-2 py-0.5 text-indigo-950 uppercase">{overallGrade}</td>
                </tr>
                {showPos && (
                <tr>
                  <td className="bg-slate-100 font-extrabold text-left px-2 py-0.5 border-r border-slate-200">POSITION:</td>
                  <td className="font-black px-2 py-0.5 text-indigo-600 uppercase">
                    {student.position}
                  </td>
                </tr>
                )}
                <tr>
                  <td className="bg-slate-100 font-extrabold text-left px-2 py-0.5 border-r border-slate-200">CLASS SIZE:</td>
                  <td className="font-bold px-2 py-0.5 text-slate-800">{student.classSize}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>

        {/* DOMAINS TABLES (Cognitive Domain & Right Columns) */}
        <div className="grid grid-cols-12 gap-3 items-start">
          {/* Left Column: Cognitive Domain (Cols 1-8) */}
          <div className="col-span-8 flex flex-col gap-1.5">
            <h3 className="bg-indigo-950 text-white text-center font-black uppercase py-1 tracking-widest text-[8px] rounded">Cognitive Domain</h3>
            
            <table className="w-full report-table text-[10px]">
              <thead>
                {(() => {
                  const caList = extras?.caComponents && extras.caComponents.length > 0
                    ? extras.caComponents
                    : [{ id: 'ca1', name: 'C.A.', max: (extras?.ca1Max ?? 20) + (extras?.ca2Max ?? 20) }];
                  const totalCAMax = caList.reduce((a, b) => a + (b.max || 0), 0);
                  return (
                    <tr>
                      <th className="w-24">SUBJECTS</th>
                      <th className="text-center w-7">C.A. ({totalCAMax})</th>
                      <th className="text-center w-7">EXAM ({extras?.examMax ?? 60})</th>
                      <th className="text-center w-8">{hasAnnualData ? '3RD TERM (100)' : `${school.term.toUpperCase()} (100)`}</th>
                      {hasAnnualData && <th className="text-center w-8">2ND TERM (100)</th>}
                      {hasAnnualData && <th className="text-center w-8">1ST TERM (100)</th>}
                      {hasAnnualData && <th className="text-center w-8">SESSION AVG (100)</th>}
                      <th className="text-center w-6">GRADE</th>
                      {showPos && <th className="text-center w-8">SUBJ. POS.</th>}
                      <th className="text-center w-12">GRADE REMARKS</th>
                      <th className="text-center w-8">CLASS AVG</th>
                    </tr>
                  );
                })()}
              </thead>
              <tbody className="font-bold text-slate-700 divide-y divide-slate-200">
                {subjectKeys.map((sub) => {
                  const sData = scores[sub];
                  const caList = extras?.caComponents && extras.caComponents.length > 0
                    ? extras.caComponents
                    : [{ id: 'ca1', name: 'C.A.', max: 40 }];
                  let caSum = 0;
                  let hasCa = false;
                  caList.forEach(ca => {
                    if (sData?.[ca.id] !== undefined && sData?.[ca.id] !== '') {
                      caSum += Number(sData[ca.id]) || 0;
                      hasCa = true;
                    }
                  });
                  const t3 = sData?.term3Total !== undefined ? sData.term3Total : (subjectTotal(sData) ?? '-');
                  const t2 = sData?.term2Total !== undefined ? sData.term2Total : '-';
                  const t1 = sData?.term1Total !== undefined ? sData.term1Total : '-';
                  const sessAvg = sData?.cumulativeAvg !== undefined ? `${sData.cumulativeAvg}%` : '-';
                  const subjPos = sData?.position || sData?.annualPosition || '-';
                  const classAvg = sData?.classAvg ? `${sData.classAvg}%` : '-';

                  return (
                    <tr key={sub}>
                      <td className="font-bold text-slate-900 truncate max-w-[100px]">{sub.toUpperCase()}</td>
                      <td className="text-center">{hasCa ? caSum : (sData?.ca1 ?? '-')}</td>
                      <td className="text-center">{sData?.exam !== undefined ? sData.exam : '-'}</td>
                      <td className="text-center text-indigo-950 font-bold">{t3}</td>
                      {hasAnnualData && <td className="text-center text-slate-700">{t2}</td>}
                      {hasAnnualData && <td className="text-center text-slate-700">{t1}</td>}
                      {hasAnnualData && <td className="text-center text-indigo-900 font-black">{sessAvg}</td>}
                      <td className="text-center text-indigo-600 font-black">{sData?.grade ?? '—'}</td>
                      {showPos && <td className="text-center font-black text-indigo-700 bg-indigo-50/50">{subjPos}</td>}
                      <td className="text-center text-[9px] uppercase">{sData?.remark || ''}</td>
                      <td className="text-center t-faint text-[9px]">{classAvg}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Right Column: Affective & Psychomotor Domains + Scale (Cols 9-12) */}
          <div className="col-span-4 flex flex-col gap-2">
            {/* Affective Domain */}
            <div className="border border-slate-300 rounded-lg overflow-hidden">
              <div className="t-panel3 t-text text-center font-extrabold uppercase py-0.5 tracking-wider text-[8.5px] flex justify-between px-2">
                <span>Affective Domain</span>
                <span className="text-[7.5px] tracking-normal font-medium">5 4 3 2 1</span>
              </div>
              <div className="p-1 divide-y divide-slate-100 text-[9px] font-bold">
                {affectiveTraits.map((t) => {
                  const rating = getTraitRating(t.key);
                  return (
                    <div key={t.key} className="flex justify-between py-0.5">
                      <span className="text-slate-700 truncate max-w-[100px]">{t.name}</span>
                      <span className="flex gap-2.5 text-indigo-600 pr-1">
                        {[5, 4, 3, 2, 1].map((n) => (
                          <span key={n} className="w-2 text-center font-black">
                            {rating === n ? '✓' : ''}
                          </span>
                        ))}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Psychomotor Skill */}
            <div className="border border-slate-300 rounded-lg overflow-hidden">
              <div className="t-panel3 t-text text-center font-extrabold uppercase py-0.5 tracking-wider text-[8.5px] flex justify-between px-2">
                <span>Psychomotor Skill</span>
                <span className="text-[7.5px] tracking-normal font-medium">5 4 3 2 1</span>
              </div>
              <div className="p-1 divide-y divide-slate-100 text-[9px] font-bold">
                {psychomotorSkills.map((s) => {
                  const rating = getPsychomotorRating(s.key);
                  return (
                    <div key={s.key} className="flex justify-between py-0.5">
                      <span className="text-slate-700 truncate max-w-[100px]">{s.name}</span>
                      <span className="flex gap-2.5 text-indigo-600 pr-1">
                        {[5, 4, 3, 2, 1].map((n) => (
                          <span key={n} className="w-2 text-center font-black">
                            {rating === n ? '✓' : ''}
                          </span>
                        ))}
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* Grade Scale */}
            <div className="border border-slate-300 rounded-lg overflow-hidden">
              <div className="t-panel3 t-text text-center font-extrabold uppercase py-0.5 tracking-wider text-[8.5px]">Grade Scale</div>
              <table className="w-full border-collapse text-[8.5px] text-left font-semibold">
                <tbody>
                  {grades.map((g) => (
                    <tr key={g.grade} className="border-b border-slate-100">
                      <td className="bg-slate-100 font-extrabold px-1.5 py-0.5 w-6 text-center border-r border-slate-200">{g.grade}</td>
                      <td className="px-1.5 py-0.5 t-faint2">{g.min}-{g.max}%</td>
                      <td className="px-1.5 py-0.5 font-bold text-slate-800 uppercase">{g.remark}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>

      {/* FOOTER SIGN-OFF SECTION */}
      <div className="border-t border-slate-300 pt-2 mt-3 text-[10px] relative">
        <div className="grid grid-cols-12 gap-4">
          {/* Teacher & Principal Remarks */}
          <div className="col-span-8 space-y-1.5">
            <div className="flex gap-1 items-end">
              <span className="font-black text-[#0b1c30] whitespace-nowrap">Class Teacher's Remark:</span>
              <span className="border-b border-dotted border-slate-400 flex-grow italic t-faint2 pb-0.5 truncate leading-none min-h-[14px]">
                {extras?.comments?.teacher || ''}
              </span>
            </div>

            <div className="flex gap-1 items-end mt-1">
              <span className="font-black text-[#0b1c30] whitespace-nowrap">Head Teacher's Remark:</span>
              <span className="border-b border-dotted border-slate-400 flex-grow italic t-faint2 pb-0.5 truncate leading-none min-h-[14px]">
                {extras?.comments?.principal || ''}
              </span>
            </div>
            <div className="flex gap-2 items-center">
              <div className="flex gap-1 items-end flex-grow">
                <span className="font-extrabold t-faint whitespace-nowrap">Name/Sign:</span>
                <span className="border-b border-dotted border-slate-400 flex-grow font-bold text-[#0b1c30] leading-none">{school.principal || '__________________'}</span>
              </div>
            </div>
          </div>

          {/* Promotion & Next term dates + stamp */}
          <div className="col-span-4 flex flex-col justify-end gap-1 font-bold text-right pr-2">
            {extras?.promotion && (
              <div className="text-xs font-black text-indigo-950 flex justify-end gap-1">
                <span>Status:</span>
                <span className="underline uppercase">{promotionDisplayText(extras.promotion, student.className)}</span>
              </div>
            )}
            <div className="t-faint text-[9px] flex justify-end gap-1 mt-0.5">
              <span>Next Session Begins:</span>
              {(extras?.nextTermBegins || school.resumptionDate)
                ? <span className="text-[#0b1c30] font-black">{extras?.nextTermBegins || school.resumptionDate}</span>
                : <span className="inline-block min-w-[110px] border-b border-dotted border-slate-400"></span>}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
