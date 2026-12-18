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
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`, "u").exec(
    stripComments(css),
  );
  if (!match?.[1]) {
    throw new Error(`В tokens.css нет блока ${selector}`);
  }
  return match[1];
};

const LIGHT_VARS = parseVars(themeBlock(TOKENS, ":root"));
const DARK_VARS = parseVars(themeBlock(TOKENS, ':root[data-theme="dark"]'));
const THEMES: ReadonlyArray<{
  name: string;
  vars: Record<string, string>;
}> = [
  { name: "light", vars: LIGHT_VARS },
  { name: "dark", vars: DARK_VARS },
];

const hexToRgb = (hex: string): [number, number, number] => {
  const value = hex.trim().replace(/^#/u, "");
  const full =
    value.length === 3
      ? [...value].map((char) => char + char).join("")
      : value;
  if (!/^[0-9a-f]{6}$/iu.test(full)) {
    throw new Error(`Ожидался hex-цвет, получено: ${hex}`);
  }
  return [
    Number.parseInt(full.slice(0, 2), 16),
    Number.parseInt(full.slice(2, 4), 16),
    Number.parseInt(full.slice(4, 6), 16),
  ];
};

const luminance = (hex: string): number => {
  const channel = (value: number): number => {
    const normalized = value / 255;
    return normalized <= 0.03928
      ? normalized / 12.92
      : ((normalized + 0.055) / 1.055) ** 2.4;
  };
  const [r, g, b] = hexToRgb(hex);
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
};

const contrastRatio = (foreground: string, background: string): number => {
  const first = luminance(foreground);
  const second = luminance(background);
  const [high, low] =
    first >= second ? [first, second] : [second, first];
  return (high + 0.05) / (low + 0.05);
};

describe("дизайн-токены", () => {
  it("содержит палитру light/dark", () => {
    for (const token of [
      "--bg:",
      "--surface:",
      "--text:",
      "--muted:",
      "--accent:",
      "--danger:",
    ]) {
      expect(TOKENS).toContain(token);
    }
    expect(TOKENS).toMatch(/:root\[data-theme="dark"\]/);
    expect(TOKENS).toMatch(/:root\[data-theme="light"\]/);
    expect(TOKENS).toContain("color-scheme: dark");
    expect(TOKENS).toContain("color-scheme: light");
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

  it("сохраняет обязательные токены и задаёт палитру обеих тем", () => {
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
    for (const token of required) {
      expect(LIGHT_VARS[token], `нет обязательного токена ${token}`).toBeDefined();
    }
    expect(LIGHT_VARS["--tap-min"]).toBe("44px");
    expect(LIGHT_VARS["--content-min"]).toBe("320px");
    expect(LIGHT_VARS["--content-max"]).toBe("430px");

    const palette = [
      "--bg",
      "--bg-gradient",
      "--surface",
      "--surface-elevated",
      "--surface-muted",
      "--text",
      "--muted",
      "--border",
      "--border-strong",
      "--accent",
      "--accent-text",
      "--accent-soft",
      "--danger",
      "--danger-soft",
      "--success",
      "--success-soft",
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

    expect(DARK_VARS["--bg"]).not.toBe(LIGHT_VARS["--bg"]);
    expect(DARK_VARS["--surface"]).not.toBe(LIGHT_VARS["--surface"]);
    expect(DARK_VARS["--text"]).not.toBe(LIGHT_VARS["--text"]);
    expect(DARK_VARS["--accent"]).not.toBe(LIGHT_VARS["--accent"]);
    expect(DARK_VARS["--bg-gradient"]).not.toBe(LIGHT_VARS["--bg-gradient"]);
  });

  it("добавляет токены нового стиля и использует их в базовых стилях", () => {
    const newTokens = [
      "--accent-soft",
      "--danger-soft",
      "--success-soft",
      "--surface-elevated",
      "--border-strong",
      "--bg-gradient",
      "--shadow-sm",
      "--shadow-md",
      "--shadow-lg",
      "--radius-lg",
      "--radius-pill",
      "--font-size-xs",
      "--font-weight-regular",
      "--font-weight-medium",
      "--font-weight-semibold",
      "--font-weight-bold",
      "--line-height-tight",
      "--focus-ring",
      "--focus-ring-offset",
      "--transition-fast",
      "--transition-base",
      "--ease-standard",
    ];
    for (const token of newTokens) {
      expect(LIGHT_VARS[token], `нет нового токена ${token}`).toBeDefined();
    }

    for (const token of [
      "--bg-gradient",
      "--border-strong",
      "--accent-soft",
      "--focus-ring",
      "--focus-ring-offset",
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

  it("держит контраст ключевых пар в обеих темах", () => {
    const pairs: ReadonlyArray<readonly [string, string, number]> = [
      ["--text", "--bg", 4.5],
      ["--text", "--surface", 4.5],
      ["--text", "--surface-muted", 4.5],
      ["--muted", "--bg", 4.5],
      ["--muted", "--surface", 4.5],
      ["--muted", "--surface-muted", 4.5],
      ["--accent", "--bg", 4.5],
      ["--accent", "--surface", 4.5],
      ["--accent-text", "--accent", 3],
      ["--danger", "--surface", 3],
      ["--success", "--surface", 3],
    ];
    for (const theme of THEMES) {
      for (const [foreground, background, minimum] of pairs) {
        const fg = theme.vars[foreground];
        const bg = theme.vars[background];
        expect(fg, `${theme.name}: нет ${foreground}`).toBeDefined();
        expect(bg, `${theme.name}: нет ${background}`).toBeDefined();
        const ratio = contrastRatio(fg ?? "", bg ?? "");
        expect(
          ratio,
          `${theme.name}: ${foreground} на ${background} = ${ratio.toFixed(2)}:1`,
        ).toBeGreaterThanOrEqual(minimum);
      }
    }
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

  it("добавляет prefers-reduced-motion, отключающий анимации и переходы", () => {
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

describe("index.html", () => {
  it("русский язык, viewport-fit=cover и нет Telegram SDK", () => {
    expect(INDEX_HTML).toContain('lang="ru"');
    expect(INDEX_HTML).toContain("viewport-fit=cover");
    expect(INDEX_HTML).not.toContain("telegram.org");
    expect(INDEX_HTML).not.toContain("telegram-web-app");
    expect(INDEX_HTML).toContain('<div id="root"></div>');
  });
});
