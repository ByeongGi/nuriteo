"use client";

import type { ComponentProps } from "react";

import { Button } from "#src/components/ui/button.tsx";
import { StudioIcon, type StudioIconName } from "@/projects/studio/_components/studio-icon.tsx";
import { studioIconButtonStyles } from "@/projects/studio/_components/studio-ide-styles.ts";

const defaultClass = studioIconButtonStyles();

interface Props extends Omit<
  ComponentProps<typeof Button>,
  "aria-label" | "children" | "className" | "size" | "title" | "variant"
> {
  readonly className?: string;
  readonly icon: StudioIconName;
  readonly label: string;
  readonly shortcut?: string;
}

export function StudioIconButton({ className, icon, label, shortcut, ...props }: Props) {
  return (
    <Button
      type="button"
      size="icon"
      variant="ghost"
      {...props}
      aria-label={label}
      className={className === undefined ? defaultClass : studioIconButtonStyles({ className })}
      title={shortcut ? `${label} (${shortcut})` : label}
    >
      <StudioIcon name={icon} />
    </Button>
  );
}
