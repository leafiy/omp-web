// Shared by the pre-paint layout script and the interactive theme picker.
export const THEME_CLASSES = {
  light: [],
  dark: ["dark"],
  starfield: ["starfield"],
  "catppuccin-latte": ["catppuccin-latte"],
  dracula: ["dark", "dracula"],
  everforest: ["dark", "everforest"],
} as const;

export type Theme = keyof typeof THEME_CLASSES;
export const THEME_ORDER = Object.keys(THEME_CLASSES) as Theme[];
export const THEME_STORAGE_KEY = "omp-theme";
