import { jsPDF } from "jspdf";
import autoTable from "jspdf-autotable";
import {
  drawAeCircularMonogram,
  drawTiledWatermarks,
} from "@/lib/pdf/weekly-cashflow-ledger";
import type { StockOnlyPdfReportData } from "@/types/domain";

const NAVY: [number, number, number] = [13, 35, 64];
const INK: [number, number, number] = [17, 24, 39];
const MUTED: [number, number, number] = [71, 85, 105];
const BORDER: [number, number, number] = [203, 213, 225];
const BADGE_BG: [number, number, number] = [15, 76, 92];
const WHITE: [number, number, number] = [255, 255, 255];

const PAGE_WIDTH = 210;
const PAGE_HEIGHT = 297;
const MARGIN_LEFT = 12;
const MARGIN_RIGHT = 12;

function formatInt(val: number): string {
  const safe = Number.isFinite(val) ? Math.max(0, Math.round(val)) : 0;
  return new Intl.NumberFormat("en-US", {
    maximumFractionDigits: 0,
  }).format(safe);
}

function formatSlashDate(isoDate: string): string {
  const match = isoDate.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return isoDate;
  return `${Number(match[2])}/${Number(match[3])}/${match[1]}`;
}

/**
 * Generate an AE-branded Stock-Only Inventory PDF.
 * Strictly excludes all cost prices, sale prices, currency values, and profits.
 */
export function buildStockOnlyPdfDoc(report: StockOnlyPdfReportData): jsPDF {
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

  // Title & Filter Scope Header
  doc.setTextColor(...INK);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(12);
  doc.text("STOCK INVENTORY SHEET (QUANTITIES ONLY)", MARGIN_LEFT, 43);

  doc.setFont("helvetica", "bold");
  doc.setFontSize(9);
  doc.text(`Active Filter: ${report.filterLabel}`, MARGIN_LEFT, 49.5, {
    maxWidth: 112,
  });

  doc.setFont("helvetica", "normal");
  doc.setFontSize(8.5);
  doc.setTextColor(...MUTED);
  doc.text(
    "Stock verification sheet · Cost & sale prices intentionally excluded",
    MARGIN_LEFT,
    54.5,
    { maxWidth: 112 },
  );

  doc.setTextColor(...INK);
  doc.setFont("helvetica", "normal");
  doc.setFontSize(9.5);
  doc.text(`Print Date: ${formatSlashDate(report.printDate)}`, rightX, 43, {
    align: "right",
  });

  const badgeText = `Total Units: ${formatInt(report.totalUnitsInStock)} (${formatInt(report.totalUniqueItems)} SKUs)`;
  doc.setFont("helvetica", "bold");
  doc.setFontSize(9);
  const pillW = Math.max(58, doc.getTextWidth(badgeText) + 10);
  const pillH = 7.2;
  const pillX = rightX - pillW;
  const pillY = 45.2;

  doc.setFillColor(...BADGE_BG);
  doc.roundedRect(pillX, pillY, pillW, pillH, 1.5, 1.5, "F");
  doc.setTextColor(...WHITE);
  doc.text(badgeText, pillX + pillW / 2, pillY + 4.9, { align: "center" });

  const bodyRows: string[][] =
    report.rows.length > 0
      ? report.rows.map((r) => [
          String(r.sno),
          r.name,
          r.brandAndCategory,
          r.sku,
          formatInt(r.qtyOnHand),
        ])
      : [["—", "No matching stock items found", report.filterLabel, "—", "0"]];

  bodyRows.push([
    "",
    "SUMMARY TOTAL",
    `Total Unique Items: ${formatInt(report.totalUniqueItems)}`,
    "",
    `${formatInt(report.totalUnitsInStock)} units`,
  ]);

  autoTable(doc, {
    startY: 59,
    head: [
      [
        "S.No",
        "Item Name / Model",
        "Brand / Category",
        "SKU Code",
        "Qty Available",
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
      0: { cellWidth: 14, halign: "center" },
      1: { cellWidth: 66 },
      2: { cellWidth: 48 },
      3: { cellWidth: 32 },
      4: { cellWidth: 26, halign: "right", fontStyle: "bold" },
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
  let footerY = finalY + 10;
  if (footerY > PAGE_HEIGHT - 42) {
    doc.addPage();
    drawTiledWatermarks(doc, shopHeaderUpper);
    footerY = 24;
  }

  doc.setFillColor(248, 250, 252);
  doc.setDrawColor(...BORDER);
  doc.roundedRect(MARGIN_LEFT, footerY, PAGE_WIDTH - MARGIN_LEFT - MARGIN_RIGHT, 11, 1.5, 1.5, "FD");
  doc.setTextColor(...NAVY);
  doc.setFont("helvetica", "bold");
  doc.setFontSize(9);
  doc.text(
    `Total Unique Items: ${formatInt(report.totalUniqueItems)}     |     Total Units in Stock: ${formatInt(report.totalUnitsInStock)}`,
    MARGIN_LEFT + 4,
    footerY + 6.9,
  );

  const sigY = footerY + 24;
  doc.setDrawColor(...INK);
  doc.setLineWidth(0.35);
  doc.line(MARGIN_LEFT, sigY, MARGIN_LEFT + 58, sigY);
  doc.line(rightX - 68, sigY, rightX, sigY);
  doc.setTextColor(...INK);
  doc.setFont("helvetica", "normal");
  doc.setFontSize(8.5);
  doc.text("Storekeeper / Checker Signature", MARGIN_LEFT + 29, sigY + 4.6, {
    align: "center",
  });
  doc.text(
    `Authorized Signature (${report.shopName})`,
    rightX - 34,
    sigY + 4.6,
    { align: "center" },
  );

  return doc;
}

export function generateStockOnlyPdf(report: StockOnlyPdfReportData): string {
  const doc = buildStockOnlyPdfDoc(report);
  const slugFilter = report.filterLabel
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_|_$/g, "")
    .slice(0, 32);
  const filename = `AliEMS_Stock_Only_${slugFilter || "All"}_${report.printDate}.pdf`;
  doc.save(filename);
  return filename;
}
