import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (path: string): string =>
  readFileSync(new URL(path, import.meta.url), "utf8");

const TOKENS = read("./tokens.css");
const GLOBAL = read("./global.css");
const COMPONENTS = read("./components.css");
const INDEX_HTML = read("../../index.html");

const stripComments = (css: string): string =>
  css.replace(/\/\*[\s\S]*?\*\//gu, "");

interface CssRule {
  readonly selector: string;
  readonly body: string;
}

const cssRules = (css: string): CssRule[] =>
  [...stripComments(css).matchAll(/([^{}]+)\{([^{}]*)\}/gu)].map(
    ([, selector, body]) => ({
      selector: selector?.trim() ?? "",
      body: body ?? "",
    }),
  );

const selectorsOf = (rule: CssRule): string[] =>
  rule.selector.split(",").map((part) => part.trim());

const ruleBody = (css: string, selector: string): string => {
  const rule = cssRules(css).find((entry) =>
    selectorsOf(entry).includes(selector),
  );
  if (!rule) {
    throw new Error(`В components.css нет правила ${selector}`);
  }
  return rule.body;
};

// Каскад без reduced-motion: для простого набора классов выбираем правило
// с animation по специфичности и порядку, как это делает браузер.
const COMPONENTS_BASE = COMPONENTS.slice(
  0,
  COMPONENTS.indexOf("@media (prefers-reduced-motion: reduce)"),
);

const winningAnimation = (classes: readonly string[]): string => {
  const classSet = new Set(classes);
  let winner: { specificity: number; order: number; body: string } | null =
    null;
  for (const [order, rule] of cssRules(COMPONENTS_BASE).entries()) {
    if (!/animation\s*:/u.test(rule.body)) {
      continue;
    }
    for (const selector of selectorsOf(rule)) {
      const tokens = selector.match(/\.[\w-]+/gu) ?? [];
      if (tokens.length === 0) {
        continue;
      }
      if (selector.replace(/\.[\w-]+/gu, "").trim() !== "") {
        continue;
      }
      if (!tokens.every((token) => classSet.has(token.slice(1)))) {
        continue;
      }
      const specificity = tokens.length;
      if (
        winner === null ||
        specificity > winner.specificity ||
        (specificity === winner.specificity && order > winner.order)
      ) {
        winner = { specificity, order, body: rule.body };
      }
    }
  }
  if (!winner) {
    throw new Error(`Нет animation для ${classes.join(".")}`);
  }
  return winner.body;
};

const parseVars = (block: string): Record<string, string> => {
  const vars: Record<string, string> = {};
  for (const match of block.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/gu)) {
    const [, name, value] = match;
    if (name && value) {
      vars[name] = value.trim().replace(/\s+/gu, " ");
    }
  }
  return vars;
};

const themeBlock = (css: string, selector: string): string => {
  const rule = cssRules(css).find((entry) =>
    selectorsOf(entry).includes(selector),
  );
  if (!rule) {
    throw new Error(`В tokens.css нет блока ${selector}`);
  }
  return rule.body;
};

const resolveValue = (
  vars: Record<string, string>,
  value: string,
  seen: ReadonlySet<string> = new Set(),
): string =>
  value.replace(/var\((--[\w-]+)\)/gu, (match, name: string) => {
    if (seen.has(name)) {
      return match;
    }
    const next = vars[name];
    if (next === undefined) {
      return match;
    }
    return resolveValue(vars, next, new Set([...seen, name]));
  });

const resolveVars = (
  vars: Record<string, string>,
): Record<string, string> =>
  Object.fromEntries(
    Object.entries(vars).map(([name, value]) => [
      name,
      resolveValue(vars, value),
    ]),
  );

const ROOT_VARS = parseVars(themeBlock(TOKENS, ":root"));
const EVENING_SELECTOR_VARS = parseVars(
  themeBlock(TOKENS, ':root[data-lamp="evening"]'),
);
const DAYLIGHT_SELECTOR_VARS = parseVars(
  themeBlock(TOKENS, ':root[data-lamp="daylight"]'),
);
const EVENING_VARS = resolveVars({
  ...ROOT_VARS,
  ...EVENING_SELECTOR_VARS,
});
const DAYLIGHT_VARS = resolveVars({
  ...ROOT_VARS,
  ...DAYLIGHT_SELECTOR_VARS,
});
const THEMES: ReadonlyArray<{
  name: string;
  vars: Record<string, string>;
}> = [
  { name: "evening", vars: EVENING_VARS },
  { name: "daylight", vars: DAYLIGHT_VARS },
];

interface Rgba {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

const parseColor = (input: string): Rgba => {
  const value = input.trim();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/iu.exec(value);
  if (hex?.[1]) {
    const digits =
      hex[1].length === 3
        ? [...hex[1]].map((char) => char + char).join("")
        : hex[1];
    const channel = (start: number): number =>
      Number.parseInt(digits.slice(start, start + 2), 16);
    return {
      r: channel(0),
      g: channel(2),
      b: channel(4),
      a: 1,
    };
  }
  const rgb =
    /^rgba?\(\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)(?:\s*[,/]\s*([0-9.]+)(%?))?\s*\)$/iu.exec(
      value,
    );
  if (rgb?.[1] && rgb[2] && rgb[3]) {
    const alphaRaw = rgb[4];
    const alpha = alphaRaw === undefined
      ? 1
      : rgb[5] === "%"
        ? Number.parseFloat(alphaRaw) / 100
        : Number.parseFloat(alphaRaw);
    return {
      r: Number.parseFloat(rgb[1]),
      g: Number.parseFloat(rgb[2]),
      b: Number.parseFloat(rgb[3]),
      a: alpha,
    };
  }
  throw new Error(`Ожидался hex/rgb-цвет, получено: ${input}`);
};

const blendOver = (foreground: Rgba, background: Rgba): Rgba => ({
  r: foreground.r * foreground.a + background.r * (1 - foreground.a),
  g: foreground.g * foreground.a + background.g * (1 - foreground.a),
  b: foreground.b * foreground.a + background.b * (1 - foreground.a),
  a: 1,
});

const luminance = (color: Rgba): number => {
  const channel = (value: number): number => {
    const normalized = value / 255;
    return normalized <= 0.03928
      ? normalized / 12.92
      : ((normalized + 0.055) / 1.055) ** 2.4;
  };
  return (
    0.2126 * channel(color.r) +
    0.7152 * channel(color.g) +
    0.0722 * channel(color.b)
  );
};

const contrastRatio = (
  foreground: string,
  background: string,
  baseSurface?: string,
): number => {
  let backgroundRgba = parseColor(background);
  if (backgroundRgba.a < 1) {
    if (!baseSurface) {
      throw new Error(`Полупрозрачный фон ${background} требует базовой поверхности`);
    }
    backgroundRgba = blendOver(backgroundRgba, parseColor(baseSurface));
  }
  const foregroundRgba = parseColor(foreground);
  const fg =
    foregroundRgba.a < 1
      ? blendOver(foregroundRgba, backgroundRgba)
      : foregroundRgba;
  const first = luminance(fg);
  const second = luminance(backgroundRgba);
  const [high, low] =
    first >= second ? [first, second] : [second, first];
  return (high + 0.05) / (low + 0.05);
};

describe("дизайн-токены", () => {
  it("содержит палитры Evening Lamp и Daylight под data-lamp без data-theme", () => {
    expect(TOKENS).not.toMatch(/\[data-theme/u);
    expect(TOKENS).toMatch(/:root\[data-lamp="evening"\]/u);
    expect(TOKENS).toMatch(/:root\[data-lamp="daylight"\]/u);

    expect(themeBlock(TOKENS, ":root")).toMatch(/color-scheme:\s*dark/u);
    expect(themeBlock(TOKENS, ':root[data-lamp="evening"]')).toMatch(
      /color-scheme:\s*dark/u,
    );
    expect(themeBlock(TOKENS, ':root[data-lamp="daylight"]')).toMatch(
      /color-scheme:\s*light/u,
    );

    const evening: ReadonlyArray<readonly [string, string]> = [
      ["--bg", "#1E1915"],
      ["--surface", "#25201B"],
      ["--surface-muted", "#3E3326"],
      ["--surface-elevated", "#30281E"],
      ["--paper-lit", "#30281E"],
      ["--text", "#FBF4EA"],
      ["--muted", "#C8B9A6"],
      ["--text-dim", "#A69B8E"],
      ["--border", "#362E26"],
      ["--lamp-glow", "rgba(248, 218, 130, 0.20)"],
      ["--lamp-border", "rgba(235, 200, 108, 0.38)"],
      ["--accent", "#F2D27A"],
      ["--accent-strong", "#EED078"],
      ["--accent-text", "#221A0B"],
      ["--accent-soft", "rgba(235, 200, 108, 0.14)"],
      ["--success", "#6EC48C"],
      ["--danger", "#F28B82"],
      ["--warning", "#E7B75F"],
    ];
    for (const [token, value] of evening) {
      expect(EVENING_VARS[token], `evening: ${token}`).toBe(value);
      expect(ROOT_VARS[token], `:root должен задавать Evening Lamp: ${token}`).toBe(
        value,
      );
    }

    const daylight: ReadonlyArray<readonly [string, string]> = [
      ["--bg", "#F7F3EB"],
      ["--surface", "#FFFDF9"],
      ["--surface-elevated", "#FFFDF9"],
      ["--paper-lit", "#FFFDF9"],
      ["--surface-muted", "#EFE9DD"],
      ["--text", "#221E1A"],
      ["--muted", "#6B6258"],
      ["--text-dim", "#766C60"],
      ["--border", "#DFD6C7"],
      ["--accent", "#8C3B2B"],
      ["--accent-text", "#FFFDF9"],
      ["--accent-soft", "#F4E4DE"],
      ["--secondary", "#4A6150"],
      ["--tertiary", "#B8863B"],
      ["--lamp-glow", "rgba(140, 59, 43, 0.10)"],
      ["--lamp-border", "#8C3B2B"],
      ["--success", "#2E6B45"],
      ["--warning", "#B87D14"],
      ["--danger", "#B33A3A"],
    ];
    for (const [token, value] of daylight) {
      expect(DAYLIGHT_VARS[token], `daylight: ${token}`).toBe(value);
    }

    // Палитры различаются по ключевым поверхностям и чернилам.
    for (const token of [
      "--bg",
      "--surface",
      "--surface-muted",
      "--text",
      "--muted",
      "--accent",
      "--bg-gradient",
    ]) {
      expect(DAYLIGHT_VARS[token], token).not.toBe(EVENING_VARS[token]);
    }
  });

  it("задаёт типографику Lora/Manrope стеками и шкалу дизайн-системы", () => {
    for (const theme of THEMES) {
      expect(theme.vars["--font-display"], `${theme.name}: --font-display`).toMatch(
        /Lora/u,
      );
      expect(theme.vars["--font-display"]).toMatch(/serif/u);
      expect(theme.vars["--font-body"], `${theme.name}: --font-body`).toMatch(
        /Manrope/u,
      );
      expect(theme.vars["--font-body"]).toMatch(/sans-serif/u);
      expect(theme.vars["--font-family"], `${theme.name}: --font-family`).toMatch(
        /Manrope/u,
      );
    }

    const scale: ReadonlyArray<readonly [string, string]> = [
      ["--font-size-display-lg", "36px"],
      ["--font-size-display-lg-mobile", "28px"],
      ["--font-size-headline-lg", "24px"],
      ["--font-size-headline-md", "20px"],
      ["--font-size-title-lg", "18px"],
      ["--font-size-title-md", "16px"],
      ["--font-size-body-lg", "16px"],
      ["--font-size-body-md", "14px"],
      ["--font-size-label-lg", "14px"],
      ["--font-size-label-md", "12px"],
      ["--font-size-label-sm", "12px"],
      ["--font-weight-regular", "400"],
      ["--font-weight-medium", "500"],
      ["--font-weight-semibold", "600"],
      ["--font-weight-bold", "700"],
      ["--line-height-tight", "1.25"],
      ["--line-height-body", "1.5"],
      ["--line-height-display", "1.2"],
      ["--line-height-display-lg", "44px"],
      ["--line-height-display-lg-mobile", "34px"],
      ["--line-height-headline-lg", "30px"],
      ["--line-height-headline-md", "26px"],
      ["--line-height-title-lg", "24px"],
      ["--line-height-title-md", "22px"],
      ["--line-height-body-lg", "24px"],
      ["--line-height-body-md", "20px"],
      ["--line-height-label-lg", "18px"],
      ["--line-height-label-md", "16px"],
      ["--line-height-label-sm", "14px"],
    ];
    for (const theme of THEMES) {
      for (const [token, value] of scale) {
        expect(theme.vars[token], `${theme.name}: ${token}`).toBe(value);
      }
    }

    // Внешние шрифты и @font-face с URL не подключаются.
    for (const [name, css] of [
      ["tokens.css", stripComments(TOKENS)],
      ["global.css", stripComments(GLOBAL)],
      ["index.html", INDEX_HTML],
    ] as const) {
      expect(css, `${name}: @font-face`).not.toMatch(/@font-face/iu);
      expect(css, `${name}: @import`).not.toMatch(/@import/iu);
      expect(css, `${name}: url()`).not.toMatch(/url\(/iu);
      expect(css, `${name}: внешний URL`).not.toMatch(/https?:\/\//iu);
    }
  });

  it("задаёт радиусы, ритм, поверхности лампы и токены движения", () => {
    const shapes: ReadonlyArray<readonly [string, string]> = [
      ["--radius-sm", "8px"],
      ["--radius", "14px"],
      ["--radius-lg", "20px"],
      ["--radius-xl", "24px"],
      ["--radius-pill", "9999px"],
      ["--space-1", "4px"],
      ["--space-2", "8px"],
      ["--space-3", "12px"],
      ["--space-4", "16px"],
      ["--space-xl", "20px"],
      ["--space-5", "24px"],
      ["--space-6", "32px"],
    ];
    for (const theme of THEMES) {
      for (const [token, value] of shapes) {
        expect(theme.vars[token], `${theme.name}: ${token}`).toBe(value);
      }
      for (const token of [
        "--surface-elevated",
        "--paper-lit",
        "--text-dim",
        "--lamp-glow",
        "--lamp-border",
        "--shadow-sm",
        "--shadow-md",
        "--shadow-lg",
        "--shadow",
      ]) {
        expect(theme.vars[token], `${theme.name}: ${token}`).toBeTruthy();
      }
      for (const token of [
        "--shadow-sm",
        "--shadow-md",
        "--shadow-lg",
        "--shadow",
      ]) {
        expect(theme.vars[token], `${theme.name}: ${token}`).toMatch(/px/u);
      }
    }

    const motion: ReadonlyArray<readonly [string, string]> = [
      ["--motion-state", "150ms"],
      ["--motion-surface", "220ms"],
      ["--motion-page-out", "220ms"],
      ["--motion-page-in", "280ms"],
      ["--motion-book-rise", "320ms"],
      ["--motion-wave", "720ms"],
      ["--ease-state", "ease-out"],
      ["--ease-surface", "cubic-bezier(0.2, 0, 0, 1)"],
      ["--transition-fast", "150ms"],
      ["--transition-base", "220ms"],
      ["--ease-standard", "cubic-bezier(0.2, 0, 0, 1)"],
      ["--motion-enter-y", "4px"],
      ["--motion-press-scale", "0.98"],
    ];
    for (const theme of THEMES) {
      for (const [token, value] of motion) {
        expect(theme.vars[token], `${theme.name}: ${token}`).toBe(value);
      }
      const baseDuration = theme.vars["--transition-base"] ?? "";
      expect(baseDuration).toMatch(/^\d+ms$/u);
      expect(Number.parseInt(baseDuration, 10)).toBeLessThanOrEqual(250);
    }
  });

  it("задаёт safe-area и зону нажатия 44×44 px", () => {
    for (const edge of ["top", "right", "bottom", "left"]) {
      expect(TOKENS).toContain(`--safe-${edge}: env(safe-area-inset-${edge}`);
    }
    expect(TOKENS).toContain("--tap-min: 44px");
  });

  it("ограничивает вёрстку mobile-first 320–430 px", () => {
    expect(TOKENS).toContain("--content-min: 320px");
    expect(TOKENS).toContain("--content-max: 430px");
    expect(COMPONENTS).toMatch(/\.screen\s*\{[^}]*max-width: var\(--content-max\)/s);
  });

  it("сохраняет обязательные токены и задаёт палитру обеих мод", () => {
    const required = [
      "--bg",
      "--surface",
      "--surface-muted",
      "--text",
      "--muted",
      "--border",
      "--accent",
      "--accent-text",
      "--danger",
      "--success",
      "--shadow",
      "--radius",
      "--radius-sm",
      "--space-1",
      "--space-2",
      "--space-3",
      "--space-4",
      "--space-5",
      "--space-6",
      "--font-family",
      "--font-size-sm",
      "--font-size-md",
      "--font-size-lg",
      "--font-size-xl",
      "--line-height",
    ];
    for (const theme of THEMES) {
      for (const token of required) {
        expect(
          theme.vars[token],
          `${theme.name}: нет обязательного токена ${token}`,
        ).toBeDefined();
      }
      expect(theme.vars["--tap-min"], `${theme.name}: --tap-min`).toBe("44px");
      expect(theme.vars["--content-min"], `${theme.name}: --content-min`).toBe(
        "320px",
      );
      expect(theme.vars["--content-max"], `${theme.name}: --content-max`).toBe(
        "430px",
      );
      for (const edge of ["top", "right", "bottom", "left"]) {
        expect(
          theme.vars[`--safe-${edge}`],
          `${theme.name}: safe-${edge}`,
        ).toContain("env(safe-area-inset-");
      }
    }

    const palette = [
      "--bg",
      "--bg-gradient",
      "--surface",
      "--surface-elevated",
      "--paper-lit",
      "--surface-muted",
      "--text",
      "--muted",
      "--text-dim",
      "--border",
      "--border-strong",
      "--accent",
      "--accent-strong",
      "--accent-text",
      "--accent-soft",
      "--secondary",
      "--tertiary",
      "--lamp-glow",
      "--lamp-border",
      "--danger",
      "--danger-soft",
      "--success",
      "--success-soft",
      "--warning",
      "--warning-soft",
      "--shadow",
      "--shadow-sm",
      "--shadow-md",
      "--shadow-lg",
    ];
    for (const theme of THEMES) {
      for (const token of palette) {
        expect(
          theme.vars[token],
          `${theme.name}: нет токена палитры ${token}`,
        ).toBeDefined();
      }
    }

    expect(EVENING_VARS["--bg"]).not.toBe(DAYLIGHT_VARS["--bg"]);
    expect(EVENING_VARS["--surface"]).not.toBe(DAYLIGHT_VARS["--surface"]);
    expect(EVENING_VARS["--text"]).not.toBe(DAYLIGHT_VARS["--text"]);
    expect(EVENING_VARS["--accent"]).not.toBe(DAYLIGHT_VARS["--accent"]);
    expect(EVENING_VARS["--bg-gradient"]).not.toBe(DAYLIGHT_VARS["--bg-gradient"]);
  });

  it("добавляет токены нового стиля и использует их в базовых стилях", () => {
    const newTokens = [
      "--accent-soft",
      "--danger-soft",
      "--success-soft",
      "--surface-elevated",
      "--paper-lit",
      "--text-dim",
      "--border-strong",
      "--bg-gradient",
      "--shadow-sm",
      "--shadow-md",
      "--shadow-lg",
      "--radius-lg",
      "--radius-xl",
      "--radius-pill",
      "--space-xl",
      "--font-display",
      "--font-body",
      "--font-size-xs",
      "--font-size-display-lg",
      "--font-size-display-lg-mobile",
      "--font-size-headline-lg",
      "--font-size-headline-md",
      "--font-size-title-lg",
      "--font-size-title-md",
      "--font-size-body-lg",
      "--font-size-body-md",
      "--font-size-label-lg",
      "--font-size-label-md",
      "--font-size-label-sm",
      "--font-weight-regular",
      "--font-weight-medium",
      "--font-weight-semibold",
      "--font-weight-bold",
      "--line-height-tight",
      "--line-height-body",
      "--line-height-display",
      "--focus-ring",
      "--focus-ring-offset",
      "--lamp-glow",
      "--lamp-border",
      "--motion-state",
      "--motion-surface",
      "--motion-page-out",
      "--motion-page-in",
      "--motion-book-rise",
      "--motion-wave",
      "--ease-state",
      "--ease-surface",
      "--transition-fast",
      "--transition-base",
      "--ease-standard",
    ];
    for (const token of newTokens) {
      expect(EVENING_VARS[token], `нет нового токена ${token}`).toBeDefined();
      expect(DAYLIGHT_VARS[token], `daylight: нет нового токена ${token}`).toBeDefined();
    }

    for (const token of [
      "--bg",
      "--bg-gradient",
      "--text",
      "--border-strong",
      "--accent-soft",
      "--focus-ring",
      "--focus-ring-offset",
      "--font-display",
      "--font-body",
      "--transition-fast",
      "--transition-base",
      "--ease-standard",
      "--font-size-xs",
      "--font-weight-regular",
      "--font-weight-semibold",
      "--font-weight-bold",
      "--line-height-tight",
    ]) {
      expect(GLOBAL, `global.css не использует ${token}`).toContain(
        `var(${token})`,
      );
    }

    // Новые правила не содержат «магических» цветов и длительностей:
    // палитра и движение берутся только из токенов.
    const globalCss = stripComments(GLOBAL);
    expect(globalCss).not.toMatch(/#[0-9a-f]{3,8}\b/iu);
    expect(globalCss).not.toMatch(/\b(?:rgb|rgba|hsl|hsla)\(/iu);
    expect(globalCss).not.toMatch(/\b\d+(?:\.\d+)?m?s\b/u);
    expect(globalCss).not.toMatch(/@import|url\(|https?:/iu);
  });

  it("держит контраст ключевых пар в обеих модах", () => {
    const pairs: ReadonlyArray<readonly [string, string, number]> = [
      ["--text", "--bg", 4.5],
      ["--text", "--surface", 4.5],
      ["--text", "--surface-muted", 4.5],
      ["--muted", "--bg", 4.5],
      ["--muted", "--surface", 4.5],
      ["--muted", "--surface-muted", 4.5],
      ["--text-dim", "--bg", 4.5],
      ["--text-dim", "--surface", 4.5],
      ["--accent", "--bg", 4.5],
      ["--accent", "--surface", 4.5],
      ["--text", "--surface-elevated", 4.5],
      ["--muted", "--surface-elevated", 4.5],
      ["--accent", "--surface-elevated", 4.5],
      ["--accent-text", "--accent", 4.5],
      ["--danger", "--surface", 3],
      ["--success", "--surface", 3],
      ["--warning", "--surface", 3],
      ["--danger", "--surface-elevated", 4.5],
      ["--success", "--surface-elevated", 4.5],
      ["--accent", "--accent-soft", 4.5],
      ["--text", "--accent-soft", 4.5],
      ["--success", "--success-soft", 4.5],
      ["--danger", "--danger-soft", 4.5],
      ["--text", "--success-soft", 4.5],
    ];
    for (const theme of THEMES) {
      for (const [foreground, background, minimum] of pairs) {
        const fg = theme.vars[foreground];
        const bg = theme.vars[background];
        expect(fg, `${theme.name}: нет ${foreground}`).toBeDefined();
        expect(bg, `${theme.name}: нет ${background}`).toBeDefined();
        const ratio = contrastRatio(fg ?? "", bg ?? "", theme.vars["--surface"]);
        expect(
          ratio,
          `${theme.name}: ${foreground} на ${background} = ${ratio.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(minimum);
      }
    }
  });

  it("оформляет бумажный фон, типографику и ::selection из токенов", () => {
    expect(GLOBAL).toMatch(
      /body\s*\{[^}]*background-color:\s*var\(--bg\)/su,
    );
    expect(GLOBAL).toMatch(
      /body\s*\{[^}]*background-image:\s*var\(--bg-gradient\)/su,
    );
    expect(GLOBAL).toMatch(/body\s*\{[^}]*color:\s*var\(--text\)/su);
    expect(GLOBAL).toMatch(
      /body\s*\{[^}]*font-family:\s*var\(--font-body\)/su,
    );
    expect(GLOBAL).toMatch(
      /h1\s*\{[^}]*font-family:\s*var\(--font-display\)/su,
    );
    expect(GLOBAL).toMatch(
      /::selection\s*\{[^}]*background:\s*var\(--accent-soft\)/su,
    );
    expect(GLOBAL).toMatch(
      /::selection\s*\{[^}]*color:\s*var\(--text\)/su,
    );
  });

  it("делает фокус видимым из --focus-ring", () => {
    expect(GLOBAL).toMatch(
      /:focus-visible\s*\{[^}]*outline:\s*var\(--focus-ring\)/su,
    );
    expect(GLOBAL).toMatch(
      /:focus-visible\s*\{[^}]*outline-offset:\s*var\(--focus-ring-offset\)/su,
    );
    expect(GLOBAL).toMatch(
      /:focus-visible\s*\{[^}]*box-shadow:\s*var\(--focus-ring-shadow\)/su,
    );
  });

  it("добавляет prefers-reduced-motion, отключающий анимации, переходы и трансформации", () => {
    expect(GLOBAL).toContain("@media (prefers-reduced-motion: reduce)");
    const reducedMotion = GLOBAL.slice(
      GLOBAL.indexOf("@media (prefers-reduced-motion: reduce)"),
    );
    expect(reducedMotion).toMatch(
      /\*\s*,\s*\*\s*::before\s*,\s*\*\s*::after\s*\{/su,
    );
    expect(reducedMotion).toMatch(
      /\*\s*,\s*\*\s*::before\s*,\s*\*\s*::after\s*\{[^}]*animation:\s*none\s*!important/su,
    );
    expect(reducedMotion).toMatch(
      /\*\s*,\s*\*\s*::before\s*,\s*\*\s*::after\s*\{[^}]*transition:\s*none\s*!important/su,
    );
    expect(reducedMotion).toMatch(
      /\*\s*,\s*\*\s*::before\s*,\s*\*\s*::after\s*\{[^}]*transform:\s*none\s*!important/su,
    );
    expect(reducedMotion).toMatch(
      /\*\s*,\s*\*\s*::before\s*,\s*\*\s*::after\s*\{[^}]*scroll-behavior:\s*auto\s*!important/su,
    );
    // Текстовая подпись загрузки остаётся видимой и не скрывается.
    expect(reducedMotion).toMatch(
      /\.loading__label\s*\{[^}]*opacity:\s*1\s*!important/su,
    );
    expect(reducedMotion).not.toMatch(
      /\.loading__label\s*\{[^}]*(?:display:\s*none|opacity:\s*0\b)/su,
    );
  });
});

describe("вёрстка компонентов", () => {
  it("учитывает safe-area в отступах экрана", () => {
    expect(COMPONENTS).toMatch(/\.screen\s*\{[^}]*var\(--safe-top\)/s);
    expect(COMPONENTS).toMatch(/\.screen\s*\{[^}]*var\(--safe-bottom\)/s);
    expect(COMPONENTS).toMatch(/\.screen\s*\{[^}]*var\(--safe-left\)/s);
    expect(COMPONENTS).toMatch(/\.screen\s*\{[^}]*var\(--safe-right\)/s);
  });

  it("держит кнопки и поля не меньше 44 px", () => {
    expect(COMPONENTS).toMatch(/\.button\s*\{[^}]*min-height: var\(--tap-min\)/s);
    expect(COMPONENTS).toMatch(/\.field__control\s*\{[^}]*min-height: var\(--tap-min\)/s);
    expect(COMPONENTS).toMatch(/\.header__back\s*\{[^}]*min-width: var\(--tap-min\)/s);
  });

  it("расширяет отступы на экранах от 380 px", () => {
    expect(COMPONENTS).toContain("@media (min-width: 380px)");
  });

  it("прокручивает длинный фрагмент правки, но не обрезает данные", () => {
    // Критерий T-015: фрагмент «до/после» прокручивается внутри блока, а не
    // обрезается; переводы строк сохранены, полный текст главы — на возврате.
    expect(COMPONENTS).toMatch(
      /\.edit-preview__fragment-text\s*\{[^}]*white-space:\s*pre-wrap/s,
    );
    expect(COMPONENTS).toMatch(
      /\.edit-preview__fragment-text\s*\{[^}]*max-height:[^;]+;/s,
    );
    expect(COMPONENTS).toMatch(
      /\.edit-preview__fragment-text\s*\{[^}]*overflow-y:\s*auto/s,
    );
    expect(COMPONENTS).not.toMatch(
      /\.edit-preview__fragment-text\s*\{[^}]*(overflow:\s*hidden|text-overflow)/s,
    );
  });

  it("прокручивает полный текст черновика, но не обрезает его", () => {
    // Критерий T-006: длинный текст черновика прокручивается в блоке, данные
    // не скрыты и не обрезаны, переводы строк сохранены.
    expect(COMPONENTS).toMatch(
      /\.drafts__full-text\s*\{[^}]*white-space:\s*pre-wrap/s,
    );
    expect(COMPONENTS).toMatch(
      /\.drafts__full-text\s*\{[^}]*max-height:[^;]+;/s,
    );
    expect(COMPONENTS).toMatch(
      /\.drafts__full-text\s*\{[^}]*overflow-y:\s*auto/s,
    );
    expect(COMPONENTS).not.toMatch(
      /\.drafts__full-text\s*\{[^}]*(overflow:\s*hidden|text-overflow)/s,
    );
    // Зоны нажатия раскрытия и выбора варианта — не меньше 44 px.
    expect(COMPONENTS).toMatch(
      /\.drafts__summary\s*\{[^}]*min-height:\s*var\(--tap-min\)/s,
    );
    expect(COMPONENTS).toMatch(
      /\.drafts__option\s*\{[^}]*min-height:\s*var\(--tap-min\)/s,
    );
  });

  it("скрывает неактивную панель диктовки через [hidden] и не перебивает это", () => {
    // Критерий T-003: `display: flex` у `.dictation__panel` перебивал
    // пользовательский `[hidden]`, поэтому у неактивной вкладки правила
    // скрытия нет — добавляем явное `display: none` и проверяем, что ни одно
    // другое правило или медиазапрос для `.dictation__panel` его не перебивает.
    const css = COMPONENTS.replace(/\/\*[\s\S]*?\*\//gu, "");
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/gu)].map(
      ([, selector, body]) => ({
        selector: selector?.trim() ?? "",
        body: body ?? "",
      }),
    );
    const panelRules = rules.filter(({ selector }) =>
      selector
        .split(",")
        .some((part) => /\.dictation__panel(?![a-zA-Z0-9_-])/u.test(part)),
    );
    const hiddenRule = panelRules.find(
      ({ selector }) => selector === ".dictation__panel[hidden]",
    );
    expect(hiddenRule?.body).toMatch(/display:\s*none\s*;/u);
    const displayRules = panelRules.filter(({ body }) =>
      /(?:^|[;\s])display\s*:/u.test(body),
    );
    expect(displayRules.map(({ selector }) => selector).sort()).toEqual([
      ".dictation__panel",
      ".dictation__panel[hidden]",
    ]);
  });

  it("сохраняет переводы строк в тексте главы и не обрезает его", () => {
    // Критерий T-009: длинный текст доступен целиком, `white-space: pre-wrap`.
    expect(COMPONENTS).toMatch(
      /\.chapter-view__text\s*\{[^}]*white-space:\s*pre-wrap/s,
    );
    // Высота блока не ограничена и текст не скрыт: прокручивается страница.
    expect(COMPONENTS).not.toMatch(
      /\.chapter-view__text\s*\{[^}]*(max-height|overflow:\s*hidden)/s,
    );
  });
});

describe("переиспользуемые компоненты дизайн-системы", () => {
  it("задаёт токены шторки и использует их в компонентах", () => {
    for (const theme of THEMES) {
      expect(theme.vars["--backdrop"], `${theme.name}: --backdrop`).toBeDefined();
      expect(theme.vars["--z-sheet"], `${theme.name}: --z-sheet`).toBeDefined();
      expect(
        theme.vars["--sheet-max-height"],
        `${theme.name}: --sheet-max-height`,
      ).toBeDefined();
    }
    expect(EVENING_VARS["--backdrop"]).not.toBe(DAYLIGHT_VARS["--backdrop"]);
    expect(ruleBody(COMPONENTS, ".sheet")).toMatch(
      /z-index:\s*var\(--z-sheet\)/,
    );
    expect(ruleBody(COMPONENTS, ".sheet__backdrop")).toMatch(
      /background:\s*var\(--backdrop\)/,
    );
    expect(ruleBody(COMPONENTS, ".sheet__panel")).toMatch(
      /max-height:\s*var\(--sheet-max-height\)/,
    );
  });

  it("оформляет шторку, вкладки, бейджи, поиск, волну и подтверждение из токенов", () => {
    const sheetPanel = ruleBody(COMPONENTS, ".sheet__panel");
    expect(sheetPanel).toMatch(
      /animation:\s*sheet-in var\(--motion-surface\) var\(--ease-surface\)/,
    );
    expect(sheetPanel).toMatch(/border-radius:\s*var\(--radius-xl\)/);
    expect(ruleBody(COMPONENTS, ".sheet__backdrop")).toMatch(
      /animation:\s*backdrop-in var\(--motion-surface\) var\(--ease-surface\)/,
    );
    const sheetContent = ruleBody(COMPONENTS, ".sheet__content");
    expect(sheetContent).toMatch(/overflow-y:\s*auto/);
    for (const edge of ["left", "right", "bottom"]) {
      expect(sheetContent, `safe-${edge}`).toContain(`var(--safe-${edge})`);
    }
    expect(ruleBody(COMPONENTS, ".sheet__close")).toMatch(
      /min-width:\s*var\(--tap-min\)/,
    );
    expect(ruleBody(COMPONENTS, ".sheet__close")).toMatch(
      /min-height:\s*var\(--tap-min\)/,
    );
    expect(ruleBody(COMPONENTS, ".sheet__close:focus-visible")).toMatch(
      /outline:\s*var\(--focus-ring\)/,
    );
    expect(COMPONENTS).toMatch(/@keyframes sheet-in\s*\{/);
    expect(COMPONENTS).toMatch(/@keyframes backdrop-in\s*\{/);

    expect(ruleBody(COMPONENTS, ".tabs__tab")).toMatch(
      /min-height:\s*var\(--tap-min\)/,
    );
    expect(ruleBody(COMPONENTS, ".tabs__tab")).toMatch(/transition:/);
    expect(ruleBody(COMPONENTS, ".tabs__tab[aria-selected=\"true\"]")).toMatch(
      /background:\s*var\(--surface-elevated\)/,
    );
    expect(ruleBody(COMPONENTS, ".tabs__tab:focus-visible")).toMatch(
      /outline:\s*var\(--focus-ring\)/,
    );
    expect(ruleBody(COMPONENTS, ".tabs__panel[hidden]")).toMatch(
      /display:\s*none/,
    );
    expect(COMPONENTS).toMatch(/\.tabs--segmented \.tabs__list/);

    expect(ruleBody(COMPONENTS, ".badge")).toMatch(
      /border-radius:\s*var\(--radius-pill\)/,
    );
    expect(ruleBody(COMPONENTS, ".badge")).toMatch(
      /font-variant-numeric:\s*tabular-nums/,
    );
    for (const tone of ["neutral", "active", "success", "warning", "danger", "busy"]) {
      expect(ruleBody(COMPONENTS, `.badge--${tone}`), tone).toMatch(/background:/);
    }
    expect(ruleBody(COMPONENTS, ".status-badge__dot")).toMatch(
      /border-radius:\s*var\(--radius-pill\)/,
    );

    for (const selector of [".search-field__clear", ".search-field__input"]) {
      expect(ruleBody(COMPONENTS, selector), selector).toMatch(
        /min-height:\s*var\(--tap-min\)/,
      );
    }
    expect(ruleBody(COMPONENTS, ".search-field__clear")).toMatch(
      /min-width:\s*var\(--tap-min\)/,
    );
    expect(ruleBody(COMPONENTS, ".search-field__clear:focus-visible")).toMatch(
      /outline:\s*var\(--focus-ring\)/,
    );

    expect(COMPONENTS).toMatch(/@keyframes wavePulse\s*\{/);
    expect(ruleBody(COMPONENTS, ".waveform__bar")).toMatch(
      /animation:\s*wavePulse var\(--motion-wave\)/,
    );
    expect(ruleBody(COMPONENTS, ".waveform--static .waveform__bar")).toMatch(
      /animation:\s*none/,
    );

    expect(ruleBody(COMPONENTS, ".inline-confirm")).toMatch(
      /border:\s*1px solid var\(--danger\)/,
    );
    expect(ruleBody(COMPONENTS, ".inline-confirm")).toMatch(
      /background:\s*var\(--danger-soft\)/,
    );
  });

  it("не задаёт длительности анимаций и переходов вне токенов движения", () => {
    const css = stripComments(COMPONENTS);
    expect(css).not.toMatch(/\b\d+(?:\.\d+)?m?s\b/u);
    expect(css).not.toMatch(/animation-delay\s*:/u);
  });

  it("отключает движение новых компонентов в prefers-reduced-motion", () => {
    const start = COMPONENTS.indexOf("@media (prefers-reduced-motion: reduce)");
    const reduced = stripComments(COMPONENTS.slice(start));
    for (const selector of [
      ".sheet__panel",
      ".sheet__backdrop",
      ".waveform__bar",
      ".tabs__tab:active:not(:disabled)",
      ".search-field__clear:active:not(:disabled)",
      ".toc__chapters",
    ]) {
      expect(reduced, selector).toContain(selector);
    }
  });
});

describe("вёрстка экранов «Книги», «Главы», «Глава», «Диктовка»", () => {
  it("оформляет карточки книг и глав: иерархия, активная и бейдж", () => {
    const cards = [
      [".book", ".book--active", ".book__title", ".book__badge"],
      [".chapter", ".chapter--active", ".chapter__title", ".chapter__badge"],
    ] as const;

    for (const [card, active, title, badge] of cards) {
      const cardBody = ruleBody(COMPONENTS, card);
      expect(cardBody).toMatch(/border-radius:\s*var\(--radius-lg\)/);
      expect(cardBody).toMatch(/background:\s*var\(--surface\)/);
      expect(cardBody).toMatch(/box-shadow:\s*var\(--shadow-sm\)/);
      expect(cardBody).toMatch(/overflow-wrap:\s*anywhere/);

      const activeBody = ruleBody(COMPONENTS, active);
      expect(activeBody).toMatch(/border-color:\s*var\(--accent\)/);
      expect(activeBody).toMatch(/background:\s*var\(--surface-elevated\)/);

      const titleBody = ruleBody(COMPONENTS, title);
      expect(titleBody).toMatch(/min-width:\s*0/);
      expect(titleBody).toMatch(/overflow-wrap:\s*anywhere/);

      const badgeBody = ruleBody(COMPONENTS, badge);
      expect(badgeBody).toMatch(/background:\s*var\(--accent\)/);
      expect(badgeBody).toMatch(/color:\s*var\(--accent-text\)/);
      expect(badgeBody).toMatch(/border-radius:\s*var\(--radius-pill\)/);
      expect(badgeBody).toMatch(/font-size:\s*var\(--font-size-xs\)/);
    }
  });

  it("переносит действия на 320 px и не растягивает кнопку удаления", () => {
    for (const group of [
      ".book__actions",
      ".chapter__actions",
      ".chapter-view__actions",
      ".dictation__actions",
    ]) {
      const body = ruleBody(COMPONENTS, group);
      expect(body, `${group}: flex-перенос`).toMatch(/display:\s*flex/);
      expect(body, `${group}: flex-wrap`).toMatch(/flex-wrap:\s*wrap/);
      expect(body, `${group}: min-width`).toMatch(/min-width:\s*0/);
    }

    const actionButtons = [
      [".book__actions > .button", ".book__actions > .button.book__delete"],
      [
        ".chapter__actions > .button",
        ".chapter__actions > .button.chapter__delete",
      ],
    ] as const;
    for (const [button, deleteButton] of actionButtons) {
      expect(ruleBody(COMPONENTS, button)).toMatch(/flex:\s*1 1 auto/);
      expect(ruleBody(COMPONENTS, deleteButton)).toMatch(/flex:\s*0 0 auto/);
    }
  });

  it("оформляет единое «Оглавление» и переносит длинные названия и группы действий", () => {
    for (const selector of [
      ".toc",
      ".toc__book-head",
      ".toc__book-main",
      ".book__meta",
      ".toc__chapters",
      ".toc__form",
    ]) {
      expect(ruleBody(COMPONENTS, selector), selector).toMatch(/min-width:\s*0/);
      expect(ruleBody(COMPONENTS, selector), selector).toMatch(
        /overflow-wrap:\s*anywhere/,
      );
    }
    expect(ruleBody(COMPONENTS, ".toc__book-head")).toMatch(
      /flex-wrap:\s*wrap/,
    );
    expect(ruleBody(COMPONENTS, ".toc__chapters")).toMatch(
      /display:\s*flex/,
    );
    const formActions = ruleBody(COMPONENTS, ".toc__form-actions");
    expect(formActions).toMatch(/display:\s*flex/);
    expect(formActions).toMatch(/flex-wrap:\s*wrap/);
    expect(formActions).toMatch(/min-width:\s*0/);
    expect(ruleBody(COMPONENTS, ".toc__form-actions > .button")).toMatch(
      /flex:\s*1 1 auto/,
    );
  });

  it("оформляет инлайн-подтверждение удаления в едином стиле", () => {
    const confirmBody = ruleBody(COMPONENTS, ".book__confirm");
    expect(confirmBody).toMatch(/border:\s*1px solid var\(--danger\)/);
    expect(confirmBody).toMatch(/background:\s*var\(--danger-soft\)/);
    expect(confirmBody).toMatch(/border-radius:\s*var\(--radius\)/);
    const shared = cssRules(COMPONENTS).find((rule) =>
      selectorsOf(rule).includes(".book__confirm"),
    );
    expect(selectorsOf(shared as CssRule)).toContain(".chapter__confirm");
    expect(ruleBody(COMPONENTS, ".book__confirm-text")).toMatch(
      /color:\s*var\(--danger\)/,
    );
    expect(ruleBody(COMPONENTS, ".chapter__confirm-text")).toMatch(
      /color:\s*var\(--danger\)/,
    );
  });

  it("делает главу читаемой: заголовок, действия и блок текста", () => {
    const viewBody = ruleBody(COMPONENTS, ".chapter-view");
    expect(viewBody).toMatch(/border-radius:\s*var\(--radius-lg\)/);

    const titleBody = ruleBody(COMPONENTS, ".chapter-view__title");
    expect(titleBody).toMatch(/font-family:\s*var\(--font-display\)/);
    expect(titleBody).toMatch(/font-size:\s*var\(--font-size-xl\)/);
    expect(titleBody).toMatch(/font-weight:\s*var\(--font-weight-bold\)/);
    expect(titleBody).toMatch(/overflow-wrap:\s*anywhere/);

    const textBody = ruleBody(COMPONENTS, ".chapter-view__text");
    expect(textBody).toMatch(/white-space:\s*pre-wrap/);
    expect(textBody).toMatch(/overflow-wrap:\s*anywhere/);
    expect(textBody).toMatch(/line-height:/);
    expect(textBody).not.toMatch(/max-height|overflow:\s*hidden/);

    const paragraphBody = ruleBody(COMPONENTS, ".chapter-view__paragraph");
    expect(paragraphBody).toMatch(/font-family:\s*var\(--font-display\)/);
    expect(paragraphBody).toMatch(/cursor:\s*pointer/);
    expect(ruleBody(COMPONENTS, ".chapter-view__paragraph:focus-visible")).toMatch(
      /outline:\s*var\(--focus-ring\)/,
    );
    expect(ruleBody(COMPONENTS, ".chapter-view__all")).toMatch(
      /min-height:\s*var\(--tap-min\)/,
    );
    expect(ruleBody(COMPONENTS, ".chapter-view__all:focus-visible")).toMatch(
      /outline:\s*var\(--focus-ring\)/,
    );
  });

  it("оформляет вкладки и панели диктовки с явным активным состоянием", () => {
    const tabsBody = ruleBody(COMPONENTS, ".dictation__tabs");
    expect(tabsBody).toMatch(/background:\s*var\(--surface-muted\)/);

    const tabBody = ruleBody(COMPONENTS, ".dictation__tab");
    expect(tabBody).toMatch(/min-height:\s*var\(--tap-min\)/);
    expect(tabBody).toMatch(/min-width:\s*0/);

    const activeBody = ruleBody(
      COMPONENTS,
      '.dictation__tab[aria-selected="true"]',
    );
    expect(activeBody).toMatch(/border-color:\s*var\(--accent\)/);
    expect(activeBody).toMatch(/background:\s*var\(--surface-elevated\)/);
    expect(activeBody).toMatch(/color:\s*var\(--text\)/);
    expect(activeBody).toMatch(/inset 0 -2px 0 var\(--accent\)/);

    const panelBody = ruleBody(COMPONENTS, ".dictation__panel");
    expect(panelBody).toMatch(/display:\s*flex/);
    expect(panelBody).toMatch(/border-radius:\s*var\(--radius-lg\)/);
    expect(ruleBody(COMPONENTS, ".dictation__panel[hidden]")).toMatch(
      /display:\s*none/,
    );

    const recorderBody = ruleBody(COMPONENTS, ".dictation__recorder");
    expect(recorderBody).toMatch(/display:\s*flex/);
    expect(recorderBody).toMatch(/min-width:\s*0/);
    expect(ruleBody(COMPONENTS, ".dictation__waveform")).toMatch(
      /justify-content:\s*center/,
    );
    expect(ruleBody(COMPONENTS, ".dictation__status")).toMatch(
      /overflow-wrap:\s*anywhere/,
    );

    // Таймер записи: литературный шрифт и табличные цифры (009/T-014).
    const timerBody = ruleBody(COMPONENTS, ".dictation__timer");
    expect(timerBody).toMatch(/font-family:\s*var\(--font-display\)/);
    expect(timerBody).toMatch(/font-variant-numeric:\s*tabular-nums/);
    expect(ruleBody(COMPONENTS, ".dictation__actions > .button")).toMatch(
      /flex:\s*1 1 auto/,
    );
  });

  it("не использует жёстких цветов и переносит длинные подписи", () => {
    const css = stripComments(COMPONENTS);
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/iu);
    expect(css).not.toMatch(/\b(?:rgb|rgba|hsl|hsla)\(/iu);

    const buttonBody = ruleBody(COMPONENTS, ".button");
    expect(buttonBody).toMatch(/min-height:\s*var\(--tap-min\)/);
    expect(buttonBody).toMatch(/overflow-wrap:\s*anywhere/);

    expect(ruleBody(COMPONENTS, ".screen > *")).toMatch(/min-width:\s*0/);

    for (const selector of [
      ".book__title",
      ".chapter__title",
      ".chapter-view__title",
      ".dictation__chapter",
      ".dictation__result-title",
    ]) {
      expect(ruleBody(COMPONENTS, selector), selector).toMatch(
        /overflow-wrap:\s*anywhere/,
      );
    }
  });
});

describe("вёрстка экранов «Черновики», «Правка», «Предпросмотр», «Экспорт» и стартового", () => {
  it("оформляет карточки черновиков со статусами, целью и действиями", () => {
    const card = ruleBody(COMPONENTS, ".drafts__card");
    expect(card).toMatch(/border-radius:\s*var\(--radius-lg\)/);
    expect(card).toMatch(/background:\s*var\(--surface\)/);
    expect(card).toMatch(/box-shadow:\s*var\(--shadow-sm\)/);
    expect(card).toMatch(/overflow-wrap:\s*anywhere/);
    expect(card).toMatch(/transition:/);

    const head = ruleBody(COMPONENTS, ".drafts__head");
    expect(head).toMatch(/display:\s*flex/);
    expect(head).toMatch(/flex-wrap:\s*wrap/);
    expect(head).toMatch(/min-width:\s*0/);

    const status = ruleBody(COMPONENTS, ".drafts__status");
    expect(status).toMatch(/border-radius:\s*var\(--radius-pill\)/);
    expect(status).toMatch(/font-size:\s*var\(--font-size-sm\)/);
    expect(status).toMatch(/font-weight:\s*var\(--font-weight-semibold\)/);
    expect(status).toMatch(/overflow-wrap:\s*anywhere/);
    expect(ruleBody(COMPONENTS, ".drafts__status--unconfirmed")).toMatch(
      /background:\s*var\(--accent\)/,
    );
    expect(ruleBody(COMPONENTS, ".drafts__status--busy")).toMatch(
      /background:\s*var\(--accent-soft\)/,
    );
    expect(ruleBody(COMPONENTS, ".drafts__stage--busy")).toMatch(
      /color:\s*var\(--accent\)/,
    );
    expect(ruleBody(COMPONENTS, ".drafts__status--ready")).toMatch(
      /background:\s*var\(--success-soft\)/,
    );
    expect(ruleBody(COMPONENTS, ".drafts__stage--ready")).toMatch(
      /color:\s*var\(--success\)/,
    );
    expect(ruleBody(COMPONENTS, ".drafts__status--failed")).toMatch(
      /background:\s*var\(--danger-soft\)/,
    );
    expect(ruleBody(COMPONENTS, ".drafts__stage--failed")).toMatch(
      /color:\s*var\(--danger\)/,
    );
    expect(ruleBody(COMPONENTS, ".drafts__status--draft")).toMatch(
      /background:\s*var\(--surface-elevated\)/,
    );

    expect(ruleBody(COMPONENTS, ".drafts__target")).toMatch(
      /overflow-wrap:\s*anywhere/,
    );
    expect(ruleBody(COMPONENTS, ".drafts__preview")).toMatch(
      /overflow-wrap:\s*anywhere/,
    );

    const actions = ruleBody(COMPONENTS, ".drafts__actions");
    expect(actions).toMatch(/display:\s*flex/);
    expect(actions).toMatch(/flex-wrap:\s*wrap/);
    expect(actions).toMatch(/min-width:\s*0/);
    expect(ruleBody(COMPONENTS, ".drafts__actions > .button")).toMatch(
      /flex:\s*1 1 auto/,
    );

    const summary = ruleBody(COMPONENTS, ".drafts__summary");
    expect(summary).toMatch(/min-height:\s*var\(--tap-min\)/);
    expect(summary).toMatch(/min-width:\s*var\(--tap-min\)/);
    expect(ruleBody(COMPONENTS, ".drafts__summary:focus-visible")).toMatch(
      /outline:\s*var\(--focus-ring\)/,
    );
    const option = ruleBody(COMPONENTS, ".drafts__option");
    expect(option).toMatch(/min-height:\s*var\(--tap-min\)/);
    expect(option).toMatch(/overflow-wrap:\s*anywhere/);
    expect(ruleBody(COMPONENTS, ".drafts__option:focus-within")).toMatch(
      /outline:\s*var\(--focus-ring\)/,
    );
    const checked = ruleBody(COMPONENTS, ".drafts__option:has(input:checked)");
    expect(checked).toMatch(/border-color:\s*var\(--accent\)/);
    expect(checked).toMatch(/background:\s*var\(--accent-soft\)/);
  });

  it("оформляет вкладки, панели и состояние отправки правки", () => {
    const panel = ruleBody(COMPONENTS, ".edit__panel");
    expect(panel).toMatch(/border-radius:\s*var\(--radius-lg\)/);
    expect(panel).toMatch(/background:\s*var\(--surface\)/);
    expect(panel).toMatch(/box-shadow:\s*var\(--shadow-md\)/);
    expect(panel).toMatch(/min-width:\s*0/);
    expect(panel).toMatch(/overflow-wrap:\s*anywhere/);
    expect(ruleBody(COMPONENTS, ".edit__panel[hidden]")).toMatch(
      /display:\s*none/,
    );
    expect(ruleBody(COMPONENTS, ".edit__panel-title")).toMatch(
      /font-weight:\s*var\(--font-weight-bold\)/,
    );
    expect(ruleBody(COMPONENTS, ".edit__chapter")).toMatch(
      /overflow-wrap:\s*anywhere/,
    );
    expect(ruleBody(COMPONENTS, ".edit__hint")).toMatch(
      /overflow-wrap:\s*anywhere/,
    );

    const timer = ruleBody(COMPONENTS, ".edit__timer");
    expect(timer).toMatch(/background:\s*var\(--surface-muted\)/);
    expect(timer).toMatch(/font-variant-numeric:\s*tabular-nums/);
    expect(timer).toMatch(/font-weight:\s*var\(--font-weight-bold\)/);

    const sending = ruleBody(COMPONENTS, ".edit__sending");
    expect(sending).toMatch(/border-radius:\s*var\(--radius-lg\)/);
    expect(sending).toMatch(/box-shadow:\s*var\(--shadow-sm\)/);

    const scope = ruleBody(COMPONENTS, ".edit-sheet__scope");
    expect(scope).toMatch(/border-radius:\s*var\(--radius\)/);
    expect(scope).toMatch(/background:\s*var\(--accent-soft\)/);
    expect(scope).toMatch(/overflow-wrap:\s*anywhere/);
    expect(ruleBody(COMPONENTS, ".edit-sheet__scope-title")).toMatch(
      /font-weight:\s*var\(--font-weight-bold\)/,
    );
    expect(ruleBody(COMPONENTS, ".edit-sheet__scope-title")).toMatch(
      /overflow-wrap:\s*anywhere/,
    );
    expect(ruleBody(COMPONENTS, ".edit-sheet__scope-text")).toMatch(
      /overflow-wrap:\s*anywhere/,
    );
  });

  it("оформляет блоки «до/после» и сохраняет прокрутку фрагмента", () => {
    const preview = ruleBody(COMPONENTS, ".edit-preview");
    expect(preview).toMatch(/border-radius:\s*var\(--radius-lg\)/);
    expect(preview).toMatch(/background:\s*var\(--surface\)/);
    expect(preview).toMatch(/box-shadow:\s*var\(--shadow-md\)/);
    expect(preview).toMatch(/overflow-wrap:\s*anywhere/);

    expect(ruleBody(COMPONENTS, ".edit-preview__title")).toMatch(
      /font-weight:\s*var\(--font-weight-bold\)/,
    );
    expect(ruleBody(COMPONENTS, ".edit-preview__summary")).toMatch(
      /overflow-wrap:\s*anywhere/,
    );
    expect(ruleBody(COMPONENTS, ".edit-preview__meta")).toMatch(
      /overflow-wrap:\s*anywhere/,
    );

    const part = ruleBody(COMPONENTS, ".edit-preview__fragment-part");
    expect(part).toMatch(/border-radius:\s*var\(--radius\)/);
    expect(part).toMatch(/background:\s*var\(--surface-muted\)/);
    expect(part).toMatch(/min-width:\s*0/);
    expect(ruleBody(COMPONENTS, ".edit-preview__fragment-part--before")).toMatch(
      /border-color:\s*var\(--border-strong\)/,
    );
    const after = ruleBody(COMPONENTS, ".edit-preview__fragment-part--after");
    expect(after).toMatch(/border-color:\s*var\(--success\)/);
    expect(after).toMatch(/background:\s*var\(--success-soft\)/);
    expect(
      ruleBody(
        COMPONENTS,
        ".edit-preview__fragment-part--after .edit-preview__fragment-title",
      ),
    ).toMatch(/color:\s*var\(--success\)/);

    const text = ruleBody(COMPONENTS, ".edit-preview__fragment-text");
    expect(text).toMatch(/white-space:\s*pre-wrap/);
    expect(text).toMatch(/max-height:[^;]+;/);
    expect(text).toMatch(/overflow-y:\s*auto/);
    expect(text).not.toMatch(/overflow:\s*hidden|text-overflow/);

    const actions = ruleBody(COMPONENTS, ".edit-preview__actions");
    expect(actions).toMatch(/display:\s*flex/);
    expect(actions).toMatch(/flex-wrap:\s*wrap/);
    expect(actions).toMatch(/min-width:\s*0/);
  });

  it("оформляет формы, варианты и квитанцию экспорта", () => {
    expect(ruleBody(COMPONENTS, ".export")).toMatch(/min-width:\s*0/);
    expect(ruleBody(COMPONENTS, ".export")).toMatch(
      /font-family:\s*var\(--font-body\)/,
    );
    const select = ruleBody(COMPONENTS, ".export__select");
    expect(select).toMatch(/width:\s*100%/);
    expect(select).toMatch(/min-width:\s*0/);
    const group = ruleBody(COMPONENTS, ".export__group");
    expect(group).toMatch(/border-radius:\s*var\(--radius-lg\)/);
    expect(group).toMatch(/background:\s*var\(--surface\)/);
    expect(group).toMatch(/box-shadow:\s*var\(--shadow-sm\)/);
    expect(group).toMatch(/min-width:\s*0/);
    expect(group).toMatch(/overflow-wrap:\s*anywhere/);
    const legend = ruleBody(COMPONENTS, ".export__legend");
    expect(legend).toMatch(/font-family:\s*var\(--font-display\)/);
    expect(legend).toMatch(/font-size:\s*var\(--font-size-title-md\)/);
    expect(ruleBody(COMPONENTS, ".export__summary")).toMatch(
      /overflow-wrap:\s*anywhere/,
    );

    const options = ruleBody(COMPONENTS, ".export__options");
    expect(options).toMatch(/display:\s*grid/);
    expect(options).toMatch(
      /grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/,
    );
    expect(options).toMatch(/min-width:\s*0/);
    const option = ruleBody(COMPONENTS, ".export__option");
    expect(option).toMatch(/min-height:\s*var\(--tap-min\)/);
    expect(option).toMatch(/min-width:\s*var\(--tap-min\)/);
    expect(option).toMatch(/font-family:\s*var\(--font-body\)/);
    expect(option).toMatch(/overflow-wrap:\s*anywhere/);
    expect(ruleBody(COMPONENTS, ".export__option:focus-within")).toMatch(
      /outline:\s*var\(--focus-ring\)/,
    );
    const active = ruleBody(COMPONENTS, ".export__option--active");
    expect(active).toMatch(/border-color:\s*var\(--accent\)/);
    expect(active).toMatch(/background:\s*var\(--accent-soft\)/);
    const checked = ruleBody(COMPONENTS, ".export__option:has(input:checked)");
    expect(checked).toMatch(/border-color:\s*var\(--accent\)/);
    expect(checked).toMatch(/background:\s*var\(--accent-soft\)/);
    expect(ruleBody(COMPONENTS, ".export__preview")).toMatch(
      /border-radius:\s*var\(--radius\)/,
    );
    expect(ruleBody(COMPONENTS, ".export__preview")).toMatch(
      /background:\s*var\(--surface-muted\)/,
    );
    expect(ruleBody(COMPONENTS, ".export__preview")).toMatch(
      /font-family:\s*var\(--font-body\)/,
    );
    expect(ruleBody(COMPONENTS, ".export__preview")).toMatch(
      /overflow-wrap:\s*anywhere/,
    );
    const previewName = ruleBody(COMPONENTS, ".export__preview-name");
    expect(previewName).toMatch(/font-family:\s*var\(--font-display\)/);
    expect(previewName).toMatch(/overflow-wrap:\s*anywhere/);

    const result = ruleBody(COMPONENTS, ".export__result");
    expect(result).toMatch(/border-radius:\s*var\(--radius-lg\)/);
    expect(result).toMatch(/box-shadow:\s*var\(--shadow-md\)/);
    expect(result).toMatch(/font-family:\s*var\(--font-body\)/);
    expect(result).toMatch(/overflow-wrap:\s*anywhere/);
    expect(ruleBody(COMPONENTS, ".export__result--sent")).toMatch(
      /border-color:\s*var\(--success\)/,
    );
    expect(ruleBody(COMPONENTS, ".export__result--sent")).toMatch(
      /background:\s*var\(--success-soft\)/,
    );
    expect(ruleBody(COMPONENTS, ".export__result--empty")).toMatch(
      /border-style:\s*dashed/,
    );
    expect(ruleBody(COMPONENTS, ".export__result-title")).toMatch(
      /font-family:\s*var\(--font-display\)/,
    );
    const file = ruleBody(COMPONENTS, ".export__result-file");
    expect(file).toMatch(/border-radius:\s*var\(--radius-sm\)/);
    expect(file).toMatch(/background:\s*var\(--surface-muted\)/);
    expect(file).toMatch(/font-family:\s*var\(--font-body\)/);
    expect(file).toMatch(/overflow-wrap:\s*anywhere/);
    expect(ruleBody(COMPONENTS, ".export__result-text")).toMatch(
      /overflow-wrap:\s*anywhere/,
    );
  });

  it("оформляет стартовый экран в стиле карточек", () => {
    const start = ruleBody(COMPONENTS, ".open-from-bot");
    expect(start).toMatch(/border-radius:\s*var\(--radius-lg\)/);
    expect(start).toMatch(/background:\s*var\(--surface\)/);
    expect(start).toMatch(/box-shadow:\s*var\(--shadow-md\)/);
    expect(start).toMatch(/text-align:\s*center/);
    expect(start).toMatch(/overflow-wrap:\s*anywhere/);
    expect(ruleBody(COMPONENTS, ".open-from-bot__text")).toMatch(
      /line-height:\s*var\(--line-height\)/,
    );
  });

  it("переносит длинные подписи и держит зоны нажатия ≥44 px на всех экранах", () => {
    for (const selector of [
      ".drafts__status",
      ".drafts__stage",
      ".drafts__target",
      ".drafts__preview",
      ".drafts__full-text",
      ".drafts__option",
      ".edit__chapter",
      ".edit__hint",
      ".edit__panel-title",
      ".edit-sheet__scope-title",
      ".edit-sheet__scope-text",
      ".edit-preview__title",
      ".edit-preview__summary",
      ".edit-preview__meta",
      ".edit-preview__fragment-text",
      ".export__summary",
      ".export__legend",
      ".export__option-text",
      ".export__preview",
      ".export__preview-name",
      ".export__result",
      ".export__result-file",
      ".export__result-text",
      ".open-from-bot",
    ]) {
      expect(ruleBody(COMPONENTS, selector), selector).toMatch(
        /overflow-wrap:\s*anywhere/,
      );
    }

    for (const selector of [
      ".button",
      ".field__control",
      ".edit__tab",
      ".drafts__summary",
      ".drafts__option",
      ".export__option",
    ]) {
      expect(ruleBody(COMPONENTS, selector), selector).toMatch(
        /min-height:\s*var\(--tap-min\)/,
      );
    }
  });
});

describe("переходы, микро-анимации и reduced-motion", () => {
  it("плавно показывает экран, карточки и списки за ≤250 ms", () => {
    expect(EVENING_VARS["--motion-enter-y"]).toBeDefined();
    expect(EVENING_VARS["--motion-press-scale"]).toBeDefined();
    const baseDuration = EVENING_VARS["--transition-base"];
    expect(baseDuration).toMatch(/^\d+ms$/u);
    const durationMs = Number.parseInt(baseDuration ?? "", 10);
    expect(durationMs).toBeGreaterThan(0);
    expect(durationMs).toBeLessThanOrEqual(250);

    const css = stripComments(COMPONENTS);
    expect(css).toMatch(
      /@keyframes enter-up\s*\{\s*from\s*\{[^}]*opacity:\s*0;[^}]*transform:\s*translateY\(var\(--motion-enter-y\)\);[^}]*\}\s*to\s*\{[^}]*opacity:\s*1;[^}]*transform:\s*none;[^}]*\}/su,
    );
    expect(css).not.toMatch(/animation-delay\s*:/u);

    const entryRules = cssRules(COMPONENTS).filter((rule) =>
      /animation:\s*enter-up\b/u.test(rule.body),
    );
    const animatedSelectors = entryRules.flatMap(selectorsOf);
    for (const selector of [
      ".screen",
      ".card",
      ".book",
      ".chapter",
      ".drafts__card",
      ".state",
      ".books__list",
      ".chapters__list",
      ".drafts__list",
    ]) {
      expect(animatedSelectors, `нет появления для ${selector}`).toContain(
        selector,
      );
    }
    for (const rule of entryRules) {
      expect(rule.body).toMatch(
        /animation:\s*enter-up var\(--transition-base\) var\(--ease-standard\)/u,
      );
    }
  });

  it("добавляет отклик нажатия, переходы вкладок/полей/тостов и раскрытие details", () => {
    expect(ruleBody(COMPONENTS, ".button:active:not(:disabled)")).toMatch(
      /transform:\s*translateY\([^)]*\)\s*scale\(var\(--motion-press-scale\)\)/u,
    );
    expect(ruleBody(COMPONENTS, ".header__back:active")).toMatch(
      /transform:\s*translateY\([^)]*\)\s*scale\(var\(--motion-press-scale\)\)/u,
    );
    expect(
      ruleBody(COMPONENTS, ".dictation__tab:active:not(:disabled)"),
    ).toMatch(/transform:\s*scale\(var\(--motion-press-scale\)\)/u);
    expect(ruleBody(COMPONENTS, ".edit__tab:active:not(:disabled)")).toMatch(
      /transform:\s*scale\(var\(--motion-press-scale\)\)/u,
    );
    expect(ruleBody(COMPONENTS, ".drafts__summary:active")).toMatch(
      /transform:\s*scale\(var\(--motion-press-scale\)\)/u,
    );

    expect(ruleBody(COMPONENTS, ".dictation__tab")).toMatch(
      /transition:[\s\S]*transform/u,
    );
    expect(ruleBody(COMPONENTS, ".field__control")).toMatch(
      /transition:[\s\S]*color/u,
    );
    expect(ruleBody(COMPONENTS, ".toast")).toMatch(/transition:/u);
    expect(ruleBody(COMPONENTS, ".toast")).toMatch(
      /animation:\s*toast-in var\(--transition-base\)/u,
    );

    const css = stripComments(COMPONENTS);
    expect(css).toMatch(/@keyframes details-reveal\s*\{/u);
    const detailsSelectors = cssRules(COMPONENTS)
      .filter((rule) => /animation:\s*details-reveal\b/u.test(rule.body))
      .flatMap(selectorsOf);
    expect(detailsSelectors).toContain(".drafts__details[open] > :not(summary)");
    expect(detailsSelectors).toContain(".drafts__picker[open] > :not(summary)");
  });

  it("в prefers-reduced-motion отключает движение и масштаб, оставляя индикатор загрузки", () => {
    const globalStart = GLOBAL.indexOf("@media (prefers-reduced-motion: reduce)");
    expect(globalStart).toBeGreaterThan(-1);
    const globalReduced = stripComments(GLOBAL.slice(globalStart));
    expect(globalReduced).toMatch(/animation:\s*none\s*!important/u);
    expect(globalReduced).toMatch(/transition:\s*none\s*!important/u);
    expect(globalReduced).toMatch(/transform:\s*none\s*!important/u);

    const componentsStart = COMPONENTS.indexOf(
      "@media (prefers-reduced-motion: reduce)",
    );
    expect(componentsStart).toBeGreaterThan(-1);
    const componentsReduced = stripComments(COMPONENTS.slice(componentsStart));

    for (const selector of [
      ".button:active:not(:disabled)",
      ".header__back:active",
      ".tabs__tab:active:not(:disabled)",
      ".dictation__tab:active:not(:disabled)",
      ".edit__tab:active:not(:disabled)",
      ".search-field__clear:active:not(:disabled)",
      ".drafts__summary:active",
      ".export__option:active:not(:has(input:disabled))",
      ".sheet__close:active:not(:disabled)",
      ".app-layout__spine:active",
      ".tma-header__menu:active",
      ".lamp-toggle:active",
      ".binding-drawer__close:active",
    ]) {
      expect(componentsReduced, selector).toContain(selector);
    }
    expect(componentsReduced).toMatch(/transform:\s*none/u);

    for (const selector of [
      ".screen",
      ".app-layout__content > .screen",
      ".app-layout__content > .screen::after",
      ".card",
      ".book",
      ".book--active",
      ".chapter",
      ".chapter--active",
      ".drafts__card",
      ".state",
      ".books__list",
      ".chapters__list",
      ".drafts__list",
      ".toast",
      ".sheet__panel",
      ".sheet__backdrop",
      ".binding-drawer__panel",
      ".binding-drawer__backdrop",
      ".waveform__bar",
      ".loading__skeleton-line",
      ".button__spinner",
      ".drafts__details[open] > :not(summary)",
      ".drafts__picker[open] > :not(summary)",
    ]) {
      expect(componentsReduced, selector).toContain(selector);
    }
    expect(componentsReduced).toMatch(/animation:\s*none/u);
    expect(componentsReduced).toMatch(
      /\.button__spinner,\s*\.loading__skeleton-line\s*\{[^}]*animation:\s*none/su,
    );
    expect(componentsReduced).toMatch(
      /\.loading__skeleton-line\s*\{[^}]*background:\s*var\(--surface-muted\)/su,
    );

    // Понятный индикатор загрузки остаётся: статичные полосы и подпись.
    expect(COMPONENTS).toMatch(/\.loading__label\s*\{/u);
    expect(componentsReduced).not.toMatch(
      /\.loading__label\s*\{[^}]*display:\s*none/u,
    );
    expect(componentsReduced).not.toMatch(
      /\.loading__label\s*\{[^}]*opacity:\s*0\b/u,
    );
  });
});

describe("движение дизайн-системы", () => {
  it("переводит страницы, поднимает активную карточку и использует --motion-state", () => {
    const css = stripComments(COMPONENTS);
    expect(css).toMatch(
      /@keyframes pageTurnIn\s*\{[^}]*from\s*\{[^}]*opacity:\s*0;[^}]*transform:\s*translateX\(var\(--space-4\)\)[^}]*\}[^}]*to\s*\{[^}]*opacity:\s*1;[^}]*transform:\s*none/su,
    );
    expect(css).toMatch(
      /@keyframes pageTurnOut\s*\{[^}]*from\s*\{[^}]*opacity:\s*1;[^}]*transform:\s*none[^}]*\}[^}]*to\s*\{[^}]*opacity:\s*0;[^}]*transform:\s*translateX\(calc\(var\(--space-4\) \* -1\)\)/su,
    );
    expect(css).toMatch(
      /@keyframes bookRise\s*\{[^}]*from\s*\{[^}]*transform:\s*translateY\(var\(--space-2\)\)\s*scale\(var\(--motion-press-scale\)\)[^}]*\}[^}]*to\s*\{[^}]*transform:\s*none/su,
    );

    // Вход экрана и уход листа — живые правила: у уходящего листа есть
    // подложка `::after` с pageTurnOut, а не мёртвый класс `.screen--leaving`.
    expect(ruleBody(COMPONENTS, ".app-layout__content > .screen")).toMatch(
      /animation:\s*pageTurnIn var\(--motion-page-in\) var\(--ease-surface\)/u,
    );
    const pageTurnOutRule = ruleBody(
      COMPONENTS,
      ".app-layout__content > .screen::after",
    );
    expect(pageTurnOutRule).toMatch(/content:\s*""/u);
    expect(pageTurnOutRule).toMatch(/pointer-events:\s*none/u);
    expect(pageTurnOutRule).toMatch(
      /animation:\s*pageTurnOut var\(--motion-page-out\) var\(--ease-surface\)/u,
    );
    expect(css).not.toMatch(/\.screen--leaving\b/u);

    // Каскад: активная карточка получает bookRise после общей группы enter-up.
    expect(winningAnimation(["book", "book--active"])).toMatch(
      /animation:\s*bookRise var\(--motion-book-rise\) var\(--ease-surface\)/u,
    );
    expect(winningAnimation(["chapter", "chapter--active"])).toMatch(
      /animation:\s*bookRise var\(--motion-book-rise\) var\(--ease-surface\)/u,
    );
    expect(winningAnimation(["book"])).toMatch(
      /animation:\s*enter-up var\(--transition-base\)/u,
    );
    expect(winningAnimation(["chapter"])).toMatch(
      /animation:\s*enter-up var\(--transition-base\)/u,
    );

    // Смена состояний и отклик нажатия — 150 ms из --motion-state.
    for (const selector of [
      ".button",
      ".field__control",
      ".header__back",
      ".tabs__tab",
      ".dictation__tab",
      ".edit__tab",
      ".drafts__summary",
      ".search-field__clear",
      ".chapter-view__paragraph",
    ]) {
      expect(ruleBody(COMPONENTS, selector), `${selector}: transition`).toMatch(
        /transition:[\s\S]*var\(--motion-state\)/u,
      );
    }

    // Появление меню — 220 ms из --motion-surface (шторка проверяется в
    // «оформляет шторку...», меню-переплёт — в BindingDrawer.test.tsx).
    expect(ruleBody(COMPONENTS, ".binding-drawer__backdrop")).toMatch(
      /animation:\s*backdrop-in var\(--motion-surface\) var\(--ease-surface\)/u,
    );

    // Только CSS: без JS-задержек и скрытия контента во время эффектов.
    expect(css).not.toMatch(/animation-delay\s*:/u);
    expect(css).not.toMatch(/visibility:\s*hidden/u);
    expect(css).not.toMatch(/@import|url\(|https?:/iu);
  });

  it("не перекрывает экран подложкой перехода, когда анимация отключена", () => {
    const pageSheet = ".app-layout__content > .screen::after";

    // reduced-motion выключает pageTurnOut: в components.css подложка стоит в
    // группе с `animation: none`, а global.css гасит анимации универсально.
    const componentsReducedStart = COMPONENTS.indexOf(
      "@media (prefers-reduced-motion: reduce)",
    );
    expect(componentsReducedStart).toBeGreaterThan(-1);
    const reducedRules = cssRules(COMPONENTS.slice(componentsReducedStart));
    expect(
      reducedRules.some(
        (rule) =>
          selectorsOf(rule).includes(pageSheet) &&
          /animation:\s*none/u.test(rule.body),
      ),
      "components.css: reduced-motion должен отключать анимацию подложки",
    ).toBe(true);
    const globalReducedStart = GLOBAL.indexOf(
      "@media (prefers-reduced-motion: reduce)",
    );
    expect(globalReducedStart).toBeGreaterThan(-1);
    expect(stripComments(GLOBAL.slice(globalReducedStart))).toMatch(
      /\*\s*,\s*\*\s*::before\s*,\s*\*\s*::after\s*\{[^}]*animation:\s*none\s*!important/su,
    );

    // Без анимации видимость подложки задают только базовые правила: при
    // непрозрачном фоне `--bg` она прозрачна (`opacity: 0`), поэтому содержимое
    // `.screen` не остаётся закрытым пустым фоном.
    const baseRules = cssRules(COMPONENTS_BASE).filter((rule) =>
      selectorsOf(rule).includes(pageSheet),
    );
    expect(baseRules.length).toBeGreaterThan(0);
    expect(ruleBody(COMPONENTS_BASE, pageSheet)).toMatch(
      /background:\s*var\(--bg\)/u,
    );
    const baseOpacities = baseRules.flatMap((rule) =>
      [...rule.body.matchAll(/opacity\s*:\s*([^;]+);/gu)].map((match) =>
        match[1]?.trim(),
      ),
    );
    expect(baseOpacities).toEqual(["0"]);
    // И reduced-motion не поднимает прозрачность подложки обратно.
    expect(
      reducedRules
        .filter((rule) => selectorsOf(rule).includes(pageSheet))
        .map((rule) => rule.body)
        .join("\n"),
    ).not.toMatch(/opacity\s*:/u);
  });
});

describe("доступность и мобильные контракты 320–430 px", () => {
  it("держит фокусное кольцо контрастным на поверхностях обеих мод", () => {
    for (const theme of THEMES) {
      expect(theme.vars["--focus-ring"]).toContain(
        theme.vars["--accent"] ?? "",
      );
      expect(theme.vars["--focus-ring-offset"]).toBeDefined();
      expect(theme.vars["--focus-ring-shadow"]).toBeDefined();
      for (const surface of ["--bg", "--surface", "--surface-elevated"]) {
        const ratio = contrastRatio(
          theme.vars["--accent"] ?? "",
          theme.vars[surface] ?? "",
          theme.vars["--surface"],
        );
        expect(
          ratio,
          `${theme.name}: фокусное кольцо на ${surface} = ${ratio.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it("даёт видимый фокус всем интерактивным элементам и шторкам в обеих модах", () => {
    for (const selector of [
      ".button:focus-visible",
      ".field__control:focus-visible",
      ".header__back:focus-visible",
      ".sheet__close:focus-visible",
      ".sheet__panel:focus-visible",
      ".tabs__tab:focus-visible",
      ".search-field__input:focus-visible",
      ".search-field__clear:focus-visible",
      ".dictation__tab:focus-visible",
      ".edit__tab:focus-visible",
      ".drafts__summary:focus-visible",
      ".drafts__option:focus-within",
      ".export__option:focus-within",
      ".chapter-view__paragraph:focus-visible",
      ".chapter-view__all:focus-visible",
      ".app-layout__spine:focus-visible",
      ".tma-header__menu:focus-visible",
      ".lamp-toggle:focus-visible",
      ".binding-drawer__panel:focus-visible",
      ".binding-drawer__close:focus-visible",
      ".binding-drawer__link:focus-visible",
    ]) {
      expect(ruleBody(COMPONENTS, selector), selector).toMatch(
        /outline:\s*var\(--focus-ring\)/,
      );
    }
    expect(ruleBody(COMPONENTS, ".binding-drawer__link:focus-visible")).toMatch(
      /box-shadow:\s*var\(--focus-ring-shadow\)/,
    );
  });

  it("держит зоны интерактивных элементов и кнопок закрытия ≥44×44 px", () => {
    for (const selector of [
      ".button",
      ".header__back",
      ".toast__close",
      ".sheet__close",
      ".search-field__clear",
      ".drafts__summary",
      ".drafts__option",
      ".export__option",
      ".binding-drawer__close",
      ".binding-drawer__link",
      ".app-layout__spine",
      ".tma-header__menu",
      ".lamp-toggle",
      ".chapter-view__all",
      ".chapter-view__paragraph",
    ]) {
      const body = ruleBody(COMPONENTS, selector);
      expect(body, `${selector}: min-width`).toMatch(
        /min-width:\s*var\(--tap-min\)/,
      );
      expect(body, `${selector}: min-height`).toMatch(
        /min-height:\s*var\(--tap-min\)/,
      );
    }
    for (const selector of [
      ".field__control",
      ".search-field__input",
      ".tabs__tab",
      ".dictation__tab",
      ".edit__tab",
    ]) {
      const body = ruleBody(COMPONENTS, selector);
      expect(body, `${selector}: min-height`).toMatch(
        /min-height:\s*var\(--tap-min\)/,
      );
      expect(body, `${selector}: ширина не обнуляется`).toMatch(
        /min-width:\s*(?:var\(--tap-min\)|0)/,
      );
    }
  });

  it("не допускает горизонтального переполнения и обрезанных подписей на 320–430 px", () => {
    const css = stripComments(COMPONENTS);
    expect(css).not.toMatch(/text-overflow\s*:/u);
    expect(css).not.toMatch(/white-space:\s*nowrap/u);

    for (const selector of [
      ".screen__body",
      ".screen > *",
      ".header",
      ".header__titles",
      ".header__action",
      ".book",
      ".book__head",
      ".book__title",
      ".chapter",
      ".chapter__head",
      ".chapter__title",
      ".chapter-view",
      ".chapter-view__head",
      ".toc",
      ".toc__book-head",
      ".toc__book-main",
      ".toc__form",
      ".dictation__panel",
      ".dictation__recorder",
      ".edit__panel",
      ".edit-preview",
      ".edit-preview__fragment",
      ".export",
      ".export__group",
      ".drafts",
      ".drafts__card",
      ".drafts__head",
      ".drafts__title-row",
      ".drafts__sheet",
      ".sheet__header",
      ".sheet__title",
      ".sheet__content",
      ".toast__message",
      ".binding-drawer__header",
      ".binding-drawer__title",
      ".binding-drawer__label",
    ]) {
      expect(ruleBody(COMPONENTS, selector), `${selector}: min-width`).toMatch(
        /min-width:\s*0/,
      );
    }

    for (const selector of [
      ".book__actions",
      ".chapter__actions",
      ".chapter-view__top",
      ".chapter-view__actions",
      ".dictation__actions",
      ".drafts__actions",
      ".drafts__head",
      ".drafts__title-row",
      ".drafts__variants",
      ".drafts__rename-actions",
      ".drafts__sheet-actions",
      ".inline-confirm__actions",
      ".toc__book-head",
      ".toc__form-actions",
      ".edit-preview__actions",
    ]) {
      expect(ruleBody(COMPONENTS, selector), `${selector}: flex-wrap`).toMatch(
        /flex-wrap:\s*wrap/,
      );
    }

    for (const selector of [
      ".header__title",
      ".header__subtitle",
      ".header__action > .button",
      ".book__badge",
      ".book__title",
      ".chapter__badge",
      ".chapter__title",
      ".chapter__meta",
      ".chapters__total",
      ".chapter-view__title",
      ".dictation__progress-label",
      ".dictation__result-meta",
      ".drafts__searching",
      ".drafts__title",
      ".drafts__sheet-title",
      ".binding-drawer__title",
      ".binding-drawer__label",
      ".lamp-toggle__label",
      ".sheet__title",
      ".field__control",
    ]) {
      expect(
        ruleBody(COMPONENTS, selector),
        `${selector}: overflow-wrap`,
      ).toMatch(/overflow-wrap:\s*anywhere/);
    }

    // Safe-area учитывается у экранов, шапок, шторки и меню.
    for (const selector of [
      ".screen",
      ".binding-drawer__panel",
    ]) {
      const body = ruleBody(COMPONENTS, selector);
      for (const edge of ["top", "bottom", "left", "right"]) {
        expect(body, `${selector}: safe-${edge}`).toContain(
          `var(--safe-${edge})`,
        );
      }
    }
    for (const selector of [".tma-header", ".sheet__header"]) {
      const body = ruleBody(COMPONENTS, selector);
      for (const edge of ["top", "left", "right"]) {
        expect(body, `${selector}: safe-${edge}`).toContain(
          `var(--safe-${edge})`,
        );
      }
    }
    const sheetContent = ruleBody(COMPONENTS, ".sheet__content");
    for (const edge of ["bottom", "left", "right"]) {
      expect(sheetContent, `sheet__content: safe-${edge}`).toContain(
        `var(--safe-${edge})`,
      );
    }
  });
});

describe("index.html", () => {
  it("русский язык, viewport-fit=cover и нет Telegram SDK", () => {
    expect(INDEX_HTML).toContain('lang="ru"');
    expect(INDEX_HTML).toContain("viewport-fit=cover");
    expect(INDEX_HTML).not.toContain("telegram.org");
    expect(INDEX_HTML).not.toContain("telegram-web-app");
    expect(INDEX_HTML).toContain('<div id="root"></div>');
  });
});
