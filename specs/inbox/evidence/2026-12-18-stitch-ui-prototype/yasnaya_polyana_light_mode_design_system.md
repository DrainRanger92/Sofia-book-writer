---
name: "Yasnaya Polyana & Lamp (Dual Mode)"
description: "Warm literary design system with two user-toggled modes: Evening Lamp & Paper (deep walnut desk with soft warm-yellow lamp pool on active elements) and Yasnaya Polyana Daylight (sunlit cream paper, charcoal-sepia ink, and terracotta accents)."
---

## Overview

Yasnaya Polyana & Lamp pairs a calm daylight notebook mode (`#F7F3EB` sunlit cream paper) with an **Evening Lamp** mode (`#1E1915` warm walnut desk) where a soft warm-yellow desk-lamp beam (`lamp-theme.css` via `#lamp-stage[data-lamp="evening"]`) illuminates the active book, chapter text, active draft, or recording controls while inactive cards recede into soft half-shadow.

## Colors

- **Daylight Mode (Lamp Off):** `#F7F3EB` sunlit paper ground, `#FFFDF9` cards/sheets, `#EFE9DD` inset panels, `#221E1A` ink, `#6B6258` secondary ink, `#DFD6C7` hairlines, `#8C3B2B` terracotta primary.
- **Evening Lamp Mode (Lamp On):** `#1E1915` deep walnut desk, `#25201B` shaded inactive cards (`#362E26` border, `#F5EFE6` / `#A69B8E` ink), `#30281E` warm-lit active paper (`#3E3326` inset surfaces, `rgba(235, 200, 108, 0.38)` border) with a breathing soft warm-yellow lamp pool (`rgba(248, 218, 130, 0.20)`), `#FBF4EA` / `#C8B9A6` lit ink, `#F2D27A` active badge ink, and `#EED078` warm-yellow lamp highlights.
- **Primary & Primary Soft:** `#8C3B2B` terracotta for primary buttons, active borders, and links; `#F4E4DE` soft blush-terracotta for active pills in daylight (and `rgba(235, 200, 108, 0.14)` warm-yellow pill in evening lamp mode).
- **Secondary & Tertiary:** `#4A6150` forest sage for secondary accents and `#B8863B` antique gold for warm highlights.
- **Background & Surfaces (Base Tokens):** `#F7F3EB` sunlit paper background, `#FFFDF9` cards/sheets, `#EFE9DD` input fields and inset panels.
- **Ink & Line (Base Tokens):** `#221E1A` charcoal-sepia primary text, `#6B6258` warm umber secondary text, `#DFD6C7` delicate book-edge hairlines.
- **Semantic Status:** `#2E6B45` success (`#6EC48C` in evening mode), `#B87D14` warning, `#B33A3A` danger/destructive actions (`#F28B82` in evening mode).

```yaml
colors:
  primary: "#8C3B2B"
  on-primary: "#FFFDF9"
  primary-soft: "#F4E4DE"
  on-primary-soft: "#4E1E15"
  secondary: "#4A6150"
  on-secondary: "#FFFDF9"
  tertiary: "#B8863B"
  on-tertiary: "#221A0B"
  background: "#F7F3EB"
  surface: "#FFFDF9"
  surface-2: "#EFE9DD"
  ink: "#221E1A"
  ink-2: "#6B6258"
  line: "#DFD6C7"
  inverse: "#221E1A"
  on-inverse: "#F7F3EB"
  success: "#2E6B45"
  on-success: "#FFFDF9"
  warning: "#B87D14"
  on-warning: "#232222"
  danger: "#B33A3A"
  on-danger: "#FFFDF9"
```

## Typography

**Lora** brings literary warmth and full Cyrillic editorial character to chapter titles, app bar branding, and numeric timers, while **Manrope** keeps body prose, form labels, and button controls crisp and effortless to scan on mobile screens.

```yaml
typography:
  display-lg:
    fontFamily: "Lora"
    fontSize: 36px
    fontWeight: 700
    lineHeight: 44px
    letterSpacing: -0.5px
  display-lg-mobile:
    fontFamily: "Lora"
    fontSize: 28px
    fontWeight: 700
    lineHeight: 34px
    letterSpacing: -0.25px
  headline-lg:
    fontFamily: "Lora"
    fontSize: 24px
    fontWeight: 700
    lineHeight: 30px
    letterSpacing: -0.25px
  headline-md:
    fontFamily: "Lora"
    fontSize: 20px
    fontWeight: 700
    lineHeight: 26px
    letterSpacing: -0.15px
  title-lg:
    fontFamily: "Manrope"
    fontSize: 18px
    fontWeight: 700
    lineHeight: 24px
    letterSpacing: 0px
  title-md:
    fontFamily: "Manrope"
    fontSize: 16px
    fontWeight: 600
    lineHeight: 22px
    letterSpacing: 0px
  body-lg:
    fontFamily: "Manrope"
    fontSize: 16px
    fontWeight: 400
    lineHeight: 24px
    letterSpacing: 0px
  body-md:
    fontFamily: "Manrope"
    fontSize: 14px
    fontWeight: 400
    lineHeight: 20px
    letterSpacing: 0px
  label-lg:
    fontFamily: "Manrope"
    fontSize: 14px
    fontWeight: 600
    lineHeight: 18px
    letterSpacing: 0.1px
  label-md:
    fontFamily: "Manrope"
    fontSize: 12px
    fontWeight: 600
    lineHeight: 16px
    letterSpacing: 0.2px
  label-sm:
    fontFamily: "Manrope"
    fontSize: 12px
    fontWeight: 700
    lineHeight: 14px
    letterSpacing: 0.4px
```

## Layout & Spacing

Mobile-first single-column fluid layout (`390px` target width) with generous `16px` page margins and a strict `4px`/`8px` spacing rhythm. Cards are separated by `16px` vertical gaps, while internal card elements use `12px`–`16px` gaps.

```yaml
spacing:
  xs: 4px
  sm: 8px
  md: 12px
  lg: 16px
  xl: 20px
  2xl: 24px
  3xl: 32px
```

## Elevation & Depth

Tonal paper layering (`#F7F3EB` -> `#FFFDF9` -> `#EFE9DD`) paired with delicate `1px` `#DFD6C7` hairline borders. Active or selected cards use a warm `#8C3B2B` terracotta border highlight rather than heavy drop shadows.

## Shapes

Soft, book-inspired corners: `20px` (`lg`) for cards, `14px` (`md`) for inputs and secondary buttons, and `9999px` (`full`) for primary pill buttons, status badges, and segmented tab controls.

```yaml
rounded:
  sm: 8px
  DEFAULT: 12px
  md: 14px
  lg: 20px
  xl: 24px
  full: 9999px
```

## Motion & Micro-interaction

Snappy, understated feedback on button presses and tab switches (`150ms`), with smooth deceleration for panel transitions (`220ms`), 3D page turns (`pageTurnOut` `220ms` / `pageTurnIn` `280ms`), active-book lift (`bookRise` `320ms`), and live voice-recording waveform (`wavePulse` `720ms`). All keyframe animations and transitions must disable cleanly under `@media (prefers-reduced-motion: reduce)`.

```yaml
motion:
  state-change:
    duration: 150ms
    delay: 0ms
    timingFunction: ease-out
  surface-enter:
    duration: 220ms
    delay: 0ms
    timingFunction: cubic-bezier(0.2, 0, 0, 1)
```

## Voice & Content Strategy

Warm, calm, and clear Russian interface copy. Actions use concise verb phrases (`Диктовать`, `Правка`, `Добавить главу`, `Новая книга`, `Начать запись`, `Отправить файл в чат`), status badges use calm sentence-case labels (`Активная`, `В очереди · форматируется`, `Готово: выберите вариант`), and counts or timers use tabular numerals (`00:00`, `Позиция 1 · 30 слов`, `3 черновика`).

## Components

Component implementations live as individual HTML sticker sheet files in
`components/`. Each file contains the canonical, styled HTML components with
`<!-- COMPONENT: name -->` comment markers. Read each file before use.

- **Button** → `@components/button.html` — `button-primary`, `button-icon`, `button-with-icon`
- **Card** → `@components/card.html` — `card-elevated`, `card-action`, `card-interactive`, `card-interactive-2`
- **Input Field** → `@components/input-field.html` — `input-field-text`, `input-field-icon`
- **Radio** → `@components/radio.html` — `radio-standard`
- **Tabs** → `@components/tabs.html` — `tabs-horizontal`, `tabs-with-icon`
