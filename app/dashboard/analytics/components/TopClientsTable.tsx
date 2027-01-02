"use client";

import { useState } from "react";
import { ChevronUp, ChevronDown, Loader2 } from "lucide-react";
import { cn } from "@/lib/utils";

interface ClientData {
  name: string;
  reports: number;
  /** In dollars, to the cent. Null for a reader who may not see prices. */
  revenue: number | null;
}

const money = (amount: number | null) =>
  amount === null
    ? "-"
    : amount.toLocaleString("en-AU", { style: "currency", currency: "AUD" });

interface TopClientsTableProps {
  data: ClientData[];
  loading?: boolean;
}

type SortField = "name" | "reports" | "revenue";
type SortDirection = "asc" | "desc";

export default function TopClientsTable({
  data,
  loading = false,
}: TopClientsTableProps) {
  // A reader who may not see prices gets the clients with the most reports.
  const pricesHidden = (data ?? []).length > 0 && data.every((client) => client.revenue === null);
  const [chosenSort, setSortField] = useState<SortField>("revenue");
  const sortField = pricesHidden && chosenSort === "revenue" ? "reports" : chosenSort;
  const [sortDirection, setSortDirection] = useState<SortDirection>("desc");

  if (loading) {
    return (
      <div
        className={cn(
          "p-6 rounded-lg border",
          "border-neutral-200 dark:border-slate-700/60",
          "bg-white dark:bg-slate-900/50",
        )}
      >
        <div className="h-[400px] flex items-center justify-center">
          <div className="text-center space-y-4">
            <Loader2 className="w-8 h-8 text-brand-harbour-500 animate-spin mx-auto" />
            <p
              className={cn("text-sm", "text-muted-foreground")}
            >
              Loading data...
            </p>
          </div>
        </div>
      </div>
    );
  }

  if (!data || data.length === 0) {
    return (
      <div
        className={cn(
          "p-6 rounded-lg border",
          "border-neutral-200 dark:border-slate-700/60",
          "bg-white dark:bg-slate-900/50",
        )}
      >
        <h3
          className={cn(
            "font-semibold mb-4",
            "text-foreground",
          )}
        >
          Top Clients
        </h3>
        <div
          className={cn(
            "flex items-center justify-center h-[300px]",
            "text-muted-foreground",
          )}
        >
          No client data available
        </div>
      </div>
    );
  }

  const handleSort = (field: SortField) => {
    if (sortField === field) {
      setSortDirection(sortDirection === "asc" ? "desc" : "asc");
    } else {
      setSortField(field);
      setSortDirection("desc");
    }
  };

  const sortedData = [...data].sort((a, b) => {
    let aVal: number | string;
    let bVal: number | string;

    switch (sortField) {
      case "name":
        aVal = a.name;
        bVal = b.name;
        break;
      case "reports":
        aVal = a.reports;
        bVal = b.reports;
        break;
      case "revenue":
        aVal = a.revenue ?? 0;
        bVal = b.revenue ?? 0;
        break;
    }

    if (typeof aVal === "string" && typeof bVal === "string") {
      return sortDirection === "asc"
        ? aVal.localeCompare(bVal)
        : bVal.localeCompare(aVal);
    }

    const aNum = typeof aVal === "number" ? aVal : 0;
    const bNum = typeof bVal === "number" ? bVal : 0;

    return sortDirection === "asc" ? aNum - bNum : bNum - aNum;
  });

  const SortIcon = ({ field }: { field: SortField }) => {
    if (sortField !== field) return <div className="w-4 h-4" />;
    return sortDirection === "asc" ? (
      <ChevronUp size={16} />
    ) : (
      <ChevronDown size={16} />
    );
  };

  return (
    <div
      className={cn(
        "p-6 rounded-lg border",
        "border-neutral-200 dark:border-slate-700/60",
        "bg-white dark:bg-slate-900/50",
      )}
    >
      <div className="flex items-center justify-between mb-4">
        <h3
          className={cn(
            "font-semibold text-lg",
            "text-foreground",
          )}
        >
          {pricesHidden ? "Top Clients by Reports" : "Top Clients by Revenue"}
        </h3>
        <span className={cn("text-xs", "text-muted-foreground")}>
          {data.length} clients
        </span>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr
              className={cn(
                "border-b",
                "border-neutral-200 dark:border-slate-700/60",
              )}
            >
              <th
                className={cn(
                  "px-4 py-3 text-left text-xs font-semibold cursor-pointer",
                  "text-foreground/90",
                  "hover:text-neutral-900 dark:hover:text-slate-200",
                )}
                onClick={() => handleSort("name")}
              >
                <div className="flex items-center gap-2">
                  Client Name
                  <SortIcon field="name" />
                </div>
              </th>
              <th
                className={cn(
                  "px-4 py-3 text-right text-xs font-semibold cursor-pointer",
                  "text-foreground/90",
                  "hover:text-neutral-900 dark:hover:text-slate-200",
                )}
                onClick={() => handleSort("reports")}
              >
                <div className="flex items-center justify-end gap-2">
                  Reports
                  <SortIcon field="reports" />
                </div>
              </th>
              {!pricesHidden && (
              <>
              <th
                className={cn(
                  "px-4 py-3 text-right text-xs font-semibold cursor-pointer",
                  "text-foreground/90",
                  "hover:text-neutral-900 dark:hover:text-slate-200",
                )}
                onClick={() => handleSort("revenue")}
              >
                <div className="flex items-center justify-end gap-2">
                  Revenue
                  <SortIcon field="revenue" />
                </div>
              </th>
              <th
                className={cn(
                  "px-4 py-3 text-right text-xs font-semibold",
                  "text-foreground/90",
                )}
              >
                Avg Value
              </th>
              </>
              )}
            </tr>
          </thead>
          <tbody>
            {sortedData.map((client, index) => (
              <tr
                key={index}
                className={cn(
                  "border-b transition-colors",
                  "border-neutral-200 dark:border-slate-700/60/30",
                  "hover:bg-muted/50",
                )}
              >
                <td className="px-4 py-3">
                  <div>
                    <p
                      className={cn(
                        "font-medium",
                        "text-foreground",
                      )}
                    >
                      {client.name}
                    </p>
                    <p
                      className={cn(
                        "text-xs",
                        "text-muted-foreground",
                      )}
                    >
                      #{index + 1} Client
                    </p>
                  </div>
                </td>
                <td className="px-4 py-3 text-right">
                  <span className="px-2 py-1 rounded-full bg-blue-500/10 text-blue-600 dark:text-blue-300 text-xs font-medium">
                    {client.reports}
                  </span>
                </td>
                {!pricesHidden && (
                <>
                <td className="px-4 py-3 text-right">
                  <p className="font-semibold text-success">
                    {money(client.revenue)}
                  </p>
                </td>
                <td
                  className={cn(
                    "px-4 py-3 text-right",
                    "text-foreground/90",
                  )}
                >
                  {money(client.revenue === null ? null : client.revenue / client.reports)}
                </td>
                </>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* Summary footer */}
      {!pricesHidden && (
        <div
          className={cn(
            "mt-4 pt-4 border-t flex justify-between text-sm",
            "border-neutral-200 dark:border-slate-700/60",
          )}
        >
          <span className={cn("text-muted-foreground")}>
            Total for top clients
          </span>
          <span className="font-semibold text-success">
            {money(sortedData.reduce((sum, client) => sum + (client.revenue ?? 0), 0))}
          </span>
        </div>
      )}
    </div>
  );
}
