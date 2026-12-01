# Interface design

WealthCortex follows the conventions of modern product software such as Linear, Vercel
and Slack: neutral surfaces, one accent, compact density, icons in navigation, keyboard
access to everything, and both light and dark themes. This document is the reference for
anyone building or restyling a screen. `web/README.md` documents the components and has
the recipes for restyling a screen; the page at `/styleguide` in the running app shows
every component live, in both themes.

## Principles
1. **Quiet chrome, loud data.** Surfaces are neutral greys. Colour is reserved for the
   accent (interactive focus and selection), for gain and loss, and for status.
2. **Dense but breathable.** 13px interface text, 32px controls, 36px table rows, with
   consistent 4px-grid spacing. No oversized hero type inside the app.
3. **Everything is reachable from the keyboard.** Command menu on Cmd/Ctrl+K, `/` to
   search, visible focus rings, Escape closes.
4. **Containers show structure.** Related content sits in bordered, rounded containers
   (cards, table frames, form sections). No drop shadows on resting surfaces; shadows are
   for things that float (menus, popovers, dialogs, toasts).
5. **States are designed.** Loading uses skeletons shaped like the content. Empty states
   have an icon, a sentence and one action. Errors say what happened and how to fix it.
6. **Light and dark are equals.** Every colour comes from a token that has both values.

## Tokens (`web/src/ui/tokens.css`)

Tokens are CSS custom properties without a prefix (`--bg`, `--text`, `--space-4`). Light
values sit on `:root`; dark values under `[data-theme="dark"]`, and again under
`prefers-color-scheme: dark` for the moment before the theme script has run. `data-theme`
is always set on `<html>` to the resolved theme (an inline script in `index.html` does it
before first paint); it also works on any element, which renders that subtree in the other
theme. The user's choice (system, light, dark) is kept in `localStorage` under `wc_theme`
and read through `useTheme()` in `web/src/lib/theme.jsx`.

Type
- Sans: Geist Variable, fallback Inter, system-ui. Mono: Geist Mono Variable (codes, ids,
  ISINs, keyboard hints). Numbers use `font-variant-numeric: tabular-nums`.
- Scale: 11 (meta), 12 (table header, badge, help), 13 (base), 14 (emphasis, dialog body),
  16 (section title), 20 (page title), 28 (headline metric). Weights 400, 500, 600.
- Letter spacing -0.01em on 16px and above. Sentence case everywhere. No all-caps.
- Named `--fs-11`, `--fs-12`, `--fs-13`, `--fs-14`, `--fs-16`, `--fs-20`, `--fs-28`. Card
  and section titles are 14/600; 16/600 is the dialog title; metric values are 20/600 and
  28 is kept for a single headline figure (`MetricCard size="lg"`).

Colour, light / dark
| Token | Light | Dark | Use |
|---|---|---|---|
| `--bg` | #FFFFFF | #0A0A0A | page |
| `--bg-subtle` | #FAFAFA | #111111 | sidebar, table header, hover |
| `--bg-muted` | #F2F2F2 | #1A1A1A | pressed, selected row, skeleton |
| `--surface` | #FFFFFF | #111111 | cards, inputs |
| `--surface-raised` | #FFFFFF | #1A1A1A | menus, popovers, dialogs |
| `--border` | #EAEAEA | #262626 | default hairline |
| `--border-strong` | #D4D4D4 | #3A3A3A | inputs, hovered borders |
| `--text` | #171717 | #EDEDED | primary text |
| `--text-secondary` | #666666 | #A1A1A1 | labels, descriptions |
| `--text-tertiary` | #8F8F8F | #7A7A7A | placeholders, meta |
| `--accent` | #5B5BD6 | #7C7CFF | focus ring, links, active nav, selection |
| `--accent-subtle` | #EEEEFF | #1E1E3A | selected backgrounds |
| `--primary` | #171717 | #EDEDED | primary button background |
| `--primary-text` | #FFFFFF | #0A0A0A | primary button text |
| `--positive` | #18794E | #3DD68C | gains, success |
| `--positive-subtle` | #E9F6EE | #10291D | |
| `--negative` | #CD2B31 | #FF6369 | losses, errors, destructive |
| `--negative-subtle` | #FDECEC | #3B1219 | |
| `--warning` | #AD5700 | #FFB224 | pending, needs attention |
| `--warning-subtle` | #FFF4D5 | #341C00 | |
| `--info` | #0B68CB | #52A9FF | informational |
| `--info-subtle` | #E6F4FE | #0F2B46 | |

Supporting tokens derived from the ones above:

| Token | Light | Dark | Use |
|---|---|---|---|
| `--accent-hover` | #4A4AC4 | #9A9AFF | hovered links |
| `--accent-ring` | accent at 20% | accent at 28% | the 3px input focus ring |
| `--primary-hover` | #383838 | #FFFFFF | hovered primary button |
| `--negative-solid` / `-hover` / `-text` | #CD2B31 / #B3222A / #FFFFFF | #E5484D / #F2555A / #FFFFFF | the solid destructive button in confirm dialogs |
| `--negative-ring` | negative at 20% | negative at 28% | focus ring of an invalid input |
| `--inverse`, `--inverse-text`, `--inverse-text-secondary` | #171717, #F5F5F5, #A1A1A1 | #EDEDED, #171717, #666666 | toasts and tooltips |
| `--inverse-positive` / `-negative` / `-info` | the dark theme's values | the light theme's values | status icons on the inverted surface |
| `--overlay` | black at 40% | black at 60% | behind dialogs and the drawer |
| `--float-border` | transparent | `--border-strong` | the 1px border floating surfaces get in the dark theme |

`--text-tertiary` on white is 3.2:1, below WCAG AA for text. It is for placeholders,
decorative icons, axis ticks and the like; anything a user has to read (labels, hints,
group headings, dates) uses `--text-secondary` or `--text`.

Chart series, in order: accent, #12A594 (teal), #E5484D (red), #F5A524 (amber),
#8E4EC6 (purple), #3E9BEC (blue), #8F8F8F (grey). Benchmarks are always the grey series,
dashed. They are the tokens `--chart-1` … `--chart-7`. In the dark theme the series are
lifted for contrast on the dark surface: accent, #0AC5B3, #FF6369, #FFB224, #BF7AF0,
#52A9FF, #7A7A7A. Gain and loss in a chart use `--positive` and `--negative`; two series
that are not a gain and a loss (capital in and out) use series colours (teal and red).

Shape and depth
- Radius: 4 (badges, checkboxes), 6 (controls), 8 (cards, table frames, menus), 12 (dialogs).
  Status badges and the top bar pills are fully round.
- Space: a 4px step, `--space-1` (4) to `--space-12` (48). Sizes: controls 32 and 28, table
  rows 36 (30 compact, header 34), top bar 48, sidebar 240 / 52, page padding 24 (16 under
  720px), forms and reading pages 960.
- Shadows: `--shadow-menu` (0 4px 16px rgb(0 0 0 / .08), 0 0 0 1px rgb(0 0 0 / .06)),
  `--shadow-dialog` (0 16px 48px rgb(0 0 0 / .16)). Dark theme uses a 1px border instead
  of the ring.
- Motion: 120ms ease-out for hover and focus, 160ms for menus and dialogs. Off under
  `prefers-reduced-motion`.
- Focus: 2px ring in `--accent` with 2px offset; inputs get a 3px accent ring at 20% alpha.
- Scrollbars are thin and take `--border-strong`; text selection is the accent at 28%.

The first version's `--wc-*` token names remain as aliases at the foot of `tokens.css` so
that module CSS not yet restyled keeps rendering in both themes. They are listed, with
their replacements, in `web/README.md`; new code does not use them.

## Layout

```
┌────────────┬──────────────────────────────────────────────────────────┐
│ Workspace  │ Breadcrumbs               [Coverage ▾] [As of ▾]  ✓  🔔  ◐ │ 48px top bar
│ ⌕ Search ⌘K├──────────────────────────────────────────────────────────┤
│            │ Page title                                   [Actions]   │
│ ▸ Overview │ Description                                              │
│   Home     │ ───── tabs ─────                                         │
│   Approvals│ ┌ filters ──────────────────────────────────────────┐    │
│ ▸ Clients  │ │ table / cards / form sections                     │    │
│ …          │ └───────────────────────────────────────────────────┘    │
│ ◯ User  ⌄  │                                                          │
└────────────┴──────────────────────────────────────────────────────────┘
 240px sidebar, collapses to a 52px icon rail; a drawer under 900px.
```

- **Sidebar** (`--bg-subtle`): firm name with a coloured initial tile; a search button
  that opens the command menu; nav groups with a 16px icon per link, 28px rows, 6px
  radius; the active link has `--bg-muted` and primary text; groups collapse and remember
  it; Reference and Administration start collapsed; user row at the bottom (avatar, name,
  role) opening a menu with Change password, Theme (System, Light, Dark), Style guide for
  administrators, and Sign out. The header is 48px so it lines up with the top bar. Group
  headings are 12/500 in secondary text, sentence case. A collapsed group that holds the
  current page still shows that one link. The icon of each link is chosen by path in
  `web/src/shell/navIcons.js`, with the group's icon as the fallback.
- **Icon rail**: `[` or the toggle in the header collapses the sidebar to 52px (remembered).
  Links show as 32px icon buttons with a tooltip to the right; a collapsed group is one
  button with its group icon that opens a menu of its links.
- **Top bar**: breadcrumbs (group, navigation link, then the page's own title); coverage
  and as-of as compact pill buttons that open popovers; approvals shortcut with the count
  of pending items; a bell with the count of open alerts; a theme switch that toggles light
  and dark (System is in the user menu). Search and the user menu live in the sidebar, not
  here. A pill that is narrowed (a coverage other than the whole firm, a date other than
  the latest) takes the accent tint so that it is noticed. Counts are a small accent badge
  on the icon and are simply absent when their endpoint does not answer.
- **Command menu**: Cmd/Ctrl+K, `/`, or the sidebar's Search button. One input over
  grouped results: Recent (when the input is empty), Pages (every navigation link, fuzzy
  matched, with its icon and group), Actions, Clients and Securities (searched on the
  server from two letters). Up/Down move, Enter opens, Cmd/Ctrl+Enter runs the secondary
  action (set an account as the coverage), Escape closes. 640px wide, 12vh from the top.
- **Page**: 24px padding, title 20/600, one-line description in secondary text, actions on
  the right (one primary at most, placed last). Content width is fluid; forms and reading
  pages cap at 960px. The page scrolls inside the main area; the sidebar and top bar stay.
- **Narrow screens**: under 900px the sidebar is a drawer opened from the top bar; under
  640px the breadcrumbs show only the last crumb, and under 480px they give way to the pills.
- **Sign-in**: one centred 380px card (the mark, "Sign in to WealthCortex", login,
  password, a full-width primary button, errors in a banner) on `--bg-subtle` with a faint
  24px dot grid that fades towards the edges.

## Components and patterns

- **Buttons**: primary (near-black / near-white), secondary (surface with border), ghost
  (no border, hover background), danger (red text on hover-red background; solid red only
  in confirm dialogs). Heights 32 and 28. Icon-only buttons are square with a tooltip.
  Label 13/500 (12 in the small size); a leading 16px icon (14 small) at 80% opacity. A
  busy button swaps its icon for a spinner and keeps its label. Disabled is 50% opacity.
- **Inputs**: 32px, `--surface`, `--border-strong`, 6px radius, placeholder tertiary.
  Labels 13/500 above the control, help 12 secondary below, error 12 negative below with
  a red border. Selects use the same frame with a chevron. Segmented control for 2 to 5
  exclusive choices. Search inputs have a leading icon and a clear button. A required
  field has a red asterisk after its label (read out as "required"). Checkboxes are 16px
  with a 4px radius and fill with the accent when checked; a switch is for a setting that
  applies at once. Comboboxes open a popover list in which the typed letters are accent
  coloured.
- **Form pages**: a stack of form sections (a card with a 14/600 title, a one-line
  description and a two-column grid of fields, capped at 960px), then a sticky action bar
  at the bottom of the page with Cancel (ghost) and the primary Save, right-aligned.
  Destructive actions sit in a red-bordered danger section at the foot. A record's history
  is a narrow card beside the form on wide screens.
- **Cards**: surface, 1px border, 8px radius, 16px padding, optional header row (title
  14/600, description, action). No shadow.
- **Metric cards**: label 12 secondary, value 20 to 28/600 tabular, delta as a small
  coloured chip with an arrow icon. Used in rows of 3 to 5 at the top of dashboards and
  detail pages. The value is 20px by default; an optional 16px icon sits in the top right
  corner in tertiary. Headline money is shown in whole rupees with the rupee sign, with the
  exact figure as the tooltip.
- **Tables**: inside a bordered 8px frame; header 12/500 secondary on `--bg-subtle`,
  sticky; rows 36px with a bottom hairline, hover `--bg-subtle`; numbers right-aligned,
  tabular; codes and ISINs in mono 12; row actions appear on hover at the right; footer
  inside the frame holds pagination and totals. Group rows are 12/600 on `--bg-subtle`.
  Sortable headers show an up or down arrow when sorted and a faint double chevron on
  hover. Selected rows take `--accent-subtle`, and a bar above the header says how many are
  selected and holds the bulk actions. Totals are 600 on `--bg-subtle` (no double rule).
  Loading shows skeleton rows. A compact density (30px rows) is for tables inside cards.
  Links inside a table are primary text at 500 and turn accent on hover.
- **Badges**: pill, 20px high, 12/500, subtle tinted background with matching text and a
  6px leading dot. Mapping: active, approved, posted, done, published → positive;
  pending, draft, awaiting, part filled → warning; rejected, failed, error, overdue →
  negative; closed, cancelled, reversed, superseded, skipped → neutral; running, sent,
  verified → info. The full list is `TONES` in `web/src/ui/feedback.jsx`; unknown statuses
  are neutral. A generic badge takes a tone and has no dot unless asked.
- **Banners**: an inline strip for a message about the page (pending approval, a failed
  save, read-only): tinted background of the tone, an icon, an optional bold title, text,
  and actions at the right. 8px radius.
- **Tabs**: underline style, 13/500, active tab primary text with a 2px accent underline;
  counts as small neutral badges.
- **Filter bar**: a row above the table with search, then filter chips (dropdown buttons
  that show their value when set and a clear ×), then right-aligned view options and
  export. An unset chip has a dashed border and a chevron; a set chip is solid and reads
  "Label: value". "Clear filters" appears after the chips while any is set.
- **Menus and popovers**: `--surface-raised`, 8px radius, menu shadow, 4px padding, 28px
  items with optional leading icon and trailing shortcut.
- **Dialogs**: centred, 12px radius, 480 or 640 wide, title 16/600, footer with actions
  right-aligned, overlay rgb(0 0 0 / .4). Destructive confirms state the consequence.
  Sizes: sm 400 (confirms), md 480, lg 640, xl 880 (a table or a two-pane picker only).
  The footer has a top hairline and, in the light theme, a `--bg-subtle` fill; Cancel is a
  ghost button.
- **Tooltips**: inverted surface, 12/500, 6px radius, after 350ms on hover and at once on
  keyboard focus; may carry a key hint.
- **Toasts**: bottom right, dark surface in light theme (and light in dark), 13px, icon by
  kind, auto-dismiss except errors.
- **Empty states**: 32px muted icon, 14/600 title, 13 secondary line, one button. On a
  page they sit in a dashed frame; inside a table or card they have no frame.
- **Steppers**: for wizards. Numbered 22px circles joined by a hairline; done steps show a
  tick, the current one is filled with the primary colour.
- **Progress and stacked bars**: 6px and 8px tall, fully rounded track on `--bg-muted`;
  stacked parts are separated by a 2px gap and take the chart series colours in order.
- **Skeletons**: `--bg-muted` blocks with a gentle shimmer, same height as the content.
- **Avatars**: initials on a tinted tile, colour derived from the name.
- **Key hints**: `<kbd>` in mono 11 with a subtle border.
- **Money**: Indian digit grouping, two decimals in tables, rupee sign on headline figures
  only. Gains `--positive` with a leading +, losses `--negative` with a leading −. (The
  formatters write the minus as a plain hyphen so that copied figures paste into
  spreadsheets as numbers.) A change is shown as a delta chip: an arrow and the magnitude,
  tinted by direction.
- **Charts**: no chart borders; horizontal grid lines only, in `--border`; axis text 11
  tertiary; tooltip is a small card; area fills at 8% alpha under the main line. Lines are
  1.75px, smoothed; no axis lines or tick marks; bars have a 3px top radius. A legend, when
  needed, sits above the plot at the right. Props for all of this come from `chartTheme()`.
- **Dashboards**: a metric row, then a 12-column grid of cards (16px gap) that becomes one
  column under 1100px; cards in a row share a height.

## Voice
Plain verbs and sentence case. Buttons say what happens ("Post transaction", "Approve").
Errors do not apologise. Empty states invite the next action.
