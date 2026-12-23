"use client";

import { useState } from "react";
import type { ComponentProps } from "react";

import { TextField } from "@/components/ui/field.tsx";

type SavedTextFieldProps = Omit<ComponentProps<typeof TextField>, "defaultValue" | "value"> & {
  readonly savedValue: string;
};

/** An uncontrolled field must keep its first default, but saving the form replaces the record it came from. */
export function SavedTextField({ savedValue, ...props }: SavedTextFieldProps) {
  const [defaultValue] = useState(savedValue);
  return <TextField defaultValue={defaultValue} {...props} />;
}
