import { createContext, useContext } from "react";

export interface Theme {
  name: "light" | "dark";
  toggle: () => void;
}

export const ThemeContext = createContext<Theme>({ name: "light", toggle: () => {} });

export const useTheme = () => useContext(ThemeContext);
