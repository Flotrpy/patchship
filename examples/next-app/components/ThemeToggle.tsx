"use client";

import { useTheme } from "./theme";

export function ThemeToggle() {
  const theme = useTheme();
  return (
    <button type="button" data-testid="theme" onClick={theme.toggle}>
      Theme: {theme.name}
    </button>
  );
}
