import { refuseUnavailableClaimWriter } from "@/lib/claims/writer-guard";
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { ownRecords } from "@/lib/auth/own-records";
import { PDFDocument, rgb, StandardFonts } from "pdf-lib";
import { applyRateLimit } from "@/lib/rate-limiter";
import { withIdempotency } from "@/lib/idempotency";
import { apiError, fromException } from "@/lib/api-errors";
import {
  buildDetailedMoistureTable,
  DETAILED_MOISTURE_COLUMNS,
  detailedMoistureCells,
} from "@/lib/reports/detailed-moisture-rows";
import { assertMoneyViewer } from "@/lib/auth/redact-money";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const session = await getServerSession(authOptions);

  if (!session?.user || !session.user.id) {
    return apiError(request, {
      code: "UNAUTHORIZED",
      message: "Unauthorized",
      status: 401,
    });
  }
  // RA-8494: prices only for a caller who may see money (never a technician).
  const priceGate = await assertMoneyViewer(session);
  if (!priceGate.ok) {
    return apiError(request, {
      code: priceGate.status === 401 ? "UNAUTHORIZED" : "FORBIDDEN",
      message: priceGate.reason,
      status: priceGate.status,
    });
  }
  const userId = session.user.id;

  const rateLimited = await applyRateLimit(request, {
    windowMs: 60 * 60 * 1000,
    maxRequests: 5,
    prefix: "gen-detailed",
    key: userId,
  });
  if (rateLimited) return rateLimited;
  const { id } = await params;

  // RA-1266: detailed report generation is one of the most expensive
  // endpoints (multi-thousand-token Claude call + pdf-lib CPU). Retry
  // without idempotency burns both.
  return withIdempotency(request, userId, async () => {
    try {
      // Fetch the report with all related data
      const report = await prisma.report.findFirst({
        where: {
          id: id,
          ...(await ownRecords(userId)),
        },
        include: {
          user: {
            select: {
              name: true,
              email: true,
            },
          },
          client: {
            select: {
              name: true,
              email: true,
              phone: true,
              company: true,
            },
          },
          inspection: { select: { claimType: true } },
        },
      });

      if (!report) {
        return apiError(request, {
          code: "NOT_FOUND",
          message: "Report not found",
          status: 404,
        });
      }

      // RA-8899: the detailed report is a water damage document.
      const claimWriterRefusal = refuseUnavailableClaimWriter(
        request,
        "reports/[id]/generate-detailed",
        { hazardType: report.hazardType, claimType: report.inspection?.claimType },
      );
      if (claimWriterRefusal) return claimWriterRefusal;

      // Fetch scope with ALL fields
      let scope = null;
      try {
        const scopeData = await prisma.scope.findFirst({
          where: { reportId: id },
        });
        if (scopeData) {
          scope = {
            ...scopeData,
            siteVariables: scopeData.siteVariables
              ? JSON.parse(scopeData.siteVariables)
              : null,
            labourParameters: scopeData.labourParameters
              ? JSON.parse(scopeData.labourParameters)
              : null,
            equipmentParameters: scopeData.equipmentParameters
              ? JSON.parse(scopeData.equipmentParameters)
              : null,
            chemicalApplication: scopeData.chemicalApplication
              ? JSON.parse(scopeData.chemicalApplication)
              : null,
            timeCalculations: scopeData.timeCalculations
              ? JSON.parse(scopeData.timeCalculations)
              : null,
          };
        }
      } catch {
        // No scope found - continue without it
      }

      // Fetch estimate with ALL fields including lineItems
      let estimate = null;
      try {
        const estimateData = await prisma.estimate.findFirst({
          where: { reportId: id },
          orderBy: { createdAt: "desc" },
          include: {
            lineItems: {
              orderBy: { displayOrder: "asc" },
              select: {
                id: true,
                code: true,
                description: true,
                qty: true,
                unit: true,
                rate: true,
                subtotal: true,
                displayOrder: true,
              },
            },
          },
        });
        if (estimateData) {
          estimate = {
            ...estimateData,
            rateTables: estimateData.rateTables
              ? JSON.parse(estimateData.rateTables)
              : null,
            commercialParams: estimateData.commercialParams
              ? JSON.parse(estimateData.commercialParams)
              : null,
          };
        }
      } catch {
        // No estimate found - continue without it
      }

      // Create PDF
      const pdfDoc = await PDFDocument.create();
      let page = pdfDoc.addPage([595.28, 841.89]); // A4 size
      const { width, height } = page.getSize();

      // Load fonts
      const font = await pdfDoc.embedFont(StandardFonts.Helvetica);
      const boldFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);
      const titleFont = await pdfDoc.embedFont(StandardFonts.HelveticaBold);

      // Professional colors - Cyan theme for RestoreAssist
      const headerBlue = rgb(0.0, 0.63, 0.8); // RestoreAssist Cyan
      const darkColor = rgb(0.0, 0.0, 0.0); // Black text
      const lightGray = rgb(0.7, 0.7, 0.7); // Light gray for lines
      const white = rgb(1, 1, 1); // White

      // Helper function to add new page if needed
      const checkPageBreak = (requiredSpace: number): void => {
        if (yPosition < requiredSpace + 50) {
          page = pdfDoc.addPage([595.28, 841.89]);
          yPosition = height - 60;
        }
      };

      // Helper function to format date
      const formatDate = (date: Date | string | null): string => {
        if (!date) return "N/A";
        const d = typeof date === "string" ? new Date(date) : date;
        return d.toLocaleDateString("en-AU", {
          day: "2-digit",
          month: "2-digit",
          year: "numeric",
        });
      };

      // Helper function to format time
      const formatTime = (date: Date | string | null): string => {
        if (!date) return "N/A";
        const d = typeof date === "string" ? new Date(date) : date;
        return d.toLocaleTimeString("en-AU", {
          hour: "2-digit",
          minute: "2-digit",
          hour12: true,
        });
      };

      // Helper function to sanitize text for WinAnsi encoding
      const sanitizeText = (text: string): string => {
        if (!text) return "";
        // Replace newlines with spaces, remove other problematic characters
        return text
          .replace(/\r\n/g, " ")
          .replace(/\n/g, " ")
          .replace(/\r/g, " ")
          .replace(/\t/g, " ")
          .replace(/[^\x20-\x7E]/g, "") // Remove non-ASCII characters except space
          .replace(/\s+/g, " ") // Replace multiple spaces with single space
          .trim();
      };

      // Helper function to wrap text
      const wrapText = (
        text: string,
        maxWidth: number,
        fontSize: number,
      ): string[] => {
        if (!text) return [""];
        // Sanitize text first
        const sanitizedText = sanitizeText(text);
        const words = sanitizedText.split(" ").filter((w) => w.length > 0);
        const lines: string[] = [];
        let currentLine = "";

        words.forEach((word) => {
          const testLine = currentLine + (currentLine ? " " : "") + word;
          try {
            const textWidth = font.widthOfTextAtSize(testLine, fontSize);

            if (textWidth > maxWidth && currentLine) {
              lines.push(currentLine);
              currentLine = word;
            } else {
              currentLine = testLine;
            }
          } catch {
            // If encoding fails, try to sanitize further
            const sanitizedWord = sanitizeText(word);
            if (sanitizedWord) {
              currentLine =
                currentLine + (currentLine ? " " : "") + sanitizedWord;
            }
          }
        });

        if (currentLine) {
          lines.push(currentLine);
        }

        return lines.length > 0 ? lines : [""];
      };

      // Helper function to draw text with line wrapping
      const _drawWrappedText = (
        text: string,
        x: number,
        y: number,
        maxWidth: number,
        fontSize: number,
        color: any = darkColor,
      ): number => {
        const lines = wrapText(text, maxWidth, fontSize);
        let currentY = y;
        lines.forEach((line) => {
          page.drawText(line, {
            x: x,
            y: currentY,
            size: fontSize,
            font: font,
            color: color,
          });
          currentY -= fontSize + 2;
        });
        return currentY;
      };

      // Helper function to draw checkbox
      const drawCheckbox = (x: number, y: number, checked: boolean): void => {
        // Draw checkbox with better styling
        page.drawRectangle({
          x: x,
          y: y - 10,
          width: 10,
          height: 10,
          borderColor: darkColor,
          borderWidth: 1.5,
        });
        if (checked) {
          // Draw checkmark (X for WinAnsi compatibility)
          page.drawText("X", {
            x: x + 2,
            y: y - 7,
            size: 9,
            font: boldFont,
            color: darkColor,
          });
        }
      };

      let yPosition = height - 50;

      // Header - Professional Blue bar (taller for better presence)
      const headerHeight = 70;
      page.drawRectangle({
        x: 0,
        y: yPosition,
        width: width,
        height: headerHeight,
        color: headerBlue,
      });

      // Logo area on left (simulated with circles)
      const logoX = 50;
      const logoY = yPosition + headerHeight - 25;
      // Draw three overlapping circles (simulated logo) - white circles on blue background
      page.drawCircle({
        x: logoX + 15,
        y: logoY,
        size: 6,
        color: white,
        borderColor: white,
        borderWidth: 1,
      });
      page.drawCircle({
        x: logoX + 23,
        y: logoY,
        size: 6,
        color: white,
        borderColor: white,
        borderWidth: 1,
      });
      page.drawCircle({
        x: logoX + 31,
        y: logoY,
        size: 6,
        color: white,
        borderColor: white,
        borderWidth: 1,
      });

      // "RestoreAssist" text next to circles (white on blue background)
      page.drawText("RestoreAssist", {
        x: logoX + 45,
        y: logoY - 3,
        size: 14,
        font: boldFont,
        color: white,
      });

      // Tagline and RESET FORM button on right side
      page.drawText("Insurance Claims made easier", {
        x: width - 220,
        y: logoY + 5,
        size: 10,
        font: boldFont,
        color: white,
      });

      // RESET FORM button (styled as a button)
      const resetButtonX = width - 110;
      const resetButtonY = logoY - 10;
      page.drawRectangle({
        x: resetButtonX - 5,
        y: resetButtonY - 5,
        width: 80,
        height: 15,
        borderColor: white,
        borderWidth: 1,
        color: rgb(0.9, 0.9, 0.9),
      });
      page.drawText("RESET FORM", {
        x: resetButtonX,
        y: resetButtonY,
        size: 8,
        font: font,
        color: darkColor,
      });

      yPosition -= headerHeight + 20;

      // Main Title - larger and centered
      const titleText = "INITIAL ASSESSMENT / QUOTE REPORT";
      const titleWidth = titleFont.widthOfTextAtSize(titleText, 20);
      page.drawText(titleText, {
        x: (width - titleWidth) / 2,
        y: yPosition,
        size: 20,
        font: titleFont,
        color: darkColor,
      });

      yPosition -= 45;

      // REPORT DETAILS Section
      page.drawText("REPORT DETAILS:", {
        x: 50,
        y: yPosition,
        size: 12,
        font: boldFont,
        color: darkColor,
      });
      yPosition -= 25;

      const reportDetails = [
        {
          label: "Date:",
          value: formatDate(report.inspectionDate),
        },
        { label: "Job Supplier:", value: report.user?.name || "RestoreAssist" },
        { label: "Insurance Company:", value: report.insuranceType || "N/A" },
        { label: "Clients Name:", value: report.clientName || "N/A" },
        { label: "Address:", value: report.propertyAddress || "N/A" },
        { label: "Supervisor:", value: report.user?.name || "N/A" },
        {
          label: "Order Number:",
          value: report.reportNumber || report.id.slice(0, 8),
        },
        {
          label: "Date On-Site:",
          value: formatDate(report.inspectionDate),
        },
        {
          label: "Time On-Site:",
          value: formatTime(report.inspectionDate),
        },
        { label: "Meeting On-Site:", value: report.clientName || "N/A" },
        { label: "Phone Number:", value: report.client?.phone || "N/A" },
      ];

      let leftColY = yPosition;
      let rightColY = yPosition;
      const colWidth = 250;
      const labelWidth = 100;

      reportDetails.forEach((detail, index) => {
        const isLeftCol = index % 2 === 0;
        const currentY = isLeftCol ? leftColY : rightColY;

        checkPageBreak(22); // Better spacing

        // Label - fixed width for alignment
        page.drawText(sanitizeText(`${detail.label}`), {
          x: isLeftCol ? 50 : 50 + colWidth,
          y: currentY,
          size: 10,
          font: font,
          color: darkColor,
        });

        const valueX = isLeftCol ? 50 + labelWidth : 50 + colWidth + labelWidth;
        const valueWidth = isLeftCol
          ? colWidth - labelWidth - 20
          : width - valueX - 50;

        // Draw underline (thicker, more visible, consistent length)
        const underlineY = currentY - 4;
        const underlineLength = Math.min(valueWidth, 200); // Consistent max length
        page.drawLine({
          start: { x: valueX, y: underlineY },
          end: { x: valueX + underlineLength, y: underlineY },
          thickness: 0.8,
          color: darkColor,
        });

        // Draw value text (sanitize first) - positioned on underline, no overlap
        const sanitizedValue = sanitizeText(detail.value);
        const valueLines = wrapText(sanitizedValue, valueWidth, 10);
        let valueY = currentY;
        for (let i = 0; i < valueLines.length; i++) {
          if (valueY < 50) break; // Prevent overlap with footer
          page.drawText(sanitizeText(valueLines[i]), {
            x: valueX,
            y: valueY,
            size: 10,
            font: font,
            color: darkColor,
          });
          valueY -= 13;
        }

        // Update column positions with consistent spacing
        if (isLeftCol) {
          leftColY = Math.min(leftColY, valueY - 8);
        } else {
          rightColY = Math.min(rightColY, valueY - 8);
        }
      });

      yPosition = Math.min(leftColY, rightColY) - 30;

      // CONTACT AND INSPECTION DETAILS Section
      checkPageBreak(150);
      page.drawText("CONTACT AND INSPECTION DETAILS:", {
        x: 50,
        y: yPosition,
        size: 12,
        font: boldFont,
        color: darkColor,
      });
      yPosition -= 25;

      const contactDetails = [
        {
          label: "Phone Number (Client):",
          value: report.client?.phone || "N/A",
          checkbox: false,
        },
        {
          label: "Date Contacted:",
          value: formatDate(report.inspectionDate),
          checkbox: false,
        },
        {
          label: "Time Contacted:",
          value: formatTime(report.inspectionDate),
          checkbox: false,
        },
        {
          label: "Present @ Inspection:",
          value: report.clientName || "N/A",
          checkbox: false,
        },
        {
          label: "Claim Covered:",
          value: "Not recorded",
          checkbox: false,
        },
        { label: "Photos Taken:", value: "Yes", checkbox: true },
        {
          label: "Stabilisation Completed:",
          value: report.safetyHazards ? "Yes" : "No",
          checkbox: true,
        },
        {
          label: "Cause of Loss:",
          value: report.sourceOfWater || "N/A",
          checkbox: false,
        },
      ];

      leftColY = yPosition;
      rightColY = yPosition;

      contactDetails.forEach((detail, index) => {
        const isLeftCol = index % 2 === 0;
        const currentY = isLeftCol ? leftColY : rightColY;

        checkPageBreak(20);

        page.drawText(sanitizeText(`${detail.label}`), {
          x: isLeftCol ? 50 : 50 + colWidth,
          y: currentY,
          size: 10,
          font: font,
          color: darkColor,
        });

        if (detail.checkbox) {
          const checkboxX = isLeftCol
            ? 50 + labelWidth
            : 50 + colWidth + labelWidth;
          drawCheckbox(checkboxX, currentY, detail.value === "Yes");
          page.drawText(sanitizeText(detail.value), {
            x: checkboxX + 15,
            y: currentY,
            size: 10,
            font: font,
            color: darkColor,
          });
          if (detail.value === "Yes") {
            // Also draw "No" checkbox unchecked
            drawCheckbox(checkboxX + 50, currentY, false);
            page.drawText("No", {
              x: checkboxX + 65,
              y: currentY,
              size: 10,
              font: font,
              color: darkColor,
            });
          }
        } else {
          const valueX = isLeftCol
            ? 50 + labelWidth
            : 50 + colWidth + labelWidth;
          const valueWidth = isLeftCol
            ? colWidth - labelWidth - 20
            : width - valueX - 50;
          const sanitizedValue = sanitizeText(detail.value);
          const valueLines = wrapText(sanitizedValue, valueWidth, 10);
          let valueY = currentY;
          for (let i = 0; i < valueLines.length; i++) {
            if (valueY < 50) break; // Prevent overlap with footer
            if (i > 0) valueY -= 12; // Prevent overlap
            page.drawText(sanitizeText(valueLines[i]), {
              x: valueX,
              y: valueY,
              size: 10,
              font: font,
              color: darkColor,
            });
          }
          if (isLeftCol) {
            leftColY = Math.min(leftColY, valueY - 8);
          } else {
            rightColY = Math.min(rightColY, valueY - 8);
          }
        }

        if (!detail.checkbox) {
          if (isLeftCol) {
            leftColY -= 20;
          } else {
            rightColY -= 20;
          }
        } else {
          if (isLeftCol) {
            leftColY -= 20;
          } else {
            rightColY -= 20;
          }
        }
      });

      yPosition = Math.min(leftColY, rightColY) - 30;

      // MOISTURE READINGS Table
      checkPageBreak(200);
      page.drawText("MOISTURE READINGS:", {
        x: 50,
        y: yPosition,
        size: 12,
        font: boldFont,
        color: darkColor,
      });
      yPosition -= 25;

      // RA-8548 follow-up: rows come only from saved readings, through the
      // shared reader. No rows from scope data, no padding rows, and no
      // benchmark or percentage that no saved record supports.
      const moistureTable = buildDetailedMoistureTable({
        moistureReadings: report.moistureReadings,
        tier2: report.tier2Responses,
        scope,
      });

      if (moistureTable.emptyMessage) {
        page.drawText(sanitizeText(moistureTable.emptyMessage), {
          x: 55,
          y: yPosition,
          size: 10,
          font: font,
          color: darkColor,
        });
        yPosition -= 18;
      }

      let colX = 55;
      if (moistureTable.rows.length > 0) {
        const tableHeaderY = yPosition;
        page.drawRectangle({
          x: 50,
          y: tableHeaderY - 18,
          width: width - 100,
          height: 22,
          color: headerBlue,
        });

        colX = 55;
        DETAILED_MOISTURE_COLUMNS.forEach((col) => {
          page.drawText(col.label, {
            x: colX + 5,
            y: tableHeaderY - 7,
            size: 10,
            font: boldFont,
            color: white,
          });
          colX += col.width;
        });

        yPosition -= 35;

        for (const row of moistureTable.rows) {
          const cellLines = detailedMoistureCells(row).map((value, idx) =>
            wrapText(
              sanitizeText(value),
              DETAILED_MOISTURE_COLUMNS[idx].width - 10,
              9,
            ),
          );
          const rowLines = Math.max(1, ...cellLines.map((l) => l.length));
          checkPageBreak(rowLines * 10 + 10);

          colX = 55;
          cellLines.forEach((lines, idx) => {
            let valueY = yPosition;
            for (const line of lines) {
              page.drawText(sanitizeText(line), {
                x: colX + 5,
                y: valueY,
                size: 9,
                font: font,
                color: darkColor,
              });
              valueY -= 10;
            }
            colX += DETAILED_MOISTURE_COLUMNS[idx].width;
          });

          yPosition -= 8 + rowLines * 10;
        }
      }

      for (const note of moistureTable.notes) {
        for (const line of wrapText(sanitizeText(note), width - 110, 9)) {
          checkPageBreak(20);
          page.drawText(sanitizeText(line), {
            x: 55,
            y: yPosition,
            size: 9,
            font: font,
            color: darkColor,
          });
          yPosition -= 12;
        }
      }

      yPosition -= 20;

      // Other Comments Section
      checkPageBreak(80);
      page.drawText("Other Comments:", {
        x: 50,
        y: yPosition,
        size: 12,
        font: boldFont,
        color: darkColor,
      });
      yPosition -= 20;

      // Draw text area box
      const commentsBoxHeight = 60;
      page.drawRectangle({
        x: 50,
        y: yPosition - commentsBoxHeight,
        width: width - 100,
        height: commentsBoxHeight,
        borderColor: lightGray,
        borderWidth: 1,
      });

      // Add comments if available
      const comments =
        scope?.timeCalculations?.notes ||
        scope?.assumptions ||
        report.safetyHazards ||
        "";
      if (comments) {
        const sanitizedComments = sanitizeText(comments);
        const commentLines = wrapText(sanitizedComments, width - 120, 10);
        let commentY = yPosition - 15;
        commentLines.slice(0, 3).forEach((line) => {
          page.drawText(sanitizeText(line), {
            x: 55,
            y: commentY,
            size: 10,
            font: font,
            color: darkColor,
          });
          commentY -= 12;
        });
      }

      yPosition -= commentsBoxHeight + 20;

      // ASSESSMENT REPORT Section
      checkPageBreak(100);
      page.drawText("ASSESSMENT REPORT:", {
        x: 50,
        y: yPosition,
        size: 12,
        font: boldFont,
        color: darkColor,
      });
      yPosition -= 25;

      const assessmentFields = [
        {
          label: "Main Roof Damaged:",
          value: report.structuralDamage ? "Yes" : "No",
        },
        { label: "Asbestos On Site:", value: "No" },
        {
          label: "Other Hazards:",
          value:
            report.safetyHazards ||
            report.electricalHazards ||
            report.microbialGrowth ||
            "N/A",
        },
      ];

      assessmentFields.forEach((field) => {
        checkPageBreak(25);

        page.drawText(sanitizeText(`${field.label}`), {
          x: 50,
          y: yPosition,
          size: 10,
          font: font,
          color: darkColor,
        });

        if (
          field.label.includes("Main Roof") ||
          field.label.includes("Asbestos")
        ) {
          const checkboxX = 180;
          drawCheckbox(checkboxX, yPosition, field.value === "Yes");
          page.drawText("Yes", {
            x: checkboxX + 15,
            y: yPosition,
            size: 10,
            font: font,
            color: darkColor,
          });
          drawCheckbox(checkboxX + 40, yPosition, field.value === "No");
          page.drawText("No", {
            x: checkboxX + 55,
            y: yPosition,
            size: 10,
            font: font,
            color: darkColor,
          });
        } else {
          const valueX = 180;
          const valueWidth = width - valueX - 50;
          const sanitizedValue = sanitizeText(field.value);
          const valueLines = wrapText(sanitizedValue, valueWidth, 10);
          let valueY = yPosition;
          valueLines.forEach((line) => {
            page.drawText(sanitizeText(line), {
              x: valueX,
              y: valueY,
              size: 10,
              font: font,
              color: darkColor,
            });
            valueY -= 12;
          });
          yPosition = valueY - 5;
        }

        yPosition -= 20;
      });

      yPosition -= 20;

      // RESULTANT DAMAGE Section
      checkPageBreak(150);
      page.drawText("RESULTANT DAMAGE:", {
        x: 50,
        y: yPosition,
        size: 12,
        font: boldFont,
        color: darkColor,
      });
      yPosition -= 25;

      const damageQuestions = [
        report.contentsDamage
          ? `Has there been any content damaged? If so what? ${report.contentsDamage}`
          : "Has there been any content damaged? If so what? Make sure to take photos and provide detailed list including make,model and serial number where possible",
        report.structuralDamage
          ? `Is there structural damage to premises? If so, what? ${report.structuralDamage}`
          : "Is there structural damage to premises? If so, what? Take photos",
        `Where has the water travelled? ${scope?.siteVariables?.floors || report.affectedArea ? `${report.affectedArea} sqm affected` : ""}`,
        report.microbialGrowth
          ? `Has water wicked up walls etc? ${report.microbialGrowth}`
          : "Has water wicked up walls etc?",
        "Photos of any visible damage to flooring taken?",
      ];

      damageQuestions.forEach((question) => {
        checkPageBreak(40);
        const sanitizedQuestion = sanitizeText(question);
        const lines = wrapText(sanitizedQuestion, width - 100, 10);
        lines.forEach((line) => {
          page.drawText(sanitizeText(line), {
            x: 50,
            y: yPosition,
            size: 10,
            font: font,
            color: darkColor,
          });
          yPosition -= 12;
        });
        yPosition -= 5;
      });

      yPosition -= 20;

      // AREAS AFFECTED Table (if scope data exists)
      if (scope?.siteVariables) {
        checkPageBreak(200);
        page.drawText("AREAS AFFECTED:", {
          x: 50,
          y: yPosition,
          size: 12,
          font: boldFont,
          color: darkColor,
        });
        yPosition -= 25;

        // Table header
        const areaHeaderY = yPosition;
        page.drawRectangle({
          x: 50,
          y: areaHeaderY - 15,
          width: width - 100,
          height: 20,
          color: headerBlue,
        });

        const areaCols = [
          { label: "ROOMS", width: 100 },
          { label: "SIZE", width: 100 },
          { label: "FLOORING TYPE", width: 100 },
          { label: "SUB FLOOR", width: 80 },
          { label: "AGE", width: 60 },
          { label: "INSULATION", width: 80 },
          { label: "UNDERLAY", width: 70 },
          { label: "RES/NR", width: 60 },
        ];

        colX = 55;
        areaCols.forEach((col) => {
          page.drawText(col.label, {
            x: colX,
            y: areaHeaderY - 5,
            size: 8,
            font: boldFont,
            color: white,
          });
          colX += col.width;
        });

        yPosition -= 35;

        // Extract areas from scope data - use actual data when available
        const areas = [
          {
            room:
              scope.siteVariables?.structure ||
              report.propertyAddress ||
              "Residential Property",
            size:
              scope.siteVariables?.floors ||
              (report.affectedArea ? `${report.affectedArea} sqm` : "N/A"),
            flooringType:
              scope.siteVariables?.materials ||
              report.structuralDamage ||
              "N/A",
            subFloor:
              scope.siteVariables?.subFloor || report.structuralDamage || "N/A",
            // The report's completion date says nothing of the building's age.
            age: scope.siteVariables?.age || "N/A",
            insulation:
              scope.siteVariables?.insulation ||
              report.structuralDamage ||
              "N/A",
            underlay: scope.siteVariables?.underlay || "N/A",
            resNr:
              scope.siteVariables?.resNr ||
              (report.hazardType === "Water" ? "Res" : "NR"),
          },
        ];

        areas.forEach((area) => {
          checkPageBreak(20);
          colX = 55;
          const values = [
            area.room,
            area.size,
            area.flooringType,
            area.subFloor,
            area.age,
            area.insulation,
            area.underlay,
            area.resNr,
          ];

          values.forEach((value, idx) => {
            const valueText = String(value || "");
            const sanitizedValue = sanitizeText(valueText);
            const maxWidth = areaCols[idx].width - 8; // Padding to prevent overlap
            const lines = wrapText(sanitizedValue, maxWidth, 8);
            let valueY = yPosition;
            for (let i = 0; i < lines.length; i++) {
              if (i > 0) valueY -= 9; // Prevent overlap
              page.drawText(sanitizeText(lines[i]), {
                x: colX + 3, // Padding from left
                y: valueY,
                size: 8,
                font: font,
                color: darkColor,
              });
            }
            colX += areaCols[idx].width;
          });

          yPosition -= 18;
        });

        // Add empty rows to fill table
        for (let i = areas.length; i < 5; i++) {
          checkPageBreak(20);
          colX = 55;
          areaCols.forEach(() => {
            colX += 100; // Approximate width
          });
          yPosition -= 18;
        }
      }

      // RECOMMENDATIONS Section - clean and professional
      checkPageBreak(100);
      yPosition -= 20;

      page.drawText("RECOMMENDATIONS", {
        x: 50,
        y: yPosition,
        size: 14,
        font: boldFont,
        color: darkColor,
      });
      yPosition -= 25;

      // Generate recommendations based on data
      const recommendations: string[] = [];

      if (report.affectedArea && report.affectedArea > 50) {
        recommendations.push(
          "Implement comprehensive drying strategy with multiple dehumidifiers and air movers to address the extensive affected area.",
        );
      }

      if (report.microbialGrowth) {
        recommendations.push(
          "Immediate microbial remediation required to prevent further contamination and ensure occupant safety.",
        );
      }

      if (report.hvacAffected) {
        recommendations.push(
          "HVAC system requires inspection and cleaning to prevent cross-contamination.",
        );
      }

      if (estimate && estimate.totalIncGST) {
        recommendations.push(
          `Estimated remediation cost: $${estimate.totalIncGST.toFixed(2)} including GST. This estimate is based on current market rates.`,
        );
      }

      recommendations.push(
        "Continue monitoring until dry standards per IICRC S500 guidelines are met.",
      );

      if (scope?.complianceNotes) {
        recommendations.push(`Compliance: ${scope.complianceNotes}`);
      }

      // Draw recommendations with proper spacing
      recommendations.forEach((rec, index) => {
        checkPageBreak(20);
        const recText = `${index + 1}. ${rec}`;
        const recLines = wrapText(recText, width - 100, 10);
        recLines.forEach((line) => {
          page.drawText(sanitizeText(line), {
            x: 50,
            y: yPosition,
            size: 10,
            font: font,
            color: darkColor,
          });
          yPosition -= 14;
        });
        yPosition -= 5; // Extra spacing between recommendations
      });

      yPosition -= 30;

      // SIGNATURE SECTION - professional layout
      checkPageBreak(80);
      page.drawLine({
        start: { x: 50, y: yPosition },
        end: { x: width - 50, y: yPosition },
        thickness: 0.5,
        color: lightGray,
      });
      yPosition -= 25;

      // Signature line
      page.drawText("Prepared by:", {
        x: 50,
        y: yPosition,
        size: 10,
        font: font,
        color: darkColor,
      });

      // Signature line (underline for signature)
      const signatureY = yPosition - 25;
      page.drawLine({
        start: { x: 50, y: signatureY },
        end: { x: 250, y: signatureY },
        thickness: 1,
        color: darkColor,
      });

      page.drawText(report.user?.name || "RestoreAssist", {
        x: 50,
        y: signatureY - 15,
        size: 11,
        font: boldFont,
        color: darkColor,
      });

      // Date
      const dateText = report.inspectionDate
        ? formatDate(report.inspectionDate)
        : formatDate(new Date());
      page.drawText(dateText, {
        x: 50,
        y: signatureY - 30,
        size: 10,
        font: font,
        color: darkColor,
      });

      // Footer - Professional Blue bar (thicker for better visibility)
      checkPageBreak(35);
      page.drawRectangle({
        x: 0,
        y: 0,
        width: width,
        height: 35,
        color: headerBlue,
      });

      // Optional: Add page number or footer text
      const pageNumber = pdfDoc.getPageCount();
      page.drawText(`Page ${pageNumber}`, {
        x: width - 80,
        y: 12,
        size: 9,
        font: font,
        color: white,
      });

      // Generate PDF bytes
      const pdfBytes = await pdfDoc.save();

      // Return PDF as response (pdfBytes is Uint8Array which NextResponse accepts)
      return new NextResponse(Buffer.from(pdfBytes), {
        headers: {
          "Content-Type": "application/pdf",
          "Content-Disposition": `attachment; filename="initial-assessment-report-${report.reportNumber || report.id}.pdf"`,
          "Content-Length": pdfBytes.length.toString(),
        },
      });
    } catch (error) {
      return fromException(request, error, { stage: "generate-detailed" });
    }
  });
}
