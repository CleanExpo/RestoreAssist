"use client";

/**
 * RestoreAssist staff verdict for client pages. The dashboard server layout
 * decides it (the allow-list stays on the server); a page reads it so it does
 * not ask for something only staff may read. Display only: every staff route
 * checks for itself. No provider means not staff.
 */

import { createContext, useContext } from "react";

const PlatformOperatorContext = createContext(false);

export function PlatformOperatorProvider({
  value,
  children,
}: {
  value: boolean;
  children: React.ReactNode;
}) {
  return (
    <PlatformOperatorContext.Provider value={value}>
      {children}
    </PlatformOperatorContext.Provider>
  );
}

export function useIsPlatformOperator(): boolean {
  return useContext(PlatformOperatorContext);
}
