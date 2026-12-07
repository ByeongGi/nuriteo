"use client";

import { useState } from "react";

import { SelectField } from "#src/components/ui/field.tsx";
import { MenuGroupLabel, MenuRadioGroup, MenuRadioItem, MenuRadioItemIndicator } from "#src/components/ui/menu.tsx";
import { parseThemeMode, THEME_COOKIE_NAME, THEME_MODES } from "#src/lib/theme.ts";
import type { ThemeMode } from "#src/lib/theme.ts";

const THEME_COOKIE_MAX_AGE_SECONDS = 31_536_000;

interface ThemeSelectorProps {
  className?: string;
  initialMode: ThemeMode;
  triggerClassName?: string;
}

function useThemeMode(initialMode: ThemeMode) {
  const [mode, setMode] = useState(initialMode);

  function updateTheme(value: string) {
    const nextMode = parseThemeMode(value);
    document.documentElement.dataset.themeMode = nextMode;
    document.cookie = `${THEME_COOKIE_NAME}=${nextMode}; Path=/; Max-Age=${THEME_COOKIE_MAX_AGE_SECONDS}; SameSite=Lax`;
    setMode(nextMode);
  }

  return { mode, updateTheme };
}

export function ThemeMenuGroup({ initialMode }: Readonly<{ initialMode: ThemeMode }>) {
  const { mode, updateTheme } = useThemeMode(initialMode);
  return (
    <MenuRadioGroup value={mode} onValueChange={updateTheme}>
      <MenuGroupLabel>화면 테마</MenuGroupLabel>
      {THEME_MODES.map((themeMode) => (
        <MenuRadioItem key={themeMode} value={themeMode}>
          <span className="grid size-4 place-items-center"><MenuRadioItemIndicator>✓</MenuRadioItemIndicator></span>
          <span>{themeLabel(themeMode)}</span>
        </MenuRadioItem>
      ))}
    </MenuRadioGroup>
  );
}

export function ThemeSelector({ className, initialMode, triggerClassName }: ThemeSelectorProps) {
  const { mode, updateTheme } = useThemeMode(initialMode);
  return (
    <SelectField
      {...(className === undefined ? {} : { className })}
      density="compact"
      label="화면 테마"
      labelHidden
      options={THEME_MODES.map((themeMode) => ({ value: themeMode, label: themeLabel(themeMode) }))}
      {...(triggerClassName === undefined ? {} : { triggerClassName })}
      value={mode}
      onValueChange={updateTheme}
    />
  );
}

function themeLabel(mode: ThemeMode): string {
  if (mode === "light") return "밝은 테마";
  if (mode === "dark") return "어두운 테마";
  return "시스템 테마";
}
