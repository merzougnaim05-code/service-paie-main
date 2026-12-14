import React, { useState, useEffect, useRef } from 'react';
import { Employee, Settings, PayslipResult } from '../types';
import { JOBS, MONTHS_AR } from '../data/salaryGrids';
import { computePayslip, fmt, amountWordsDZD, isProfessionalWorkerJob } from '../utils/salaryCalculator';
import { exportElementsToPdf } from '../utils/exportPdf';
import JsBarcode from 'jsbarcode';
import { Printer, Download } from 'lucide-react';

interface PayslipViewProps {
  employees: Employee[];
  settings: Settings;
  selectedEmpId?: string;
}

/** الرقم الميكانوغرافي المحفوظ من زر «معطيات المؤسسة» (مفتاح instInfoMecanoV1). */
function getSavedMecano(): string {
  try {
    return (localStorage.getItem('instInfoMecanoV1') || '').replace(/\D/g, '');
  } catch {
    return '';
  }
}

/**
 * توليد الرمز الشريطي CODE128 لمحتوى الكشف كصورة SVG (data URL).
 * CODE128 لا يرمّز العربية، لذا المحتوى أرقام وفواصل فقط
 * (رقم الحساب الجاري - الرقم الميكانوغرافي - الرقم التسلسلي)؛ ويُعرض
 * المحتوى مطبوعاً تحت الأشرطة (displayValue) ليقرأه الإنسان أيضاً.
 */
function makeBarcodeDataUrl(serial: string): string {
  try {
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    JsBarcode(svg, serial, {
      format: 'CODE128',
      width: 2,
      height: 56,
      displayValue: true,
      font: 'monospace',
      fontSize: 15,
      margin: 12, // منطقة بيضاء (quiet zone) حول الأشرطة حتى يقرأها الماسح
      background: '#ffffff',
      lineColor: '#000000',
    });
    const xml = new XMLSerializer().serializeToString(svg);
    return 'data:image/svg+xml;base64,' + btoa(unescape(encodeURIComponent(xml)));
  } catch {
    return '';
  }
}

/**
 * سنوات التغيير في منظومة الأجور والمنح منذ 2008
 * الضغط على السنة يعرض الكشف وفق الأنظمة القانونية السارية في تلك السنة
 */
const CHANGE_YEARS: { year: number; note: string }[] = [
  { year: 2008, note: 'الشبكة الاستدلالية 07-304 — النقطة 45 دج' },
  { year: 2010, note: 'النظام التعويضي الجديد (10-78)' },
  { year: 2011, note: 'منحة الدعم المدرسي 15% (11-171)' },
  { year: 2015, note: 'الجزافية من جانفي والتسيير من سبتمبر (15-176)' },
  { year: 2022, note: '+50 نقطة وسلم IRG جديد (22-138)' },
  { year: 2023, note: '+75 نقطة (23-54 المرحلة الأولى)' },
  { year: 2024, note: '+75 نقطة (23-54 المرحلة الثانية)' },
  { year: 2025, note: 'النظام التعويضي الجديد (25-55)' },
  { year: 2026, note: 'تحديث منح الخدمات الاجتماعية' }
];

/**
 * تجميع كشوف فترة متصلة (3 أو 6 أو 12 شهراً) في كشف مجمع واحد
 */
function buildAggregate(emp: Employee, startMonth: number, count: number, year: number, settings: Settings) {
  const results = Array.from({ length: count }, (_, i) => computePayslip(emp, startMonth + i, year, settings));
  const agg = new Map<string, number>();
  results.forEach(r => {
    r.allAllowances.filter(a => a.amount !== 0 && !a.perfBonus).forEach(a => {
      const key = a.name.replace(/\s*\([^)]*\)\s*$/, '');
      agg.set(key, (agg.get(key) || 0) + a.amount);
    });
  });
  const sum = (f: (r: PayslipResult) => number) => Math.round(results.reduce((s, r) => s + f(r), 0) * 100) / 100;
  return {
    allowanceRows: Array.from(agg.entries()).map(([name, amount]) => ({ name, amount: Math.round(amount * 100) / 100 })),
    basic: sum(r => r.basic),
    seniority: sum(r => r.seniority),
    familyTotal: sum(r => r.familyTotal),
    gross: sum(r => r.gross),
    perfBonusTotal: sum(r => r.perfBonusTotal),
    perfBonusTax: sum(r => r.perfBonusTax),
    salaryIrgTax: sum(r => r.salaryIrgTax),
    cnasDeduction: sum(r => r.cnasDeduction),
    salaryCnasDeduction: sum(r => r.salaryCnasDeduction),
    perfBonusCnasDeduction: sum(r => r.perfBonusCnasDeduction),
    incomeDifference: sum(r => r.incomeDifference),
    experienceDifference: sum(r => r.experienceDifference),
    mutDeduction: sum(r => r.mutDeduction),
    irgTax: sum(r => r.irgTax),
    net: sum(r => r.net),
    years: results[0].years
  };
}

/** الكشف السنوي = فترة مجمعة من 12 شهراً */
function buildAnnual(emp: Employee, year: number, settings: Settings) {
  return buildAggregate(emp, 1, 12, year, settings);
}

/* ================= وثيقة كشف الراتب (صفحة A4 واحدة) ================= */

interface SheetRow {
  name: string;
  detail: string;
  amount: number;
  kind?: 'row' | 'heading' | 'subtotal';
}

const roundMoney = (n: number) => Math.round(n * 100) / 100;

/** الراتب دون المردودية ومجموعه، ثم المردودية الخام وحدها؛ المجموع الكلي في أسفل الجدول. */
function earningsWithPerf(rows: SheetRow[], gross: number, perfBonusTotal: number, perfDetail: string): SheetRow[] {
  if (!(perfBonusTotal > 0)) return rows;
  return [
    ...rows,
    { name: 'مجموع عناصر الراتب دون المردودية', detail: '', amount: roundMoney(gross - perfBonusTotal), kind: 'subtotal' },
    { name: 'علاوة المردودية الخام', detail: perfDetail, amount: perfBonusTotal }
  ];
}

interface DeductionParts {
  perfBonusTotal: number;
  cnasDeduction: number;
  salaryCnasDeduction: number;
  perfBonusCnasDeduction: number;
  irgTax: number;
  salaryIrgTax: number;
  perfBonusTax: number;
  mutDeduction: number;
}

/**
 * اقتطاعات الراتب وحدها ثم اقتطاعات المردودية وحدها.
 * المكوّنات آتية من الحساب المركزي، حيث تحمل المردودية بقية تقريب
 * الضمان والضريبة، فتجمع كل السطور المرئية إلى المجموع النهائي تماماً.
 */
function deductionRows(parts: DeductionParts, cnasRate: number, mutuelleDetail: string): SheetRow[] {
  const mut: SheetRow[] = parts.mutDeduction > 0
    ? [{ name: 'اقتطاع التعاضدية', detail: mutuelleDetail, amount: parts.mutDeduction }]
    : [];
  if (!(parts.perfBonusTotal > 0)) {
    return [
      { name: 'اقتطاع الضمان الاجتماعي (CNAS)', detail: `${fmt(cnasRate)}% من الأجر الخاضع`, amount: parts.cnasDeduction },
      { name: 'اقتطاع الضريبة على الدخل (IRG)', detail: 'سلم الضريبة الساري في سنة الكشف', amount: parts.irgTax },
      ...mut
    ];
  }
  return [
    { name: 'اقتطاعات الراتب', detail: '', amount: 0, kind: 'heading' },
    { name: 'ضمان الراتب (CNAS)', detail: `${fmt(cnasRate)}% دون المردودية`, amount: parts.salaryCnasDeduction },
    { name: 'ضريبة الراتب (IRG)', detail: 'سلم الضريبة الساري في سنة الكشف', amount: parts.salaryIrgTax },
    ...mut,
    { name: 'مجموع اقتطاعات الراتب', detail: '', amount: roundMoney(parts.salaryCnasDeduction + parts.salaryIrgTax + parts.mutDeduction), kind: 'subtotal' },
    { name: 'اقتطاعات المردودية', detail: '', amount: 0, kind: 'heading' },
    { name: 'ضمان المردودية (CNAS)', detail: `${fmt(cnasRate)}% من المردودية الخام`, amount: parts.perfBonusCnasDeduction },
    { name: 'ضريبة المردودية (IRG)', detail: '10% بعد ضمانها', amount: parts.perfBonusTax },
    { name: 'مجموع اقتطاعات المردودية', detail: '', amount: roundMoney(parts.perfBonusCnasDeduction + parts.perfBonusTax), kind: 'subtotal' }
  ];
}

interface SheetSection {
  title: string;
  rows: SheetRow[];
  subtotalLabel: string;
  subtotalAmount: number;
  amountHeader?: string;
}

interface PayslipSheetProps {
  bigTitle: string;
  specimen: boolean;
  serial: string;
  issueDate: string;
  directorate: string;
  madePlace: string;
  institution: string;
  periodLine: React.ReactNode;
  infoItems: { label: string; value: React.ReactNode }[];
  gridLine: React.ReactNode;
  allowances: SheetSection;
  deductions: SheetSection;
  netLabel: string;
  net: number;
  barcodeSrc: string;
}

const PayslipSheet: React.FC<PayslipSheetProps> = ({
  bigTitle,
  specimen,
  serial,
  issueDate,
  directorate,
  madePlace,
  institution,
  periodLine,
  infoItems,
  gridLine,
  allowances,
  deductions,
  netLabel,
  net,
  barcodeSrc
}) => (
  <div className="payslip-page">
    <div
      className="payslip-document bg-white border-2 border-black rounded-2xl p-4 sm:p-5 max-w-[760px] w-full text-black font-bold shadow-lg font-['Noto_Naskh_Arabic',serif] print:shadow-none print:rounded-none"
      style={{ direction: 'rtl' }}
    >
      {/* Header */}
      <div className="text-center pb-2 mb-2 border-b-[3px] border-double border-black">
        <h1 className="text-[11px] sm:text-xs font-bold text-gray-800 mb-0.5">
          الجمهورية الجزائرية الديمقراطية الشعبية
        </h1>
        <h2 className="text-[13px] sm:text-sm font-bold text-gray-900 underline decoration-black mb-1">
          وزارة التربية الوطنية
        </h2>
        <h3 className="text-xl sm:text-2xl font-extrabold text-gray-950 my-1.5 tracking-widest">
          {bigTitle}
        </h3>

        {specimen && (
          <div className="inline-block px-3 py-0.5 border-2 border-solid border-black text-black text-[10px] font-bold rounded mb-1">
            نموذج — غير معتمد للمعاملات الإدارية
          </div>
        )}

        {/* معلومات المؤسسة يميناً والرقم التسلسلي يساراً */}
        <div className="flex justify-between items-start text-[10.5px] sm:text-[11px] text-gray-800 mt-1.5 px-1">
          <div className="text-right space-y-0.5">
            <div><strong>مديرية التربية لولاية {directorate}</strong></div>
            <div><strong>المؤسسة:</strong> {institution}</div>
          </div>
          <div className="text-left space-y-0.5">
            <div><strong>الرقم التسلسلي:</strong> <span className="font-mono">{serial}</span></div>
          </div>
        </div>

        <div className="text-center font-bold text-[13px] text-gray-900 mt-1.5">
          {periodLine}
        </div>
      </div>

      {/* Employee Info — موسّطة في الوسط */}
      <div className="border border-black rounded-lg p-2.5 mb-2.5 text-[11px] leading-relaxed">
        <div className="text-center font-bold text-[13px] text-gray-900 border-b border-black pb-1 mb-1.5">
          مـعـلـومـات الـمـوظـف
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1 text-center">
          {infoItems.map((it, i) => (
            <div key={i} className="border-b border-black pb-0.5">
              <span className="font-bold text-gray-700">{it.label}:</span>{' '}
              <span className="font-black text-gray-950">{it.value}</span>
            </div>
          ))}
        </div>

        <div className="text-center text-[9.5px] sm:text-[10.5px] text-gray-700 mt-1.5 border-t border-black pt-1">
          {gridLine}
        </div>
      </div>

      {/* Allowances Table — الأرقام موسّطة */}
      <div className="mb-2.5">
        <div className="payslip-bar bg-black text-white text-center py-1 font-bold text-[11px] sm:text-xs">
          {allowances.title}
        </div>
        <table className="w-full border-collapse text-[11px] border-2 border-black">
          <thead>
            <tr className="bg-white border-b-2 border-black text-black">
              <th className="p-1 text-right w-[45%]">البيان</th>
              <th className="p-1 text-center w-[32%]">التفاصيل / النسبة</th>
              <th className="p-1 text-center w-[23%] font-mono">{allowances.amountHeader || 'المبلغ (دج)'}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-black">
            {allowances.rows.map((r, i) => r.kind === 'heading' ? (
              <tr key={i} data-row-kind="heading" className="border-y border-black font-black">
                <td colSpan={3} className="p-1 text-center">{r.name}</td>
              </tr>
            ) : (
              <tr key={i} data-row-kind={r.kind || 'row'} className={r.kind === 'subtotal' ? 'border-t border-black font-black' : ''}>
                <td className="p-1 font-bold text-right flex items-center gap-1.5">
                  <span>{r.name}</span>
                </td>
                <td className="p-1 text-center text-gray-800">{r.detail}</td>
                <td className="p-1 text-center font-mono font-bold">{fmt(r.amount)}</td>
              </tr>
            ))}
            <tr className="border-t-2 border-black font-bold">
              <td colSpan={2} className="p-1.5 text-center text-gray-900">{allowances.subtotalLabel}</td>
              <td className="p-1.5 text-center font-mono font-black text-[12px]">{fmt(allowances.subtotalAmount)}</td>
            </tr>
          </tbody>
        </table>
      </div>

      {/* Deductions Table — الأرقام موسّطة */}
      <div className="mb-2.5">
        <div className="text-center font-bold text-[11px] sm:text-xs text-gray-900 py-0.5">
          {deductions.title}
        </div>
        <table className="w-full border-collapse text-[11px] border-2 border-black">
          <tbody className="divide-y divide-black">
            {deductions.rows.map((r, i) => r.kind === 'heading' ? (
              <tr key={i} data-row-kind="heading" className="border-y border-black font-black">
                <td colSpan={3} className="p-1 text-center">{r.name}</td>
              </tr>
            ) : (
              <tr key={i} data-row-kind={r.kind || 'row'} className={r.kind === 'subtotal' ? 'border-t border-black font-black' : ''}>
                <td className="p-1 font-semibold text-right w-[45%] flex items-center gap-1.5">
                  <span>{r.name}</span>
                </td>
                <td className="p-1 text-center text-gray-800 w-[32%]">{r.detail}</td>
                <td className="p-1 text-center font-mono font-bold w-[23%]">{fmt(r.amount)}</td>
              </tr>
            ))}
            <tr className="border-t-2 border-black font-bold">
              <td colSpan={2} className="p-1.5 text-center text-gray-900">{deductions.subtotalLabel}</td>
              <td className="p-1.5 text-center font-mono font-black text-[12px] text-black">
                {fmt(deductions.subtotalAmount)}
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      {/* Net Pay Callout */}
      <div className="net-callout border-2 border-black bg-white p-2 sm:p-2.5 text-center mb-2 rounded-lg">
        <div className="text-[12px] sm:text-sm font-bold text-gray-800 mb-0.5">{netLabel}</div>
        <div className="flex items-baseline justify-center gap-1 text-[#111]">
          <span className="text-xl sm:text-2xl font-black font-mono tracking-tight">{fmt(net)}</span>
          <span className="text-sm sm:text-base font-bold">دج</span>
        </div>
        <div className="text-[9.5px] sm:text-[10.5px] text-gray-800 mt-0.5 italic">
          المبلغ بالأحرف: {amountWordsDZD(net)}
        </div>
      </div>

      {/* حرر بـ والتاريخ — أسفل اليسار */}
      <div className="text-left text-[10px] text-gray-800 mb-1 px-1">
        <strong>حرر بـ:</strong> {madePlace}
        {' '}—{' '}
        <strong>بتاريخ:</strong> <span className="font-mono">{issueDate}</span>
      </div>

      {/* Footer with barcode and signature */}
      <div className="flex justify-between items-center pt-2 border-t border-black text-[10px] text-center">
        <div className="flex-1 text-center">
          <div className="font-bold text-gray-800">إمضاء وختم المقتصد</div>
          <div className="h-8 mt-0.5" />
        </div>

        <div className="flex-1 text-center">
          <div className="font-bold text-gray-800">التحقق من صحة الكشف</div>
          <div className="text-[9px] text-gray-500 mt-0.5">امسح الرمز الشريطي</div>
        </div>

        <div className="flex-1 flex justify-center">
          {barcodeSrc ? (
            <img src={barcodeSrc} alt="الرمز الشريطي" className="payslip-barcode w-full h-auto bg-white p-1" />
          ) : (
            <div className="w-32 h-12 border border-black flex items-center justify-center text-[10px] text-gray-500 bg-white">
              رمز شريطي
            </div>
          )}
        </div>
      </div>
    </div>
  </div>
);

/* ================= الوثيقة الكاملة المدمجة: شهري + سنوي في ورقة A4 واحدة ================= */
/* جدول موحد بإطار واحد: كل بيان سطر واحد وعمودان للمبلغ (الشهري / السنوي) — دون تكرار المنح */

interface MergedTableRow {
  name: string;
  detail: string;
  monthly: number;
  annual: number;
  kind?: 'row' | 'heading' | 'subtotal';
}

interface MergedTableData {
  title: string;
  rows: MergedTableRow[];
  subtotalLabel: string;
  subtotalMonthly: number;
  subtotalAnnual: number;
}

const MergedTable: React.FC<MergedTableData> = ({
  title,
  rows,
  subtotalLabel,
  subtotalMonthly,
  subtotalAnnual
}) => (
  <div className="mb-2.5">
    <div className="payslip-bar bg-black text-white text-center py-1 font-bold text-[11px]">{title}</div>
    <table className="w-full border-collapse text-[10px] border-2 border-black">
      <thead>
        <tr className="bg-white border-b-2 border-black text-black">
          <th className="p-1 text-right w-[34%]">البيان</th>
          <th className="p-1 text-center w-[26%]">التفاصيل / النسبة</th>
          <th className="p-1 text-center w-[20%] font-mono">الشهري (دج)</th>
          <th className="p-1 text-center w-[20%] font-mono">السنوي (دج)</th>
        </tr>
      </thead>
      <tbody className="divide-y divide-black">
        {rows.map((r, i) => r.kind === 'heading' ? (
          <tr key={i} data-row-kind="heading" className="border-y border-black font-black">
            <td colSpan={4} className="p-1 text-center">{r.name}</td>
          </tr>
        ) : (
          <tr key={i} data-row-kind={r.kind || 'row'} className={r.kind === 'subtotal' ? 'border-t border-black font-black' : ''}>
            <td className="p-1 font-bold text-right">
              <span className="inline-flex items-center gap-1.5">
                <span>{r.name}</span>
              </span>
            </td>
            <td className="p-1 text-center text-gray-800">{r.detail || '—'}</td>
            <td className="p-1 text-center font-mono font-bold">{fmt(r.monthly)}</td>
            <td className="p-1 text-center font-mono font-bold">{fmt(r.annual)}</td>
          </tr>
        ))}
        <tr className="border-t-2 border-black font-bold">
          <td colSpan={2} className="p-1.5 text-center text-gray-900">{subtotalLabel}</td>
          <td className="p-1.5 text-center font-mono font-black text-[11.5px]">{fmt(subtotalMonthly)}</td>
          <td className="p-1.5 text-center font-mono font-black text-[11.5px]">{fmt(subtotalAnnual)}</td>
        </tr>
      </tbody>
    </table>
  </div>
);

interface MergedSheetProps {
  specimen: boolean;
  serial: string;
  issueDate: string;
  directorate: string;
  madePlace: string;
  institution: string;
  monthLabel: string;
  year: number;
  infoItems: { label: string; value: React.ReactNode }[];
  gridLine: React.ReactNode;
  earnings: MergedTableData;
  deductions: MergedTableData;
  monthlyNet: number;
  annualNet: number;
  barcodeSrc: string;
}

const MergedPayslipSheet: React.FC<MergedSheetProps> = ({
  specimen,
  serial,
  issueDate,
  directorate,
  madePlace,
  institution,
  monthLabel,
  year,
  infoItems,
  gridLine,
  earnings,
  deductions,
  monthlyNet,
  annualNet,
  barcodeSrc
}) => (
  <div className="payslip-page">
    <div
      className="payslip-document bg-white border-2 border-black rounded-2xl p-4 sm:p-5 max-w-[760px] w-full text-black font-bold shadow-lg font-['Noto_Naskh_Arabic',serif] print:shadow-none print:rounded-none"
      style={{ direction: 'rtl' }}
    >
      {/* Header مشترك */}
      <div className="text-center pb-2 mb-2 border-b-[3px] border-double border-black">
        <h1 className="text-[11px] font-bold text-gray-800 mb-0.5">
          الجمهورية الجزائرية الديمقراطية الشعبية
        </h1>
        <h2 className="text-[13px] font-bold text-gray-900 underline decoration-black mb-1">
          وزارة التربية الوطنية
        </h2>
        <h3 className="text-lg sm:text-xl font-extrabold text-gray-950 my-1 tracking-widest">
          {specimen ? 'كــــشــــف الـــــراتـــــب الشهري والسنوي النموذجي' : 'كــــشــــف الـــــراتـــــب الشهري والسنوي'}
        </h3>

        {specimen && (
          <div className="inline-block px-3 py-0.5 border-2 border-solid border-black text-black text-[10px] font-bold rounded mb-1">
            نموذج — غير معتمد للمعاملات الإدارية
          </div>
        )}

        {/* معلومات المؤسسة يميناً والرقم التسلسلي يساراً */}
        <div className="flex justify-between items-start text-[10.5px] text-gray-800 mt-1.5 px-1">
          <div className="text-right space-y-0.5">
            <div><strong>مديرية التربية لولاية {directorate}</strong></div>
            <div><strong>المؤسسة:</strong> {institution}</div>
          </div>
          <div className="text-left space-y-0.5">
            <div><strong>الرقم التسلسلي:</strong> <span className="font-mono">{serial}</span></div>
          </div>
        </div>

        <div className="text-center font-bold text-[12.5px] text-gray-900 mt-1.5">
          شهر : <span className="text-black text-base font-extrabold">{monthLabel}</span>
          <span className="mx-2 text-gray-400">|</span>
          السنة المالية : <span className="text-black text-base font-extrabold">{year}</span>
          <span className="text-[10px] text-gray-800"> (جانفي — ديسمبر، 12 شهراً)</span>
        </div>
      </div>

      {/* معلومات الموظف — موسّطة، مرة واحدة للوثيقة */}
      <div className="border border-black rounded-lg p-2.5 mb-2.5 text-[10.5px] leading-relaxed">
        <div className="text-center font-bold text-[12px] text-gray-900 border-b border-black pb-1 mb-1.5">
          مـعـلـومـات الـمـوظـف
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-x-3 gap-y-1 text-center">
          {infoItems.map((it, i) => (
            <div key={i} className="border-b border-black pb-0.5">
              <span className="font-bold text-gray-700">{it.label}:</span>{' '}
              <span className="font-black text-gray-950">{it.value}</span>
            </div>
          ))}
        </div>
        <div className="text-center text-[9px] text-gray-700 mt-1.5 border-t border-black pt-1">
          {gridLine}
        </div>
      </div>

      {/* الإطار الموحد للإيرادات: كل منحة سطر واحد — شهري وسنوي جنباً إلى جنب */}
      <MergedTable {...earnings} />

      {/* الإطار الموحد للاقتطاعات */}
      <MergedTable {...deductions} />

      {/* الصافي المزدوج: الشهري يميناً والسنوي يساراً */}
      <div className="net-callout border-2 border-black bg-white p-2 mb-2 rounded-lg grid grid-cols-2">
        <div className="px-1 text-center">
          <div className="text-[11px] font-bold text-gray-800 mb-0.5">الـصـافـي لـلـدفـع (Net à payer)</div>
          <div className="flex items-baseline justify-center gap-1 text-[#111]">
            <span className="text-lg font-black font-mono tracking-tight">{fmt(monthlyNet)}</span>
            <span className="text-xs font-bold">دج</span>
          </div>
          <div className="text-[8.5px] text-gray-800 italic">بالأحرف: {amountWordsDZD(monthlyNet)}</div>
        </div>
        <div className="px-1 text-center border-r-2 border-black">
          <div className="text-[11px] font-bold text-gray-800 mb-0.5">الـصـافـي السـنـوي (Net annuel à payer)</div>
          <div className="flex items-baseline justify-center gap-1 text-[#111]">
            <span className="text-lg font-black font-mono tracking-tight">{fmt(annualNet)}</span>
            <span className="text-xs font-bold">دج</span>
          </div>
          <div className="text-[8.5px] text-gray-800 italic">بالأحرف: {amountWordsDZD(annualNet)}</div>
        </div>
      </div>

      {/* حرر بـ والتاريخ — أسفل اليسار */}
      <div className="text-left text-[10px] text-gray-800 mb-1 px-1">
        <strong>حرر بـ:</strong> {madePlace}
        {' '}—{' '}
        <strong>بتاريخ:</strong> <span className="font-mono">{issueDate}</span>
      </div>

      {/* Footer with barcode and signature — مشترك */}
      <div className="flex justify-between items-center pt-2 border-t border-black text-[10px] text-center">
        <div className="flex-1 text-center">
          <div className="font-bold text-gray-800">إمضاء وختم المقتصد</div>
          <div className="h-8 mt-0.5" />
        </div>

        <div className="flex-1 text-center">
          <div className="font-bold text-gray-800">التحقق من صحة الكشف</div>
          <div className="text-[9px] text-gray-500 mt-0.5">امسح الرمز الشريطي</div>
        </div>

        <div className="flex-1 flex justify-center">
          {barcodeSrc ? (
            <img src={barcodeSrc} alt="الرمز الشريطي" className="payslip-barcode w-full h-auto bg-white p-1" />
          ) : (
            <div className="w-32 h-12 border border-black flex items-center justify-center text-[10px] text-gray-500 bg-white">
              رمز شريطي
            </div>
          )}
        </div>
      </div>
    </div>
  </div>
);

/* ================= الواجهة الرئيسية ================= */

export const PayslipView: React.FC<PayslipViewProps> = ({
  employees,
  settings,
  selectedEmpId
}) => {
  const [empId, setEmpId] = useState<string>(selectedEmpId || employees[0]?.id || '');
  const [month, setMonth] = useState<number>(new Date().getMonth() + 1);
  const [year, setYear] = useState<number>(new Date().getFullYear());
  const [mode, setMode] = useState<'monthly' | 'annual' | 'both' | 'quarterly' | 'semiannual'>('both');
  const [printTarget, setPrintTarget] = useState<'monthly' | 'annual' | 'both' | 'period'>('both');
  const [periodStart, setPeriodStart] = useState<number>(1);
  const [specimen, setSpecimen] = useState<boolean>(false);
  const [exporting, setExporting] = useState<boolean>(false);
  const [barcodeSrc, setBarcodeSrc] = useState<string>('');
  const monthlyRef = useRef<HTMLDivElement>(null);
  const annualRef = useRef<HTMLDivElement>(null);
  const mergedRef = useRef<HTMLDivElement>(null);
  const periodRef = useRef<HTMLDivElement>(null);

  const currentEmployee = employees.find(e => e.id === empId) || employees[0];
  const currentJob = currentEmployee ? JOBS[currentEmployee.jobIdx] : undefined;

  // الرقم التسلسلي للكشف (7 أرقام)
  const serial = currentEmployee
    ? String(currentEmployee.id).replace(/\D/g, '').slice(-7).padStart(7, '0') || '0029381'
    : '';

  // محتوى الرمز الشريطي: رقم الحساب الجاري - الرقم الميكانوغرافي - الرقم التسلسلي
  // - الحساب الجاري: أول تتابع أرقام في postalAccount (القيمة المخزنة قد تضم «مفتاح 44»)
  // - الميكانوغرافي: من الإعدادات (معطيات المؤسسة)، أو المفتاح المحفوظ من زر معطيات المؤسسة
  const accountNum = currentEmployee ? (currentEmployee.postalAccount.match(/\d+/) || [''])[0] : '';
  const mecano = (settings.mecano || '').replace(/\D/g, '') || getSavedMecano();
  const barcodeContent = [accountNum, mecano, serial].join('-');

  const result = currentEmployee
    ? computePayslip(currentEmployee, month, year, settings)
    : null;

  const annual = currentEmployee ? buildAnnual(currentEmployee, year, settings) : null;

  // الفترة المجمعة: ثلاثي (3 أشهر) أو سداسي (6 أشهر) ابتداء من شهر البداية
  const periodCount = mode === 'quarterly' ? 3 : mode === 'semiannual' ? 6 : 0;
  const isPeriodMode = periodCount > 0;
  const clampedStart = isPeriodMode ? Math.min(Math.max(1, periodStart), 12 - periodCount + 1) : 1;
  const periodEnd = clampedStart + periodCount - 1;
  const periodAgg = currentEmployee && isPeriodMode
    ? buildAggregate(currentEmployee, clampedStart, periodCount, year, settings)
    : null;

  // الرمز الشريطي للكشف: رقم الحساب الجاري - الرقم الميكانوغرافي - الرقم التسلسلي
  // مشترك بين الكشوف الأربعة (شهري/سنوي/مدمج/مجمع)
  useEffect(() => {
    if (!currentEmployee || !serial) { setBarcodeSrc(''); return; }
    setBarcodeSrc(makeBarcodeDataUrl(barcodeContent));
  }, [currentEmployee, serial, barcodeContent]);

  const handlePrint = (target: 'monthly' | 'annual' | 'both' | 'period') => {
    setPrintTarget(target);
    setTimeout(() => {
      window.print();
      setPrintTarget('both');
    }, 80);
  };

  const handleDownload = async (target: 'monthly' | 'annual' | 'both' | 'period') => {
    if (exporting) return;
    const els =
      target === 'monthly'
        ? [monthlyRef.current]
        : target === 'annual'
          ? [annualRef.current]
          : target === 'period'
            ? [periodRef.current]
            : mode === 'both'
              ? [mergedRef.current]
              : [monthlyRef.current, annualRef.current];
    const list = els.filter((el): el is HTMLDivElement => !!el);
    if (list.length === 0) return;
    setExporting(true);
    try {
      const nameBase = currentEmployee?.name || 'موظف';
      const filename =
        target === 'monthly'
          ? `كشف_الراتب_الشهري_${nameBase}_${month}_${year}.pdf`
          : target === 'annual'
            ? `كشف_الراتب_السنوي_${nameBase}_${year}.pdf`
            : target === 'period'
              ? `كشف_الراتب_المجمع_${nameBase}_${clampedStart}-إلى-${periodEnd}_${year}.pdf`
              : `كشف_الرواتب_الشهري_والسنوي_${nameBase}_${year}.pdf`;
      await exportElementsToPdf(list, filename);
    } catch (err) {
      console.error(err);
      alert('تعذر توليد ملف PDF، يرجى المحاولة مرة أخرى.');
    } finally {
      setExporting(false);
    }
  };

  if (!currentEmployee || !result || !annual) {
    return (
      <div className="py-12 text-center text-[#64748b]">
        لا يوجد موظف محدد لعرض كشف الراتب. يرجى تسجيل موظف أولاً.
      </div>
    );
  }

  const issueDate = new Date().toLocaleDateString('ar-DZ');
  const index = result.g.base + (currentEmployee.echelon > 0 && currentEmployee.echelon <= result.g.ech.length ? result.g.ech[currentEmployee.echelon - 1] : 0);
  const totalDeductions = Math.round((result.cnasDeduction + result.irgTax + result.mutDeduction) * 100) / 100;
  const annualTotalDeductions = Math.round((annual.cnasDeduction + annual.mutDeduction + annual.irgTax) * 100) / 100;
  const mutuelleDetail = `${fmt(settings.mutuelleRate ?? 1)}% دون المردودية، في حدود 1000 دج`;
  const monthlyPerfDetail = result.allAllowances.find(a => a.perfBonus)?.name.match(/\(([^)]*)\)\s*$/)?.[1] || '';
  const differenceRows = (income: number, experience: number): SheetRow[] => [
    ...(income !== 0 ? [{ name: 'فارق الدخل (يدوي)', detail: '', amount: income }] : []),
    ...(experience !== 0 ? [{ name: 'فارق الخبرة (يدوي)', detail: '', amount: experience }] : [])
  ];

  const monthlyTitle = specimen ? 'كــــشــــف الـــــراتـــــب النموذجي' : 'كــــشــــف الـــــراتـــــب';
  const annualTitle = specimen ? 'كــــشــــف الـــــراتـــــب السنوي النموذجي' : 'كــــشــــف الـــــراتـــــب السنوي';

  const infoItems = [
    { label: 'الاسم واللقب', value: currentEmployee.name },
    { label: 'الوضعية العائلية', value: currentEmployee.marital },
    { label: 'الرتبة / المنصب', value: currentJob?.name || '—' },
    { label: 'عدد الأطفال', value: String(currentEmployee.children).padStart(2, '0') },
    { label: 'الرقم الاستدلالي', value: index },
    { label: 'الصنف / الدرجة', value: isProfessionalWorkerJob(currentJob) ? `${result.g.cat} / ${result.years} سنة` : `${result.g.cat} / ${currentEmployee.echelon}` },
    { label: 'رقم الحساب الجاري (CCP)', value: currentEmployee.postalAccount
      ? <span className="font-mono whitespace-nowrap tracking-tighter text-[10px] sm:text-[10.5px]">{currentEmployee.postalAccount}</span>
      : '—' },
    { label: 'تاريخ التوظيف', value: currentEmployee.hireDate || '—' }
  ];

  const gridLine = (
    <>
      <strong>الشبكة الاستدلالية المعتمدة:</strong> {result.gridName} ({result.gridDecree}) — قيمة النقطة الاستدلالية:{' '}
      <span className="font-mono font-bold">{fmt(result.pointVal)}</span> دج
    </>
  );

  /* ===== صفوف الكشف الشهري ===== */
  const monthlyAllowances: SheetSection = {
    title: 'الـمـنـح والـعـلاوات',
    amountHeader: 'المبلغ (دج)',
    rows: earningsWithPerf([
      { name: 'الأجر القاعدي', detail: `${result.g.base} × ${fmt(result.pointVal)}`, amount: result.basic },
      ...(result.seniority > 0
        ? [{
            name: 'الخبرة المهنية',
            detail: isProfessionalWorkerJob(currentJob) ? `1.4% × ${result.years} سنة` : `الدرجة ${currentEmployee.echelon}`,
            amount: result.seniority
          }]
        : []),
      ...result.allAllowances.filter(a => a.amount !== 0 && !a.perfBonus).map(a => ({
        name: a.name.replace(/\s*\([^)]*\)\s*$/, ''),
        detail: a.name.includes('(') ? a.name.match(/\(([^)]+)\)/)?.[1] || '' : '',
        amount: a.amount
      })),
      ...(result.familyTotal > 0
        ? [{
            name: 'المنح العائلية',
            detail: `${currentEmployee.children} طفل ${currentEmployee.singleWage ? '+ أجر وحيد' : ''}`.trim(),
            amount: result.familyTotal
          }]
        : []),
      ...differenceRows(result.incomeDifference, result.experienceDifference)
    ], result.gross, result.perfBonusTotal, monthlyPerfDetail),
    subtotalLabel: 'الراتب الإجمالي',
    subtotalAmount: result.gross
  };

  const monthlyDeductions: SheetSection = {
    title: 'الاقتطاعات القانونية',
    rows: deductionRows(result, result.cnasRate, mutuelleDetail),
    subtotalLabel: 'إجمالي الاقتطاعات',
    subtotalAmount: totalDeductions
  };

  /* ===== صفوف الكشف السنوي ===== */
  const annualAllowances: SheetSection = {
    title: 'الـمـنـح والـعـلاوات — مجموع 12 شهراً',
    amountHeader: 'المبلغ السنوي (دج)',
    rows: earningsWithPerf([
      { name: 'الأجر القاعدي', detail: `${result.g.base} × ${fmt(result.pointVal)}`, amount: annual.basic },
      ...(annual.seniority > 0
        ? [{
            name: 'الخبرة المهنية',
            detail: isProfessionalWorkerJob(currentJob) ? `1.4% سنوياً — ${annual.years} سنة` : `الدرجة ${currentEmployee.echelon}`,
            amount: annual.seniority
          }]
        : []),
      ...annual.allowanceRows.map(al => ({
        name: al.name,
        detail: '',
        amount: al.amount
      })),
      ...(annual.familyTotal > 0
        ? [{
            name: 'المنح العائلية',
            detail: `${currentEmployee.children} طفل ${currentEmployee.singleWage ? '+ أجر وحيد' : ''}`.trim(),
            amount: annual.familyTotal
          }]
        : []),
      ...differenceRows(annual.incomeDifference, annual.experienceDifference)
    ], annual.gross, annual.perfBonusTotal, 'مجموع 12 شهراً'),
    subtotalLabel: 'الراتب السنوي الإجمالي',
    subtotalAmount: annual.gross
  };

  const annualDeductions: SheetSection = {
    title: 'الاقتطاعات القانونية السنوية',
    rows: deductionRows(annual, result.cnasRate, mutuelleDetail),
    subtotalLabel: 'إجمالي الاقتطاعات السنوية',
    subtotalAmount: annualTotalDeductions
  };

  /* ===== صفوف الكشف المجمع: ثلاثي (3 أشهر) أو سداسي (6 أشهر) ===== */
  const periodTitle = specimen
    ? (mode === 'quarterly' ? 'كــــشــــف الـــــراتـــــب الــثلاثــي النموذجي' : 'كــــشــــف الـــــراتـــــب الســداســي النموذجي')
    : (mode === 'quarterly' ? 'كــــشــــف الـــــراتـــــب الــثلاثــي' : 'كــــشــــف الـــــراتـــــب الســداســي');
  const periodTotalDeductions = periodAgg
    ? Math.round((periodAgg.cnasDeduction + periodAgg.mutDeduction + periodAgg.irgTax) * 100) / 100
    : 0;

  const periodAllowances: SheetSection = {
    title: `الـمـنـح والـعـلاوات — مجموع ${periodCount} أشهر`,
    amountHeader: 'المبلغ المجمع (دج)',
    rows: earningsWithPerf([
      { name: 'الأجر القاعدي', detail: `${result.g.base} × ${fmt(result.pointVal)}`, amount: periodAgg?.basic || 0 },
      ...((periodAgg?.seniority || 0) > 0
        ? [{
            name: 'الخبرة المهنية',
            detail: isProfessionalWorkerJob(currentJob) ? `1.4% شهرياً` : `الدرجة ${currentEmployee.echelon}`,
            amount: periodAgg!.seniority
          }]
        : []),
      ...(periodAgg?.allowanceRows.map(al => ({
        name: al.name,
        detail: '',
        amount: al.amount
      })) || []),
      ...((periodAgg?.familyTotal || 0) > 0
        ? [{
            name: 'المنح العائلية',
            detail: `${currentEmployee.children} طفل ${currentEmployee.singleWage ? '+ أجر وحيد' : ''}`.trim(),
            amount: periodAgg!.familyTotal
          }]
        : []),
      ...differenceRows(periodAgg?.incomeDifference || 0, periodAgg?.experienceDifference || 0)
    ], periodAgg?.gross || 0, periodAgg?.perfBonusTotal || 0, `مجموع ${periodCount} أشهر`),
    subtotalLabel: 'الراتب المجمع الإجمالي',
    subtotalAmount: periodAgg?.gross || 0
  };

  const periodDeductions: SheetSection = {
    title: `الاقتطاعات القانونية — مجموع ${periodCount} أشهر`,
    rows: periodAgg ? deductionRows(periodAgg, result.cnasRate, mutuelleDetail) : [],
    subtotalLabel: 'إجمالي الاقتطاعات المجمعة',
    subtotalAmount: periodTotalDeductions
  };

  /* ===== الجدول الموحد للوثيقة المدمجة: كل بيان سطر واحد بعمودين (شهري / سنوي) ===== */
  // إزالة كل الأقواس الأخيرة حتى يطابق اسم الشهري اسم السنوي المجمّع
  // (مثال: «علاوة المردودية (العمال المهنيون) (30% …)» سطر واحد لا سطران).
  const normName = (s: string) => {
    let out = s.trim();
    while (/\s*\([^)]*\)\s*$/.test(out)) out = out.replace(/\s*\([^)]*\)\s*$/, '').trim();
    return out;
  };

  const earnMap = new Map<string, MergedTableRow>();
  const addEarn = (name: string, detail: string, monthlyAmt: number, annualAmt: number) => {
    const key = normName(name);
    const prev = earnMap.get(key);
    if (prev) {
      prev.monthly += monthlyAmt;
      prev.annual += annualAmt;
      if (!prev.detail && detail) prev.detail = detail;
    } else {
      earnMap.set(key, { name: key, detail, monthly: monthlyAmt, annual: annualAmt });
    }
  };

  addEarn('الأجر القاعدي', `${result.g.base} × ${fmt(result.pointVal)}`, result.basic, annual.basic);
  if (result.seniority > 0 || annual.seniority > 0) {
    addEarn(
      'الخبرة المهنية',
      isProfessionalWorkerJob(currentJob) ? `1.4% × ${result.years} سنة` : `الدرجة ${currentEmployee.echelon}`,
      result.seniority,
      annual.seniority
    );
  }
  result.allAllowances.filter(a => a.amount !== 0 && !a.perfBonus).forEach(a => {
    const m = a.name.match(/\(([^)]+)\)/);
    addEarn(a.name, m ? m[1] : '', a.amount, 0);
  });
  annual.allowanceRows.forEach(al => addEarn(al.name, '', 0, al.amount));
  if (result.familyTotal > 0 || annual.familyTotal > 0) {
    addEarn(
      'المنح العائلية',
      `${currentEmployee.children} طفل ${currentEmployee.singleWage ? '+ أجر وحيد' : ''}`.trim(),
      result.familyTotal,
      annual.familyTotal
    );
  }

  if (result.incomeDifference !== 0 || annual.incomeDifference !== 0) addEarn('فارق الدخل (يدوي)', '', result.incomeDifference, annual.incomeDifference);
  if (result.experienceDifference !== 0 || annual.experienceDifference !== 0) addEarn('فارق الخبرة (يدوي)', '', result.experienceDifference, annual.experienceDifference);
  const mergedHasPerf = result.perfBonusTotal > 0 || annual.perfBonusTotal > 0;

  const unifiedEarnings: MergedTableData = {
    title: 'الـمـنـح والـعـلاوات والإيرادات',
    rows: [
      ...Array.from(earnMap.values()).map(r => ({
        ...r,
        monthly: roundMoney(r.monthly),
        annual: roundMoney(r.annual)
      })),
      ...(mergedHasPerf ? [
        { name: 'مجموع عناصر الراتب دون المردودية', detail: '', monthly: roundMoney(result.gross - result.perfBonusTotal), annual: roundMoney(annual.gross - annual.perfBonusTotal), kind: 'subtotal' as const },
        { name: 'علاوة المردودية الخام', detail: monthlyPerfDetail, monthly: result.perfBonusTotal, annual: annual.perfBonusTotal }
      ] : [])
    ],
    subtotalLabel: 'الراتب الإجمالي',
    subtotalMonthly: result.gross,
    subtotalAnnual: annual.gross
  };

  const unifiedDeductions: MergedTableData = {
    title: 'الاقتطاعات القانونية',
    rows: mergedHasPerf ? [
      { name: 'اقتطاعات الراتب', detail: '', monthly: 0, annual: 0, kind: 'heading' as const },
      { name: 'ضمان الراتب (CNAS)', detail: `${fmt(result.cnasRate)}% دون المردودية`, monthly: result.salaryCnasDeduction, annual: annual.salaryCnasDeduction },
      { name: 'ضريبة الراتب (IRG)', detail: 'سلم الضريبة الساري في سنة الكشف', monthly: result.salaryIrgTax, annual: annual.salaryIrgTax },
      ...(result.mutDeduction > 0 || annual.mutDeduction > 0
        ? [{ name: 'اقتطاع التعاضدية', detail: mutuelleDetail, monthly: result.mutDeduction, annual: annual.mutDeduction }]
        : []),
      { name: 'مجموع اقتطاعات الراتب', detail: '', monthly: roundMoney(result.salaryCnasDeduction + result.salaryIrgTax + result.mutDeduction), annual: roundMoney(annual.salaryCnasDeduction + annual.salaryIrgTax + annual.mutDeduction), kind: 'subtotal' as const },
      { name: 'اقتطاعات المردودية', detail: '', monthly: 0, annual: 0, kind: 'heading' as const },
      { name: 'ضمان المردودية (CNAS)', detail: `${fmt(result.cnasRate)}% من المردودية الخام`, monthly: result.perfBonusCnasDeduction, annual: annual.perfBonusCnasDeduction },
      { name: 'ضريبة المردودية (IRG)', detail: '10% بعد ضمانها', monthly: result.perfBonusTax, annual: annual.perfBonusTax },
      { name: 'مجموع اقتطاعات المردودية', detail: '', monthly: roundMoney(result.perfBonusCnasDeduction + result.perfBonusTax), annual: roundMoney(annual.perfBonusCnasDeduction + annual.perfBonusTax), kind: 'subtotal' as const }
    ] : [
      { name: 'اقتطاع الضمان الاجتماعي (CNAS)', detail: `${fmt(result.cnasRate)}% من الأجر الخاضع`, monthly: result.cnasDeduction, annual: annual.cnasDeduction },
      { name: 'اقتطاع الضريبة على الدخل (IRG)', detail: 'سلم الضريبة الساري في سنة الكشف', monthly: result.irgTax, annual: annual.irgTax },
      ...(result.mutDeduction > 0 || annual.mutDeduction > 0
        ? [{ name: 'اقتطاع التعاضدية', detail: mutuelleDetail, monthly: result.mutDeduction, annual: annual.mutDeduction }]
        : [])
    ],
    subtotalLabel: 'إجمالي الاقتطاعات',
    subtotalMonthly: totalDeductions,
    subtotalAnnual: annualTotalDeductions
  };

  return (
    <div className="py-6 max-w-4xl mx-auto px-4 print:py-0 print:px-0">
      {/* Control bar (no print) */}
      <div className="bg-[#ffffff] border border-[#a7f3d0] rounded-3xl p-5 sm:p-6 shadow-sm mb-6 print:hidden">
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4 pb-4 mb-4 border-b border-[#e2e8f0]">
          <div>
            <h2 className="text-xl sm:text-2xl font-black text-[#0f172a]">
              كشف الرواتب: شهري، سنوي، ثلاثي وسداسي (Fiche de Paie)
            </h2>
            <p className="text-xs text-[#64748b] mt-0.5">
              الوثيقة الكاملة (الافتراضية): الكشف الشهري والسنوي مدمجين — أو اختر كشف الشهر أو السنة، أو كشفاً مجمعاً ثلاثياً (3 أشهر) وسداسياً (6 أشهر) مع تحديد شهر بداية الفترة.
            </p>
          </div>

          <div className="flex items-center gap-2 flex-wrap justify-end">
            {/* أزرار الطباعة والتحميل — حسب النمط المختار */}
            {mode === 'monthly' && (
              <>
                <button
                  onClick={() => handlePrint('monthly')}
                  className="bg-[#047857] hover:bg-[#065f46] text-white px-4 py-2 rounded-xl text-xs sm:text-sm font-bold flex items-center gap-1.5 shadow-sm transition-all cursor-pointer"
                >
                  <Printer className="w-4 h-4" />
                  <span>طباعة الكشف الشهري</span>
                </button>
                <button
                  onClick={() => handleDownload('monthly')}
                  disabled={exporting}
                  className="bg-white hover:bg-[#f1f5f9] text-[#047857] border border-[#047857] px-4 py-2 rounded-xl text-xs sm:text-sm font-bold flex items-center gap-1.5 shadow-sm transition-all cursor-pointer disabled:opacity-60 disabled:cursor-wait"
                >
                  <Download className="w-4 h-4" />
                  <span>{exporting ? 'جاري التوليد...' : 'تحميل الشهري (PDF)'}</span>
                </button>
              </>
            )}

            {mode === 'annual' && (
              <>
                <button
                  onClick={() => handlePrint('annual')}
                  className="bg-[#b45309] hover:bg-[#92400e] text-white px-4 py-2 rounded-xl text-xs sm:text-sm font-bold flex items-center gap-1.5 shadow-sm transition-all cursor-pointer"
                >
                  <Printer className="w-4 h-4" />
                  <span>طباعة الكشف السنوي</span>
                </button>
                <button
                  onClick={() => handleDownload('annual')}
                  disabled={exporting}
                  className="bg-white hover:bg-[#fffbeb] text-[#b45309] border border-[#b45309] px-4 py-2 rounded-xl text-xs sm:text-sm font-bold flex items-center gap-1.5 shadow-sm transition-all cursor-pointer disabled:opacity-60 disabled:cursor-wait"
                >
                  <Download className="w-4 h-4" />
                  <span>{exporting ? 'جاري التوليد...' : 'تحميل السنوي (PDF)'}</span>
                </button>
              </>
            )}

            {isPeriodMode && (
              <>
                <button
                  onClick={() => handlePrint('period')}
                  className="bg-[#0369a1] hover:bg-[#075985] text-white px-4 py-2 rounded-xl text-xs sm:text-sm font-bold flex items-center gap-1.5 shadow-sm transition-all cursor-pointer"
                >
                  <Printer className="w-4 h-4" />
                  <span>{mode === 'quarterly' ? 'طباعة الكشف الثلاثي' : 'طباعة الكشف السداسي'}</span>
                </button>
                <button
                  onClick={() => handleDownload('period')}
                  disabled={exporting}
                  className="bg-white hover:bg-[#f1f5f9] text-[#0369a1] border border-[#0369a1] px-4 py-2 rounded-xl text-xs sm:text-sm font-bold flex items-center gap-1.5 shadow-sm transition-all cursor-pointer disabled:opacity-60 disabled:cursor-wait"
                >
                  <Download className="w-4 h-4" />
                  <span>{exporting ? 'جاري التوليد...' : `تحميل ${mode === 'quarterly' ? 'الثلاثي' : 'السداسي'} (PDF)`}</span>
                </button>
              </>
            )}

            {mode === 'both' && (
              <>
                <button
                  onClick={() => handlePrint('both')}
                  className="bg-[#0f172a] hover:bg-[#1e293b] text-white px-4 py-2 rounded-xl text-xs sm:text-sm font-bold flex items-center gap-1.5 shadow-sm transition-all cursor-pointer"
                >
                  <Printer className="w-4 h-4" />
                  <span>طباعة الوثيقة الكاملة</span>
                </button>
                <button
                  onClick={() => handleDownload('both')}
                  disabled={exporting}
                  className="bg-white hover:bg-[#f1f5f9] text-[#0f172a] border border-[#0f172a] px-4 py-2 rounded-xl text-xs sm:text-sm font-bold flex items-center gap-1.5 shadow-sm transition-all cursor-pointer disabled:opacity-60 disabled:cursor-wait"
                >
                  <Download className="w-4 h-4" />
                  <span>{exporting ? 'جاري التوليد...' : 'تحميل الوثيقة الكاملة (PDF)'}</span>
                </button>
              </>
            )}
          </div>
        </div>

        {/* اختيار نوع الكشف + النسخة النموذجية */}
        <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 mb-4">
          <div className="flex bg-white border border-[#cbd5e1] rounded-xl p-1 gap-1 w-fit">
            <button
              onClick={() => setMode('both')}
              className={`px-4 py-1.5 rounded-lg text-xs sm:text-sm font-bold transition-all cursor-pointer ${mode === 'both' ? 'bg-[#0f172a] text-white shadow-sm' : 'text-[#0f172a] hover:bg-[#f1f5f9]'}`}
            >
              وثيقة كاملة (شهري + سنوي)
            </button>
            <button
              onClick={() => setMode('monthly')}
              className={`px-4 py-1.5 rounded-lg text-xs sm:text-sm font-bold transition-all cursor-pointer ${mode === 'monthly' ? 'bg-[#047857] text-white shadow-sm' : 'text-[#0f172a] hover:bg-[#f1f5f9]'}`}
            >
              كشف شهري
            </button>
            <button
              onClick={() => setMode('annual')}
              className={`px-4 py-1.5 rounded-lg text-xs sm:text-sm font-bold transition-all cursor-pointer ${mode === 'annual' ? 'bg-[#b45309] text-white shadow-sm' : 'text-[#0f172a] hover:bg-[#f1f5f9]'}`}
            >
              كشف سنوي
            </button>
            <button
              onClick={() => setMode('quarterly')}
              className={`px-4 py-1.5 rounded-lg text-xs sm:text-sm font-bold transition-all cursor-pointer ${mode === 'quarterly' ? 'bg-[#0369a1] text-white shadow-sm' : 'text-[#0f172a] hover:bg-[#f1f5f9]'}`}
            >
              كشف ثلاثي (3 أشهر)
            </button>
            <button
              onClick={() => setMode('semiannual')}
              className={`px-4 py-1.5 rounded-lg text-xs sm:text-sm font-bold transition-all cursor-pointer ${mode === 'semiannual' ? 'bg-[#0369a1] text-white shadow-sm' : 'text-[#0f172a] hover:bg-[#f1f5f9]'}`}
            >
              كشف سداسي (6 أشهر)
            </button>
          </div>

          <label className="flex items-center gap-2 text-xs sm:text-sm font-bold text-[#1e293b] cursor-pointer select-none w-fit">
            <input
              type="checkbox"
              checked={specimen}
              onChange={e => setSpecimen(e.target.checked)}
              className="w-4 h-4 accent-[#047857] cursor-pointer"
            />
            كشف الراتب النموذجي (Specimen)
          </label>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div>
            <label className="block text-xs font-bold text-[#1e293b] mb-1">اختيار الموظف</label>
            <select
              value={empId}
              onChange={e => setEmpId(e.target.value)}
              className="w-full bg-white border border-[#cbd5e1] rounded-xl px-3 py-2 text-xs sm:text-sm font-bold text-[#0f172a] focus:outline-none"
            >
              {employees.map(e => (
                <option key={e.id} value={e.id}>
                  {e.name} — ({JOBS[e.jobIdx]?.name || 'موظف'})
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-xs font-bold text-[#1e293b] mb-1">شهر الكشف الشهري</label>
            <select
              value={month}
              onChange={e => setMonth(Number(e.target.value))}
              className="w-full bg-white border border-[#cbd5e1] rounded-xl px-3 py-2 text-xs sm:text-sm focus:outline-none"
            >
              {Object.entries(MONTHS_AR).map(([m, name]) => (
                <option key={m} value={m}>
                  {name} ({m})
                </option>
              ))}
            </select>
          </div>

          {isPeriodMode && (
            <div>
              <label className="block text-xs font-bold text-[#1e293b] mb-1">
                بداية الفترة ({periodCount} أشهر متصلة)
              </label>
              <select
                value={clampedStart}
                onChange={e => setPeriodStart(Number(e.target.value))}
                className="w-full bg-white border border-[#0369a1] rounded-xl px-3 py-2 text-xs sm:text-sm font-bold text-[#0369a1] focus:outline-none shadow-sm"
              >
                {Array.from({ length: 12 - periodCount + 1 }, (_, i) => i + 1).map(m => (
                  <option key={m} value={m}>
                    من {MONTHS_AR[m]} إلى {MONTHS_AR[m + periodCount - 1]}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div>
            <label className="block text-xs font-bold text-[#1e293b] mb-1">السنة (لكلا الكشفين)</label>
            <input
              type="number"
              value={year}
              onChange={e => setYear(Number(e.target.value) || new Date().getFullYear())}
              className="w-full bg-white border border-[#cbd5e1] rounded-xl px-3 py-2 text-xs sm:text-sm font-mono focus:outline-none"
            />
          </div>
        </div>

        {/* سنوات التغيير — الضغط على السنة يفتح الكشف الشهري وفق أنظمتها */}
        <div className="mt-4 pt-4 border-t border-[#e2e8f0]">
          <div className="text-xs font-bold text-[#1e293b] mb-2">
            سنوات التغيير — اضغط على السنة لعرض الكشف الشهري وفق الأنظمة القانونية السارية فيها:
          </div>
          <div className="grid grid-cols-3 sm:grid-cols-5 lg:grid-cols-9 gap-2">
            {CHANGE_YEARS.map(cy => {
              const active = year === cy.year;
              return (
                <button
                  key={cy.year}
                  title={cy.note}
                  onClick={() => { setYear(cy.year); setMode('monthly'); }}
                  className={`rounded-xl border px-2 py-2 text-center transition-all cursor-pointer ${active ? 'bg-[#047857] border-[#047857] text-white shadow' : 'bg-white border-[#cbd5e1] text-[#0f172a] hover:bg-[#f1f5f9]'}`}
                >
                  <div className="text-sm font-black font-mono">{cy.year}</div>
                  <div className={`text-[9px] leading-tight mt-0.5 ${active ? 'text-white/90' : 'text-[#64748b]'}`}>{cy.note}</div>
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* Payslips Container — حسب النمط المختار */}
      <div className={`flex flex-col items-center gap-8 print-t-${printTarget}`}>
        {/* ===== الوثيقة الكاملة المدمجة: شهري + سنوي في ورقة A4 واحدة ===== */}
        {mode === 'both' && (
          <div ref={mergedRef} className="payslip-block w-full flex justify-center">
            <MergedPayslipSheet
              specimen={specimen}
              serial={serial}
              issueDate={issueDate}
              directorate={settings.wilaya || 'باتنة'}
              madePlace={settings.municipality || 'وادي الماء'}
              institution={settings.institution || 'المؤسسة التعليمية'}
              monthLabel={`${MONTHS_AR[month]} ${year}`}
              year={year}
              infoItems={infoItems}
              gridLine={gridLine}
              earnings={unifiedEarnings}
              deductions={unifiedDeductions}
              monthlyNet={result.net}
              annualNet={annual.net}
              barcodeSrc={barcodeSrc}
            />
          </div>
        )}

        {/* ===== الكشف الشهري وحده ===== */}
        {mode === 'monthly' && (
          <div ref={monthlyRef} className="payslip-block payslip-block-monthly w-full flex justify-center">
            <PayslipSheet
              bigTitle={monthlyTitle}
              specimen={specimen}
              serial={serial}
              issueDate={issueDate}
              directorate={settings.wilaya || 'باتنة'}
              madePlace={settings.municipality || 'وادي الماء'}
              institution={settings.institution || 'المؤسسة التعليمية'}
              periodLine={
                <>شهر : <span className="text-black text-base font-extrabold">{MONTHS_AR[month]} {year}</span></>
              }
              infoItems={infoItems}
              gridLine={gridLine}
              allowances={monthlyAllowances}
              deductions={monthlyDeductions}
              netLabel="الـصـافـي لـلـدفـع (Net à payer)"
              net={result.net}
              barcodeSrc={barcodeSrc}
            />
          </div>
        )}

        {/* ===== الكشف السنوي وحده ===== */}
        {mode === 'annual' && (
          <div ref={annualRef} className="payslip-block payslip-block-annual w-full flex justify-center">
            <PayslipSheet
              bigTitle={annualTitle}
              specimen={specimen}
              serial={serial}
              issueDate={issueDate}
              directorate={settings.wilaya || 'باتنة'}
              madePlace={settings.municipality || 'وادي الماء'}
              institution={settings.institution || 'المؤسسة التعليمية'}
              periodLine={
                <>السنة المالية : <span className="text-black text-base font-extrabold">{year}</span> <span className="text-xs text-gray-800">(جانفي — ديسمبر، 12 شهراً)</span></>
              }
              infoItems={infoItems}
              gridLine={gridLine}
              allowances={annualAllowances}
              deductions={annualDeductions}
              netLabel="الـصـافـي السـنـوي لـلـدفـع (Net annuel à payer)"
              net={annual.net}
              barcodeSrc={barcodeSrc}
            />
          </div>
        )}
        {/* ===== الكشف المجمع: ثلاثي / سداسي ===== */}
        {isPeriodMode && periodAgg && (
          <div ref={periodRef} className="payslip-block payslip-block-annual w-full flex justify-center">
            <PayslipSheet
              bigTitle={periodTitle}
              specimen={specimen}
              serial={serial}
              issueDate={issueDate}
              directorate={settings.wilaya || 'باتنة'}
              madePlace={settings.municipality || 'وادي الماء'}
              institution={settings.institution || 'المؤسسة التعليمية'}
              periodLine={
                <>الفترة المجمعة : <span className="text-black text-base font-extrabold">من {MONTHS_AR[clampedStart]} إلى {MONTHS_AR[periodEnd]} {year}</span> <span className="text-xs text-gray-800">({periodCount} أشهر متصلة)</span></>
              }
              infoItems={infoItems}
              gridLine={gridLine}
              allowances={periodAllowances}
              deductions={periodDeductions}
              netLabel="الـصـافـي الـمـجـمـع لـلـفـتـرة (Net à payer)"
              net={periodAgg.net}
              barcodeSrc={barcodeSrc}
            />
          </div>
        )}
      </div>
    </div>
  );
};
