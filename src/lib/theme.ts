export const THEMES = [
  {
    id: "meadow",
    name: "水彩绿野",
    description: "暖白稿纸与浅绿晨光",
    preview: "linear-gradient(145deg, #dbece3 0%, #edf2d8 48%, #aacbb2 100%)",
  },
  {
    id: "night",
    name: "深夜书房",
    description: "石墨稿纸与暗蓝夜色",
    preview: "linear-gradient(140deg, #202b3b 0%, #171f2c 51%, #111927 100%)",
  },
  {
    id: "ink",
    name: "水墨山水",
    description: "楷书标题与青灰淡墨",
    preview: "linear-gradient(156deg, #ebe9df 0%, #cedbd6 55%, #98aba8 100%)",
  },
  {
    id: "space",
    name: "星海深空",
    description: "淡紫星光与深空磨砂",
    preview: "linear-gradient(155deg, #1a203a 0%, #302c51 50%, #171d38 100%)",
  },
  {
    id: "seasalt",
    name: "海盐晨光",
    description: "海水青与清晨薄雾",
    preview: "linear-gradient(150deg, #ecf5f4 0%, #d2eded 48%, #93c4ca 100%)",
  },
] as const;

export type ThemeId = (typeof THEMES)[number]["id"];
export const DEFAULT_THEME: ThemeId = "meadow";
export const THEME_STORAGE_KEY = "qingye-theme";

export function isThemeId(value: unknown): value is ThemeId {
  return THEMES.some(({ id }) => id === value);
}

export function readThemePreference(): ThemeId {
  if (typeof window === "undefined") return DEFAULT_THEME;
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    return isThemeId(saved) ? saved : DEFAULT_THEME;
  } catch {
    return DEFAULT_THEME;
  }
}

export function saveThemePreference(theme: ThemeId): boolean {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    return true;
  } catch {
    return false;
  }
}
