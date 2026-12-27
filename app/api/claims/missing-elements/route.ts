/**
 * API Route: Get Missing Elements Summary
 *
 * Aggregates missing elements across all analyses
 */

import { ownRecords } from "@/lib/auth/own-records";
import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { apiError, fromException } from "@/lib/api-errors";
import { moneySafe } from "@/lib/auth/redact-money";

const MAX_MISSING_ELEMENTS_SUMMARY_ROWS = 5000;

export async function GET(request: NextRequest) {
  try {
    const session = await getServerSession(authOptions);

    if (!session?.user || !session.user.id) {
      return apiError(request, {
        code: "UNAUTHORIZED",
        message: "Unauthorized",
        status: 401,
      });
    }

    const userId = session.user.id;
    const { searchParams } = new URL(request.url);
    const batchId = searchParams.get("batchId");

    const own = await ownRecords(userId);
    const where: any = {
      analysis: { batch: own },
    };

    if (batchId) {
      where.analysis = {
        batchId,
        batch: own,
      };
    }

    const totalMissingElements = await prisma.missingElement.count({ where });
    const billableTotals = await prisma.missingElement.aggregate({
      where: {
        ...where,
        isBillable: true,
      },
      _sum: {
        estimatedCost: true,
        estimatedHours: true,
      },
    });

    const missingElements = await prisma.missingElement.findMany({
      where,
      select: {
        analysisId: true,
        category: true,
        elementName: true,
        elementType: true,
        severity: true,
        isBillable: true,
        estimatedCost: true,
        estimatedHours: true,
        description: true,
        analysis: {
          select: {
            fileName: true,
            technicianName: true,
          },
        },
      },
      orderBy: [{ createdAt: "desc" }, { id: "asc" }],
      take: MAX_MISSING_ELEMENTS_SUMMARY_ROWS,
    });

    // Aggregate by category
    const byCategory = new Map<string, any>();
    const byElement = new Map<string, any>();
    // The same element can be billable on one job and not on another, so the
    // billable list is totalled from the billable rows alone.
    const byBillableElement = new Map<string, any>();
    const totalBillableValue = billableTotals._sum.estimatedCost ?? 0;
    const totalBillableHours = billableTotals._sum.estimatedHours ?? 0;

    const addElement = (
      totals: Map<string, any>,
      element: (typeof missingElements)[number],
    ) => {
      const elementKey = `${element.category}:${element.elementName}`;
      if (!totals.has(elementKey)) {
        totals.set(elementKey, {
          category: element.category,
          elementName: element.elementName,
          elementType: element.elementType,
          count: 0,
          severity: element.severity,
          isBillable: element.isBillable,
          totalEstimatedCost: 0,
          totalEstimatedHours: 0,
          occurrences: [],
        });
      }
      const elementData = totals.get(elementKey)!;
      elementData.count++;
      elementData.isBillable = elementData.isBillable || element.isBillable;
      elementData.totalEstimatedCost += element.estimatedCost || 0;
      elementData.totalEstimatedHours += element.estimatedHours || 0;
      elementData.occurrences.push({
        analysisId: element.analysisId,
        fileName: element.analysis.fileName,
        technicianName: element.analysis.technicianName,
        description: element.description,
        estimatedCost: element.estimatedCost,
        estimatedHours: element.estimatedHours,
      });
    };

    missingElements.forEach((element) => {
      // Aggregate by category
      const categoryKey = element.category;
      if (!byCategory.has(categoryKey)) {
        byCategory.set(categoryKey, {
          category: element.category,
          count: 0,
          critical: 0,
          high: 0,
          medium: 0,
          low: 0,
          billableCount: 0,
          totalBillableValue: 0,
          totalBillableHours: 0,
          elements: [],
        });
      }
      const categoryData = byCategory.get(categoryKey)!;
      categoryData.count++;
      categoryData[element.severity.toLowerCase()]++;
      if (element.isBillable) {
        categoryData.billableCount++;
        categoryData.totalBillableValue += element.estimatedCost || 0;
        categoryData.totalBillableHours += element.estimatedHours || 0;
      }

      // Aggregate by specific element
      addElement(byElement, element);
      if (element.isBillable) addElement(byBillableElement, element);
    });

    // Get top missing elements
    const topMissing = Array.from(byElement.values())
      .sort((a, b) => b.count - a.count)
      .slice(0, 20);

    // Get top billable missing items
    const topBillable = Array.from(byBillableElement.values())
      .sort((a, b) => (b.totalEstimatedCost || 0) - (a.totalEstimatedCost || 0))
      .slice(0, 20);

    return NextResponse.json(await moneySafe(session, {
      summary: {
        totalMissingElements,
        rowsReturned: missingElements.length,
        isTruncated:
          totalMissingElements > MAX_MISSING_ELEMENTS_SUMMARY_ROWS,
        rowLimit: MAX_MISSING_ELEMENTS_SUMMARY_ROWS,
        totalBillableValue,
        totalBillableHours,
        categoriesCount: byCategory.size,
        uniqueElementsCount: byElement.size,
      },
      byCategory: Array.from(byCategory.values()).sort(
        (a, b) => b.count - a.count,
      ),
      topMissing,
      topBillable,
    }));
  } catch (err) {
    return fromException(request, err, { stage: "fetch-missing-elements" });
  }
}
