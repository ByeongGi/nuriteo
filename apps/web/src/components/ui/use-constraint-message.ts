"use client";

import { useEffect, useState } from "react";
import type { FormEvent } from "react";

import { formatMessage } from "#src/i18n/format.ts";
import { useMessages } from "#src/i18n/i18n-provider.tsx";
import type { Messages } from "#src/i18n/messages/index.ts";

type FormControl = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;

/**
 * Shows a failed native constraint as a message in the field instead of the browser's own bubble,
 * which follows the browser language and disappears after a few seconds.
 */
function useConstraintMessage(value: unknown, missingMessage?: string) {
  const [message, setMessage] = useState<string>();
  const t = useMessages();

  useEffect(() => setMessage(undefined), [value]);

  return {
    clear: () => setMessage(undefined),
    message,
    handlers: {
      onInputCapture: () => setMessage(undefined),
      onInvalidCapture: (event: FormEvent<HTMLElement>) => {
        const control = event.target;
        if (!isFormControl(control)) return;
        event.preventDefault();
        setMessage(constraintMessage(control, missingMessage ?? t.forms.required, t.forms));
        if (firstInvalidControl(control.form) === control) control.focus();
      }
    }
  };
}

function isFormControl(target: EventTarget): target is FormControl {
  return (
    target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement
  );
}

function firstInvalidControl(form: HTMLFormElement | null): Element | undefined {
  return Array.from(form?.elements ?? []).find(
    (element) => isFormControl(element) && element.willValidate && !element.validity.valid
  );
}

function constraintMessage(control: FormControl, missingMessage: string, t: Messages["forms"]): string {
  const { validity } = control;
  if (validity.valueMissing) return missingMessage;
  if (validity.typeMismatch) return control.type === "email" ? t.emailMismatch : t.urlMismatch;
  if (validity.patternMismatch) return control.title || t.patternMismatch;
  if (validity.badInput) return t.badInput;
  if (control instanceof HTMLSelectElement) return control.validationMessage;
  if (validity.tooShort) return formatMessage(t.tooShort, { count: control.minLength });
  if (validity.tooLong) return formatMessage(t.tooLong, { count: control.maxLength });
  if (control instanceof HTMLTextAreaElement) return control.validationMessage;
  if (validity.rangeUnderflow) return formatMessage(t.rangeUnderflow, { value: control.min });
  if (validity.rangeOverflow) return formatMessage(t.rangeOverflow, { value: control.max });
  return control.validationMessage;
}

export { useConstraintMessage };
