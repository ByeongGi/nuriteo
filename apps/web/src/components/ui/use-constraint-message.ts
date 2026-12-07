"use client";

import { useEffect, useState } from "react";
import type { FormEvent } from "react";

type FormControl = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;

/**
 * Shows a failed native constraint as a message in the field instead of the browser's own bubble,
 * which follows the browser language and disappears after a few seconds.
 */
function useConstraintMessage(value: unknown, missingMessage = "이 항목을 입력하세요.") {
  const [message, setMessage] = useState<string>();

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
        setMessage(constraintMessage(control, missingMessage));
        if (firstInvalidControl(control.form) === control) control.focus();
      }
    }
  };
}

function isFormControl(target: EventTarget): target is FormControl {
  return target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement;
}

function firstInvalidControl(form: HTMLFormElement | null): Element | undefined {
  return Array.from(form?.elements ?? []).find((element) => isFormControl(element) && element.willValidate && !element.validity.valid);
}

function constraintMessage(control: FormControl, missingMessage: string): string {
  const { validity } = control;
  if (validity.valueMissing) return missingMessage;
  if (validity.typeMismatch) return control.type === "email" ? "name@example.com 형식의 이메일 주소를 입력하세요." : "https://로 시작하는 전체 주소를 입력하세요.";
  if (validity.patternMismatch) return control.title || "안내한 형식에 맞게 입력하세요.";
  if (validity.badInput) return "올바른 값을 입력하세요.";
  if (control instanceof HTMLSelectElement) return control.validationMessage;
  if (validity.tooShort) return `${control.minLength}자 이상 입력하세요.`;
  if (validity.tooLong) return `${control.maxLength}자 이하로 입력하세요.`;
  if (control instanceof HTMLTextAreaElement) return control.validationMessage;
  if (validity.rangeUnderflow) return `${control.min} 이상으로 입력하세요.`;
  if (validity.rangeOverflow) return `${control.max} 이하로 입력하세요.`;
  return control.validationMessage;
}

export { useConstraintMessage };
