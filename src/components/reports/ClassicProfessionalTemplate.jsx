import { subjectTotal, termOrdinal, cn, toDossierReport } from './shared';
import React from 'react';



export const ClassicProfessionalTemplate = ({ data }) => {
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

  // Term obtainable for the performance summary bar (same scored-only
  // counting the adapter uses for the average itself).
  const totalObtainable = Object.values(scores).filter(s => subjectTotal(s) !== null).length * 100;

  return (
    <div className="bg-white w-[210mm] max-w-[210mm] p-[6mm] box-border font-serif text-black border-[6px] border-double border-gray-800 mx-auto print:m-0 print:border-[6px] relative flex flex-col">
      <style>{`
        .t-muted { color: #5b6b82; }
        .t-faint { color: #7c8da6; }
        .t-faint2 { color: #94a3b8; }
        .t-accent5 { color: $#e5e5e5; }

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
      
      <div className="border border-black p-3 flex flex-col">
        <div>
          {/* Header */}
          <div className="flex items-center justify-between border-b-2 border-black pb-2 mb-2">
            <div className="w-14 h-14 border border-black p-1 flex items-center justify-center shrink-0">
               {school.logoUrl ? (
                 <img src={school.logoUrl} alt="Logo" className="w-full h-full object-contain" />
               ) : (
                 <div className="text-sm font-bold">LOGO</div>
               )}
            </div>
            <div className="text-center flex-grow px-2">
              <h1 className="text-lg font-bold uppercase mb-0.5 leading-tight">{school.name}</h1>
              {school.motto && <p className="text-[8px] italic mb-0.5">"{school.motto}"</p>}
              <p className="text-[8px] uppercase font-bold tracking-wider leading-relaxed">{school.address}</p>
            </div>
            {student.photoUrl && (
              <div className="w-14 h-14 border border-black p-0.5 bg-gray-50 shrink-0 overflow-hidden">
                <img src={student.photoUrl} alt="Student" className="w-full h-full object-cover" />
              </div>
            )}
          </div>

          <div className="text-center mb-2">
             <h2 className="text-xs font-bold underline uppercase tracking-widest">{isFinalTermCard ? 'Terminal Report Card' : 'Term Report Card'}</h2>
             <p className="text-[10px] font-bold mt-0.5">{school.term}, {school.session} Session</p>
          </div>

          {/* Student Info */}
          <div className="grid grid-cols-2 gap-x-4 gap-y-1 mb-2 text-[11px] border border-black p-2 bg-gray-50/50">
             <div className="flex gap-2 items-end"><span className="font-bold whitespace-nowrap">Name:</span> <span className="border-b border-dotted border-black flex-grow truncate pb-0.5">{student.name}</span></div>
             <div className="flex gap-2 items-end"><span className="font-bold whitespace-nowrap">Adm No:</span> <span className="border-b border-dotted border-black flex-grow pb-0.5">{student.admissionNo}</span></div>
             <div className="flex gap-2 items-end"><span className="font-bold whitespace-nowrap">Class:</span> <span className="border-b border-dotted border-black flex-grow pb-0.5">{student.className}</span></div>
             <div className="flex gap-2 items-end"><span className="font-bold whitespace-nowrap">Gender:</span> <span className="border-b border-dotted border-black flex-grow pb-0.5">{student.gender}</span></div>
          </div>

          {/* Scores Table */}
          <table className="w-full border-collapse border border-black text-[11px] mb-2">
            <thead>
              <tr className="bg-gray-100 text-[10px]">
                <th className="border border-black px-2 py-1 text-left uppercase font-bold tracking-wider">Subjects</th>
                {caList.map(ca => (
                  <th key={ca.id} className="border border-black px-1 py-1 text-center w-10 font-bold">{ca.name} ({ca.max})</th>
                ))}
                <th className="border border-black px-1 py-1 text-center w-10 font-bold">Exam ({extras?.examMax ?? 60})</th>
                <th className="border border-black px-1 py-1 text-center w-10 font-bold">Total</th>
                <th className="border border-black px-1 py-1 text-center w-10 font-bold">Grade</th>
                {showPos && <th className="border border-black px-1 py-1 text-center w-10 font-bold">Pos</th>}
                <th className="border border-black px-2 py-1 text-left font-bold">Remarks</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(scores).map(([subject, score]) => (
                <tr key={subject} className="break-inside-avoid">
                  <td className="border border-black px-2 py-0.5 font-bold uppercase truncate max-w-[140px]">{subject}</td>
                  {caList.map(ca => (
                    <td key={ca.id} className="border border-black px-1 py-0.5 text-center">
                      {score?.[ca.id] ?? '-'}
                    </td>
                  ))}
                  <td className="border border-black px-1 py-0.5 text-center">{score.exam ?? '-'}</td>
                  <td className="border border-black px-1 py-0.5 text-center font-bold">
                    {subjectTotal(score) ?? '-'}
                  </td>
                  <td className="border border-black px-1 py-0.5 text-center font-bold">{score.grade ?? '-'}</td>
                  {showPos && <td className="border border-black px-1 py-0.5 text-center font-bold">{score.position ?? '-'}</td>}
                  <td className="border border-black px-2 py-0.5 text-[10px] italic truncate max-w-[140px]">{score.remark ?? '-'}</td>
                </tr>
              ))}
            </tbody>
          </table>

          {/* Term Performance Summary - grand total and the pupil's
              overall average, which this template never printed
              (Abiodun, 2026-12-08). */}
          {student.grandTotal !== undefined && student.average !== undefined && (
            <div className="border border-black px-2 py-1 mb-2 flex items-center justify-between text-[10px]">
              <span>Grand Total: <strong>{student.grandTotal} / {totalObtainable}</strong></span>
              <span>Overall Average: <strong>{student.average}%</strong></span>
              {showPos && <span>Position: <strong>{student.position ?? '-'}</strong></span>}
              <span>Class Size: <strong>{student.totalStudents ?? '-'}</strong></span>
            </div>
          )}

          {/* Grading Key & Comments */}
          <div className="grid grid-cols-12 gap-2 text-[10px] mb-2">
             <div className="col-span-4 border border-black p-1.5">
                <h3 className="font-bold underline mb-1 uppercase text-[9px]">Grading Key</h3>
                <div className="space-y-0.5 text-[9px]">
                   {grades.map(g => (
                     <div key={g.grade} className="flex justify-between border-b border-gray-100 pb-0.5">
                        <span className="font-bold w-3">{g.grade}</span>
                        <span className="w-8 text-center">{g.min}-{g.max}</span>
                        <span className="italic flex-grow text-right truncate pl-1">{g.remark}</span>
                     </div>
                   ))}
                </div>
             </div>
             <div className="col-span-8 border border-black p-2 space-y-1.5">
                <div className="break-inside-avoid">
                   <h3 className="font-bold underline mb-0.5 uppercase text-[8px]">Class Teacher's Comment:</h3>
                   <p className="italic border-b border-dotted border-black min-h-[1rem] text-[10.5px] leading-snug">
                     {extras?.comments?.teacher || '..................................................................................................'}
                   </p>
                </div>
                <div className="break-inside-avoid">
                   <h3 className="font-bold underline mb-0.5 uppercase text-[8px]">Principal's Comment:</h3>
                   <p className="italic border-b border-dotted border-black min-h-[1rem] text-[10.5px] leading-snug">
                     {extras?.comments?.principal || '..................................................................................................'}
                   </p>
                </div>
                <div className="break-inside-avoid">
                   <h3 className="font-bold underline mb-0.5 uppercase text-[8px]">Next Term Begins:</h3>
                   <p className="border-b border-dotted border-black min-h-[1rem] text-[10.5px] font-bold leading-snug">
                     {school.resumptionDate || ''}
                   </p>
                </div>
             </div>
          </div>
        </div>

        {/* Signatures */}
        <div className="border-t border-black pt-2 mt-3 grid grid-cols-2 gap-8 text-center text-[9px] font-bold uppercase">
           <div className="space-y-0.5 break-inside-avoid">
              <div className="border-b border-black h-5" />
              <p className="tracking-widest">Class Teacher's Signature</p>
           </div>
           <div className="space-y-0.5 break-inside-avoid">
              <div className="border-b border-black h-5 flex items-center justify-center italic font-serif lowercase text-xs leading-none">
                 {school.principal}
              </div>
              <p className="tracking-widest">Principal's Signature & Stamp</p>
           </div>
        </div>
      </div>
    </div>
  );
};
