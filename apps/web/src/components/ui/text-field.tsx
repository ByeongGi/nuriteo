"use client";

import { Field } from "@base-ui/react/field";
import { useState } from "react";
import type { ReactNode } from "react";
import { tv } from "tailwind-variants";
import type { VariantProps } from "tailwind-variants";

import { useConstraintMessage } from "#src/components/ui/use-constraint-message.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";

const fieldVariants = tv({
  slots: {
    root: "grid min-w-0 gap-1",
    label: "text-sm font-medium text-foreground",
    control:
      "w-full min-w-0 min-h-10 rounded-md border border-strong-border bg-surface px-3 font-[inherit] text-foreground outline-none transition-[border-color,box-shadow,background-color] duration-fast enabled:hover:border-focus focus-visible:border-focus focus-visible:shadow-[0_0_0_3px_color-mix(in_srgb,var(--n-color-border-focus)_18%,transparent)] aria-invalid:border-danger disabled:cursor-not-allowed disabled:opacity-65",
    secret: "relative grid min-w-0",
    reveal:
      "absolute inset-y-0 right-0 grid w-11 place-items-center rounded-md text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus disabled:cursor-not-allowed disabled:opacity-50",
    description: "m-0 text-xs font-normal leading-relaxed text-subtle-foreground",
    error: "m-0 text-xs font-medium leading-relaxed text-danger"
  },
  variants: {
    density: {
      compact: { control: "min-h-9" },
      default: {}
    },
    layout: {
      inline: {
        root: "grid-cols-[minmax(8rem,0.32fr)_minmax(0,1fr)] items-center gap-x-4 max-[36rem]:grid-cols-1",
        description: "col-start-2 max-[36rem]:col-start-auto",
        error: "col-start-2 max-[36rem]:col-start-auto"
      },
      stacked: {}
    }
  },
  defaultVariants: {
    density: "default",
    layout: "stacked"
  }
});

type SharedFieldProps = VariantProps<typeof fieldVariants> & {
  readonly className?: string;
  readonly description?: ReactNode;
  readonly error?: ReactNode;
  readonly label: ReactNode;
  readonly labelHidden?: boolean;
};

type TextFieldProps = Omit<Field.Control.Props, "className"> &
  SharedFieldProps & {
    readonly controlClassName?: string;
  };

function FieldMessages({
  description,
  descriptionClassName,
  error,
  errorClassName
}: Pick<SharedFieldProps, "description" | "error"> & {
  readonly descriptionClassName: string;
  readonly errorClassName: string;
}) {
  return (
    <>
      {description ? <Field.Description className={descriptionClassName}>{description}</Field.Description> : null}
      {error ? (
        <Field.Error className={errorClassName} match>
          {error}
        </Field.Error>
      ) : null}
    </>
  );
}

function TextField({
  className,
  controlClassName,
  density,
  description,
  disabled,
  error,
  label,
  labelHidden = false,
  layout,
  name,
  type,
  ...controlProps
}: TextFieldProps) {
  const t = useMessages();
  const styles = fieldVariants({ density, layout });
  const constraint = useConstraintMessage(controlProps.value);
  const [isRevealed, setIsRevealed] = useState(false);
  const message = error || constraint.message;
  const isSecret = type === "password";
  const control = (
    <Field.Control
      className={styles.control({
        className: [isSecret ? "pr-11" : undefined, controlClassName].filter(Boolean).join(" ")
      })}
      disabled={disabled}
      type={isSecret && isRevealed ? "text" : type}
      {...controlProps}
    />
  );
  return (
    <Field.Root
      data-slot="field"
      className={styles.root({ className })}
      disabled={disabled}
      invalid={Boolean(message)}
      name={name}
      {...constraint.handlers}
    >
      <Field.Label className={styles.label({ className: labelHidden ? "sr-only" : undefined })}>{label}</Field.Label>
      {isSecret ? (
        <div className={styles.secret()}>
          {control}
          <button
            aria-label={t.forms.revealInput}
            aria-pressed={isRevealed}
            className={styles.reveal()}
            disabled={disabled}
            type="button"
            onClick={() => setIsRevealed((current) => !current)}
          >
            <EyeIcon crossed={isRevealed} />
          </button>
        </div>
      ) : (
        control
      )}
      <FieldMessages
        description={description}
        descriptionClassName={styles.description()}
        error={message}
        errorClassName={styles.error()}
      />
    </Field.Root>
  );
}

function EyeIcon({ crossed }: { readonly crossed: boolean }) {
  return (
    <svg
      aria-hidden="true"
      className="size-4"
      fill="none"
      focusable="false"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="1.4"
      viewBox="0 0 16 16"
    >
      <path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8Z" />
      <circle cx="8" cy="8" r="2" />
      {crossed ? <path d="m2.5 13.5 11-11" /> : null}
    </svg>
  );
}

export { FieldMessages, fieldVariants, TextField };
export type { SharedFieldProps, TextFieldProps };
