"use client";

// Adapted from the Unite-Group MotionSection at 6d119c31f914.
// Begin visible so the comparison remains readable without JavaScript.
import { motion, useReducedMotion } from "motion/react";
import type { ReactNode } from "react";

export function MotionSection({ children, label, className }: {
  children: ReactNode;
  label: string;
  className: string;
}) {
  const reduce = useReducedMotion();
  const canObserve = typeof IntersectionObserver !== "undefined";
  return (
    <motion.section
      data-pv-motion
      aria-labelledby={label}
      className={className}
      initial={false}
      whileInView={reduce || !canObserve ? undefined : { opacity: [0.96, 1], y: [6, 0] }}
      transition={{ duration: 0.36, ease: [0.16, 1, 0.3, 1] }}
      viewport={{ once: true }}
    >
      {children}
    </motion.section>
  );
}
