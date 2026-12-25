import type { MouseEvent, ReactNode } from "react";
import { cn } from "@/lib/utils";

/** RA-7968 - shown on a draft that belongs to the account signed in before. */
export function DraftAuthorNotice() {
  return (
    <p
      role="status"
      data-testid="draft-author-notice"
      className="rounded-lg bg-warning-subtle p-3 text-sm text-warning-subtle-foreground"
    >
      This entry was started by the account signed in before, so it cannot be
      changed now. Sign back in to that account to change it. To start your own,
      reload this screen. Reloading clears anything here that is not saved.
    </p>
  );
}

/**
 * RA-7968 - one unsent draft holds one person's work. Wrap the fields, not the
 * Save button: the draft may still be kept for the person who made it.
 */
export function DraftAuthorLock({
  locked,
  onEdit,
  className,
  children,
}: {
  locked: boolean;
  /** Called for any edit made inside; the capture hook supplies it. */
  onEdit?: () => void;
  className?: string;
  children: ReactNode;
}) {
  // Fields report a change. Chips, toggles and key pads are only ever pressed.
  const onPress = (event: MouseEvent<HTMLFieldSetElement>) => {
    if ((event.target as Element).closest('button, [role="option"], [role="menuitem"]')) onEdit?.();
  };
  return (
    <fieldset
      disabled={locked}
      onChangeCapture={onEdit}
      onClickCapture={onPress}
      className={cn("min-w-0", className)}
    >
      {locked && <DraftAuthorNotice />}
      {children}
    </fieldset>
  );
}
