import React from 'react';
import { cn, toDossierReport } from './shared';

// The CRECHE card (template key 'CRECHE'): Creche and Pre-Nursery are
// assessed by observation, so this playful design shows developmental
// grades and remarks only. Nursery 1-3 do scored work and use the full
// report (NurseryFullTemplate) - Abiodun, 2026-12-09.
export const NurseryColorfulTemplate = ({ data }) => {
  data = toDossierReport(data);
  const { school, student, scores, extras, grades } = data;

  const colors = ['bg-rose-100 text-rose-700 border-rose-200', 'bg-amber-100 text-amber-700 border-amber-200', 'bg-emerald-100 text-emerald-700 border-emerald-200', 'bg-sky-100 text-sky-700 border-sky-200', 'bg-violet-100 text-violet-700 border-violet-200'];

  return (
    <div className="bg-white w-full max-w-[210mm] print:w-[210mm] p-[6mm] box-border font-sans text-gray-800 mx-auto print:m-0 print:shadow-none relative flex flex-col">
      <style>{`
        .t-muted { color: #5b6b82; }
        .t-faint { color: #7c8da6; }
        .t-faint2 { color: #94a3b8; }
        .t-accent5 { color: #fde68a; }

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
      
      <div className="border-[4px] border-amber-400 rounded-2xl p-4 relative flex flex-col">
        <div>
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
             <div className="inline-block px-4 py-0.5 bg-sky-500 text-white rounded-full font-black text-[8px] uppercase tracking-[0.2em] shadow-xs mb-1">
               My Progress Report
             </div>
             <p className="text-[9px] font-bold t-faint">{school.term} • {school.session}</p>
          </div>

          {/* Student Info */}
          <div className="bg-white rounded-xl p-2.5 shadow-xs border border-dashed border-gray-200 mb-3 flex items-center gap-3">
             <div className="w-10 h-10 rounded-lg bg-violet-100 flex items-center justify-center text-2xl shadow-inner shrink-0">
                {/^f/i.test(student.gender || '') ? '👧' : /^m/i.test(student.gender || '') ? '👦' : '⭐'}
             </div>
             <div className="grid grid-cols-2 gap-x-4 gap-y-0.5 flex-grow text-xs">
                <div>
                   <span className="text-[7px] font-black text-gray-400 uppercase block leading-none mb-0.5">Superstar Name</span>
                   <span className="text-sm font-black text-gray-700 leading-none truncate block">{student.name}</span>
                </div>
                <div>
                   <span className="text-[7px] font-black text-gray-400 uppercase block leading-none mb-0.5">Class Room</span>
                   <span className="text-sm font-black text-amber-500 leading-none truncate block">{student.className}</span>
                </div>
             </div>
          </div>

          {/* Scores Grid */}
          <div className="grid grid-cols-1 min-[480px]:grid-cols-2 print:grid-cols-2 gap-2 mb-3">
             {Object.entries(scores).length === 0 ? (
               <p className="col-span-2 text-center text-[11px] font-bold text-gray-400 italic py-3">No assessments recorded for this term yet.</p>
             ) : Object.entries(scores).map(([subject, score], idx) => (
               <div key={subject} className={cn("p-2 rounded-xl border flex items-center justify-between break-inside-avoid", colors[idx % colors.length])}>
                  <div className="flex-grow pr-2">
                     <h3 className="font-black text-xs uppercase leading-tight truncate">{subject}</h3>
                     <p className="text-[9px] font-bold opacity-70 mt-0.5 truncate">{score.remark || ''}</p>
                  </div>
                  <div className="w-8 h-8 bg-white rounded-lg flex flex-col items-center justify-center shadow-xs flex-shrink-0">
                     <span className="text-[6px] font-black opacity-40 leading-none">GRADE</span>
                     <span className="text-xs font-black leading-none">{score.grade ?? '—'}</span>
                  </div>
               </div>
             ))}
          </div>

          {/* Remarks */}
          <div className="space-y-2 mb-2">
             <div className="bg-emerald-50 border border-emerald-100 rounded-xl p-2.5 break-inside-avoid">
                <h3 className="text-[8px] font-black text-emerald-600 uppercase mb-0.5 flex items-center gap-1">
                   <span>🌟</span> Teacher's High Five
                </h3>
                <p className="text-[11px] font-bold text-emerald-900 leading-snug italic min-h-[16px]">
                   {extras?.comments?.teacher || ''}
                </p>
             </div>
          </div>
        </div>

        {/* Next Term Begins — always a space on the card: the date when
            the school has set one, otherwise a line to write it in. */}
        <div className="flex items-center gap-2 bg-amber-50 border border-amber-100 rounded-xl px-2.5 py-1.5 mb-2 w-fit">
           <span className="text-[9px] font-black text-amber-600 uppercase">📅 Next Term Begins:</span>
           {school.resumptionDate
             ? <span className="text-[11px] font-black text-amber-900">{school.resumptionDate}</span>
             : <span className="inline-block min-w-[110px] border-b border-dotted border-amber-400"></span>}
        </div>

        {/* Footer */}
        <div className="flex items-end justify-between pt-2 mt-3 border-t border-dashed border-gray-200">
           <div className="text-left">
              <div className="text-[7px] font-black text-gray-400 uppercase mb-1">Teacher's Stamp</div>
              <div className="w-12 h-12 rounded-full border-2 border-rose-400/30 flex items-center justify-center text-rose-500 font-black text-[7px] rotate-12 uppercase text-center p-1 leading-tight">
                 Approved<br/>With Love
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
