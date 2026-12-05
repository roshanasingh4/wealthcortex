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
is always set on `<html>` to the resolved theme (a small script file, `public/theme.js`, loaded first in `index.html`, does it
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
| `--table-head` | #FAFAFA | #171717 | table header, group and total rows (a step off the surface in both themes) |
| `--text-secondary` | #5C5C5C | #A1A1A1 | labels, descriptions |
| `--text-tertiary` | #6D6D6D | #888888 | placeholders, meta, quiet icons |
| `--accent` | #5B5BD6 | #7C7CFF | focus ring, links, active nav, selection |
| `--accent-subtle` | #EEEEFF | #1E1E3A | selected backgrounds |
| `--primary` | #171717 | #EDEDED | primary button background |
| `--primary-text` | #FFFFFF | #0A0A0A | primary button text |
| `--positive` | #18794E | #3DD68C | gains, success |
| `--positive-subtle` | #E9F6EE | #10291D | |
| `--negative` | #CD2B31 | #FF6369 | losses, errors, destructive |
| `--negative-subtle` | #FDECEC | #3B1219 | |
| `--warning` | #AA5500 | #FFB224 | pending, needs attention |
| `--warning-subtle` | #FFF4D5 | #341C00 | |
| `--info` | #0B68CB | #52A9FF | informational |
| `--info-subtle` | #E6F4FE | #0F2B46 | |

Supporting tokens derived from the ones above:

| Token | Light | Dark | Use |
|---|---|---|---|
| `--accent-hover` | #4A4AC4 | #9A9AFF | hovered links |
| `--accent-ring` | accent at 20% | accent at 28% | the 3px input focus ring |
| `--primary-hover` | #383838 | #FFFFFF | hovered primary button |
| `--negative-solid` / `-hover` / `-text` | #CD2B31 / #B3222A / #FFFFFF | #D6373E / #C62F37 / #FFFFFF | the solid destructive button in confirm dialogs |
| `--negative-ring` | negative at 20% | negative at 28% | focus ring of an invalid input |
| `--inverse`, `--inverse-text`, `--inverse-text-secondary` | #171717, #F5F5F5, #A1A1A1 | #EDEDED, #171717, #5C5C5C | toasts and tooltips |
| `--inverse-positive` / `-negative` / `-info` | the dark theme's values | the light theme's values | status icons on the inverted surface |
| `--overlay` | black at 40% | black at 60% | behind dialogs and the drawer |
| `--float-border` | transparent | `--border-strong` | the 1px border floating surfaces get in the dark theme |

Contrast. Every text colour meets WCAG AA (4.5:1) on every surface it can sit on, in
both themes. The ratios, worst surface first:

| Text | Light: on `--bg` / `--bg-subtle` / `--bg-muted` / `--accent-subtle` | Dark: on `--bg` / `--surface` / `--surface-raised` / `--accent-subtle` |
|---|---|---|
| `--text` | 17.9 / 17.2 / 16.0 / 15.6 | 16.9 / 16.1 / 14.9 / 13.8 |
| `--text-secondary` | 6.7 / 6.4 / 6.0 / 5.8 | 7.7 / 7.3 / 6.7 / 6.2 |
| `--text-tertiary` | 5.2 / 5.0 / 4.6 / 4.5 | 5.6 / 5.3 / 4.9 / 4.6 |
| `--accent` | 5.4 / 5.1 / 4.8 / 4.7 | 5.8 / 5.6 / 5.1 / 4.8 |
| `--positive`, `--negative`, `--warning`, `--info` | 5.1 to 5.5 on `--bg`; 4.5 to 4.9 on `--bg-muted` | 6.8 to 11.0 on `--bg` |
| badge text on its own tint (`--positive` on `--positive-subtle`, and so on) | 4.6 to 4.9 | 5.6 to 8.9 |
| white on `--negative-solid` | 5.3 | 4.7 |

`--text-tertiary` is the quietest text there is (placeholders, meta, the icons beside
labels); it is still readable, so it may be used for short text. Three steps of grey are
close together by necessity: carry hierarchy with weight and size before reaching for a
lighter colour. When a token changes, run the contrast check again (the method is a
dozen lines: relative luminance of both colours, `(L1 + 0.05) / (L2 + 0.05)`).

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
- Motion: 120ms ease-out for hover and focus (`--ease`), 160ms for menus and dialogs
  (`--ease-float`); nothing else. Off under `prefers-reduced-motion`.
- Targets: anything clickable is at least 28px to the pointer (marks drawn smaller, such
  as a clear × or a sort arrow, carry an invisible border of target), and at least 40px on
  touch screens, where the control and row heights grow to 40 and 44.
- Focus: 2px ring in `--accent` with 2px offset; inputs get a 3px accent ring at 20% alpha.
- Scrollbars are thin and take `--border-strong`; text selection is the accent at 28%.

The first version's `--wc-*` token names remain as aliases at the foot of `tokens.css` so
that module CSS not yet restyled keeps rendering in both themes. They are listed, with
their replacements, in `web/README.md`; new code does not use them.

## Layers

Things that float must never be clipped or covered, and must stay usable inside a modal.
The rule is the browser's **top layer**, not a ladder of z-indexes:

- **Dialogs** and the command menu are native modal `<dialog>` elements.
- **Menus, popovers, tooltips and picker lists** are rendered next to their trigger (so
  they stay inside a dialog's subtree and are not made inert by it), positioned `fixed`
  against the viewport by `useFloating`, and promoted to the top layer as manual popovers
  (the Popover API). A scrolling table, a sticky cell, a transformed or clipped ancestor
  cannot cut them or paint over them. They flip to the other side when they do not fit,
  shift along the other axis to stay in the window, take a `max-height` and scroll inside
  when there is little room, and follow scrolling, resizing and their own changes in size.
- **Toasts** are one top-layer popover. While a modal dialog is open the toast stack is
  rendered inside that dialog (a modal makes everything outside it inert, so a toast left
  outside would sit under the backdrop and could not be clicked) and re-enters the top
  layer, so it is above the dialog and its buttons work.
- Where the Popover API is missing all of these fall back to `position: fixed` with the
  `--z-*` tokens (`--z-popover` 50, `--z-toast` 80, `--z-tooltip` 90), which is how it
  worked before.

A custom floating thing uses `useFloating(open, anchorRef, floatRef, { side, align,
matchWidth })` from `ui`; it does all of the above.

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
  role) opening a menu with Change password, Keyboard shortcuts, Theme (System, Light,
  Dark), Style guide for administrators, and Sign out. Approvals and Alerts carry their
  counts as small badges. The state of the sidebar is remembered per user, and the current
  page's link is scrolled into view on arrival. The header is 48px so it lines up with the top bar. Group
  headings are 12/500 in secondary text, sentence case. A collapsed group that holds the
  current page still shows that one link. The icon of each link is chosen by path in
  `web/src/shell/navIcons.js`, with the group's icon as the fallback.
- **Icon rail**: `[` or the toggle in the header collapses the sidebar to 52px (remembered).
  Links show as 32px icon buttons with a tooltip to the right; a collapsed group is one
  button with its group icon that opens a menu of its links.
- **Top bar**: breadcrumbs (group, navigation link, then the page's own title, which on
  a detail page is the record's name; a group named like its link is shown once); coverage
  and as-of as compact pill buttons that open popovers (the coverage one lists the last
  five coverages chosen); approvals shortcut with the count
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
  Under 640px a metric row is a two-column grid, a table either becomes a list of cards
  (`mobileCard`) or scrolls sideways in its frame with a fade at the edge that has more to
  show and its row actions as an ordinary last column, and form buttons share one row.
- **Keyboard**: `?` lists the shortcuts. `g` then `h`, `t`, `p` or `r` goes to Home,
  Transactions, Portfolio holdings or Reports (a hint shows the choices after `g`). `[`
  collapses the sidebar, Cmd/Ctrl+K or `/` searches, `>` in the search menu shows actions only.
- **Progress**: a 2px accent bar under the top bar runs while a page's data is on its way
  (any query or mutation, and after moving between pages). Pages keep their skeletons;
  there are no full-page spinners.
- **Errors**: an address that leads nowhere gets a page inside the frame (the address, the
  way home, search, and pages with a similar name). A page that fails to draw leaves the
  frame standing with a Reload; a failure of the frame itself is a full page with Reload.
- **Session**: when a session expires a toast says so, and after signing in again the user
  is back on the page they were on (`return_to`, in-app paths only).
- **Sign-in**: one centred 380px card (the mark, "Sign in to WealthCortex", login,
  password, a full-width primary button, errors in a banner) on `--bg-subtle` with a faint
  24px dot grid that fades towards the edges. The same card asks for the second step ("Enter
  your code": one mono field, the primary button, and two quiet buttons for a recovery code
  and for starting again). When single sign-on is set up, a secondary full-width button sits
  under an "or" rule. Setting up two-step sign-in when a role requires it uses the card at
  460px: three numbered steps, the QR code (always black on white, 164px) beside the key as
  text, the code field, then the recovery codes in a two-column mono block that cannot be
  left before "I have saved these codes" is ticked.
- **Security page** (`/account/security`, from the user menu): three stacked cards capped at
  the form width, one action per row with a one-line consequence under its name (Password,
  Two-step sign-in), then the table of signed-in devices with "This device" as a badge and
  "Sign out" as the row action.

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
  description and a two-column grid of fields, capped at 960px), then the action bar with
  Cancel (ghost) and the primary Save, right-aligned. On a form taller than the window the
  bar sticks to the bottom as a full-width strip on the surface colour with a top border;
  on a short form, or at the end of the page, it rests under the last section with a
  hairline above it. Generic forms group their fields into two to four titled sections
  (identity; contact and address; dates; amounts; settings; notes last), show booleans as
  switches, and give a picked reference an Open link.
  Destructive actions sit in a red-bordered danger section at the foot. A record's history
  is a narrow card beside the form on wide screens.
- **Cards**: surface, 1px border, 8px radius, 16px padding (`--card-pad`, shared by form
  sections), optional header row (title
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
- **Table columns**: a table does not scroll sideways unless the user asked for more
  columns than fit. A generic list shows the columns that fit its width, by priority: the
  record's name and codes, then status, then the rest. A Columns button at the right of the
  filter bar opens a panel with a tick and up and down arrows per column and Reset to
  default; the choice applies at once and is remembered per list and per user. When the
  chosen columns are wider than the page the table scrolls in its frame: the first column
  stays pinned, its divider and a soft shadow appear once scrolled, and the edge with more
  to show carries a shadow (`scrollHint` on `DataTable`). Fields not on show are on the
  record's page. Numbers are right-aligned and tabular, dates share one width, long text is
  cut with an ellipsis and has the whole value as its tooltip. Phones keep their cards.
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
