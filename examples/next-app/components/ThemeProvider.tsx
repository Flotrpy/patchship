"use client";

import { type ReactNode, useMemo, useState } from "react";
import { type Theme, ThemeContext } from "./theme";

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [name, setName] = useState<Theme["name"]>("light");
  const theme = useMemo(
    () => ({ name, toggle: () => setName(name === "light" ? "dark" : "light") }),
    [name],
  );
  return <ThemeContext.Provider value={theme}>{children}</ThemeContext.Provider>;
}
