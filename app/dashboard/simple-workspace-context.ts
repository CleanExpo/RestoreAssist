"use client";

import { createContext } from "react";

/**
 * What the home page's "Simple workspace" panel needs from the shell, which
 * owns the Simple or Advanced setting. null when the panel does not apply:
 * Advanced, a technician, or the setting not read yet.
 */
export const SimpleWorkspaceContext = createContext<{
  switchToAdvanced: () => void;
  switching: boolean;
} | null>(null);
