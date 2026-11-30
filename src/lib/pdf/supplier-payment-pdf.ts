import { jsPDF } from "jspdf";
import autoTable from "jspdf-autotable";
import {
  drawAeCircularMonogram,
  drawTiledWatermarks,
} from "@/lib/pdf/weekly-cashflow-ledger";
import type { SupplierPaymentPdfReportData } from "@/types/domain";

const NAVY: [number, number, number] = [13, 35, 64];
const INK: [number, number, number] = [17, 24, 39];
const MUTED: [number, number, number] = [71, 85, 105];
const BORDER: [number, number, number] = [203, 213, 225];
const SUCCESS_PILL: [number, number, number] = [15, 76, 92];
const WHITE: [number, number, number] = [255, 255, 255];

const PAGE_WIDTH = 210;
const PAGE_HEIGHT = 297;
const MARGIN_LEFT = 12;
const MARGIN_RIGHT = 12;

function formatNum(amount: number): string {
  const safe = Number.isFinite(amount)
    ? Math.abs(amount) < 0.005
      ? 0
      : amount
    : 0;
  return new Intl.NumberFormat("en-US", {
    minimumFractionDigits: 0,
    maximumFractionDigits: 2,
  }).format(Math.abs(safe));
}

function formatSlashDate(isoDate: string): string {
  const match = isoDate.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return isoDate;
  return `${Number(match[2])}/${Number(match[3])}/${match[1]}`;
}

/**
 * Generate clean AE-branded Payment-Only Supplier Statement PDF.
 * Contains strictly outgoing Supplier / Party payments — zero expenses, sales, or stock items.
 */
export function buildSupplierPaymentPdfDoc(
  report: SupplierPaymentPdfReportData,
): jsPDF {
  const doc = new jsPDF({
    orientation: "portrait",
    unit: "mm",
    format: "a4",
  });

  const shopHeaderUpper =
    report.shopName.trim().toUpperCase() || "ALI ELECTRONIC";

  drawTiledWatermarks(doc, shopHeaderUpper);
  drawAeCircularMonogram(doc, MARGIN_LEFT + 10, 20);

  const rightX = PAGE_WIDTH - MARGIN_RIGHT;
  doc.setTextColor(...NAVY);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(17.5);
  doc.text(shopHeaderUpper, rightX, 17.5, { align: "right" });

  doc.setTextColor(...MUTED);
  doc.setFont("helvetica", "italic");
  doc.setFontSize(9.5);
  doc.text(
    "Dealer in all kinds of electric Items & Home appliances",
    rightX,
    23,
    { align: "right" },
  );

  doc.setDrawColor(...BORDER);
  doc.setLineWidth(0.35);
  doc.line(MARGIN_LEFT, 33.5, rightX, 33.5);

  // Title & Filter Header
  doc.setTextColor(...INK);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(12);
  doc.text("SUPPLIER PAYMENT STATEMENT", MARGIN_LEFT, 43);

  doc.setFont("helvetica", "bold");
  doc.setFontSize(9.5);
  doc.text(`Party / Supplier: ${report.partyFilterLabel}`, MARGIN_LEFT, 49.5, {
    maxWidth: 112,
  });

  doc.setFont("helvetica", "normal");
  doc.setFontSize(8.5);
  doc.setTextColor(...MUTED);
  doc.text(`Cycle / Period: ${report.periodLabel}`, MARGIN_LEFT, 54.5, {
    maxWidth: 112,
  });

  doc.setTextColor(...INK);
  doc.setFont("helvetica", "normal");
  doc.setFontSize(9.5);
  doc.text(`Print Date: ${formatSlashDate(report.printDate)}`, rightX, 43, {
    align: "right",
  });

  const totalBadge = `Total Paid: ${report.currency} ${formatNum(report.totalAmountPaid)}`;
  doc.setFont("helvetica", "bold");
  doc.setFontSize(9.5);
  const pillW = Math.max(54, doc.getTextWidth(totalBadge) + 10);
  const pillH = 7.2;
  const pillX = rightX - pillW;
  const pillY = 45.2;

  doc.setFillColor(...SUCCESS_PILL);
  doc.roundedRect(pillX, pillY, pillW, pillH, 1.5, 1.5, "F");
  doc.setTextColor(...WHITE);
  doc.text(totalBadge, pillX + pillW / 2, pillY + 4.9, { align: "center" });

  const bodyRows: string[][] =
    report.rows.length > 0
      ? report.rows.map((r) => [
          formatSlashDate(r.date),
          r.partyName,
          r.paymentMode,
          r.notes,
          formatNum(r.amount),
        ])
      : [["—", report.partyFilterLabel, "—", "No payments recorded for this period", "0"]];

  bodyRows.push([
    "",
    "TOTAL AMOUNT PAID",
    "",
    `${report.rows.length} outgoing payment(s)`,
    `${report.currency} ${formatNum(report.totalAmountPaid)}`,
  ]);

  autoTable(doc, {
    startY: 59,
    head: [
      [
        "Date",
        "Supplier / Party Name",
        "Payment Mode",
        "Notes",
        `Amount Sent (${report.currency})`,
      ],
    ],
    body: bodyRows,
    margin: { left: MARGIN_LEFT, right: MARGIN_RIGHT, top: 14, bottom: 26 },
    theme: "grid",
    styles: {
      font: "helvetica",
      fontSize: 8.5,
      textColor: INK,
      lineColor: BORDER,
      lineWidth: 0.25,
      cellPadding: { top: 2.8, right: 2.5, bottom: 2.8, left: 2.5 },
      valign: "middle",
    },
    headStyles: {
      fillColor: NAVY,
      textColor: WHITE,
      fontStyle: "bold",
      fontSize: 8.5,
    },
    columnStyles: {
      0: { cellWidth: 24 },
      1: { cellWidth: 46 },
      2: { cellWidth: 28 },
      3: { cellWidth: 52 },
      4: { cellWidth: 36, halign: "right", fontStyle: "bold" },
    },
    didParseCell(data) {
      if (data.section === "body" && data.row.index === bodyRows.length - 1) {
        data.cell.styles.fillColor = [241, 245, 249];
        data.cell.styles.fontStyle = "bold";
      }
    },
    willDrawPage(hookData) {
      if (hookData.pageNumber > 1) {
        drawTiledWatermarks(doc, shopHeaderUpper);
      }
    },
  });

  const finalY =
    (doc as unknown as { lastAutoTable?: { finalY?: number } }).lastAutoTable
      ?.finalY ?? 150;
  let sigY = finalY + 18;
  if (sigY > PAGE_HEIGHT - 20) {
    doc.addPage();
    drawTiledWatermarks(doc, shopHeaderUpper);
    sigY = 30;
  }

  doc.setDrawColor(...INK);
  doc.setLineWidth(0.35);
  doc.line(MARGIN_LEFT, sigY, MARGIN_LEFT + 58, sigY);
  doc.line(rightX - 68, sigY, rightX, sigY);
  doc.setTextColor(...INK);
  doc.setFont("helvetica", "normal");
  doc.setFontSize(8.5);
  doc.text("Supplier / Party Signature", MARGIN_LEFT + 29, sigY + 4.6, {
    align: "center",
  });
  doc.text(`Authorized Signature (${report.shopName})`, rightX - 34, sigY + 4.6, {
    align: "center",
  });

  return doc;
}

export function generateSupplierPaymentPdf(
  report: SupplierPaymentPdfReportData,
): string {
  const doc = buildSupplierPaymentPdfDoc(report);
  const slugParty = report.partyFilterLabel
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_|_$/g, "")
    .slice(0, 32);
  const filename = `AliEMS_Payments_${slugParty || "All"}_${report.printDate}.pdf`;
  doc.save(filename);
  return filename;
}

