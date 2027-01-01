"use client";

/**
 * Whether this is a client company's own copy (SELF_HOSTED=true), for client
 * pages. The dashboard server layout decides it. Display only: the pages and
 * routes behind each link check for themselves. No provider means not.
 */

import { createContext, useContext } from "react";

const SelfHostedContext = createContext(false);

export function SelfHostedProvider({
  value,
  children,
}: {
  value: boolean;
  children: React.ReactNode;
}) {
  return (
    <SelfHostedContext.Provider value={value}>
      {children}
    </SelfHostedContext.Provider>
  );
}

export function useIsSelfHosted(): boolean {
  return useContext(SelfHostedContext);
}
