# Design system

The Media Manager design system: one set of design tokens, the shared components, and the screens assembled from them. The app and these pages load the same two stylesheets, so what is drawn here is what the app renders.

All interface work in this repository uses it. The rules for agents are in [AGENTS.md](../../AGENTS.md#interface); the working guidelines are in the [UI guidelines](../dev-guidelines-ui.md).

## Viewing it

Serve the repository root over HTTP and open `docs/design-system/index.html`. There is no build step; the pages are static HTML, CSS and one script. Opened straight from disk (`file://`) the pages work but the provider logos stay blank, because browsers do not draw CSS masks from local files. The fonts load from Google Fonts, so the first view needs a connection.

```bash
python3 -m http.server 8080 --bind 127.0.0.1
```

Then open `http://127.0.0.1:8080/docs/design-system/index.html`.

## Where things are

| Path                                           | Contents                                                                                    |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `packages/ui/src/design-system/tokens.css`     | The design tokens, as `--ds-*` custom properties: colour, type, space, size, radius, shadow |
| `packages/ui/src/design-system/components.css` | Every component, as `ds-*` classes that read only the tokens                                |
| `packages/ui/src/components/ds/`               | The React components that render those classes                                              |
| `packages/ui/src/components/ui/`               | Button, Input, Label, Tabs and the one Table                                                |
| `packages/ui/src/lib/format.ts`                | Dates, times, ages, counts and durations                                                    |
| `packages/ui/src/lib/trend.ts`                 | Grain selection and smoothing for the trend chart                                           |
| `packages/ui/src/styles/`                      | Page layout per area. No component visuals                                                  |
| `index.html`                                   | Overview and the decisions behind the system                                                |
| `foundations.html`                             | Principles, colour, type, space and size, layout and overflow, icons, formats, wording      |
| `components.html`                              | Each component with its variants, rules and what it replaced                                |
| `screens-browse.html`                          | Card, Grid, List and Table, default columns per resource, Search, phone                     |
| `screens-detail.html`                          | Detail header, tab order, overviews, standalone page                                        |
| `screens-data.html`                            | Sources, field provenance, the listening chart, coverage                                    |
| `screens-ops.html`                             | Jobs, job details, activity, Metadata, providers overview, provider page                    |
| [`audit.md`](audit.md)                         | The inventory of the earlier interface that the system answers                              |
| [`user-stories.md`](user-stories.md)           | The tasks the system is designed around                                                     |
| `assets/ds.js`                                 | Template functions that draw each component on these pages, with invented data              |
| `assets/gallery.css`                           | Layout of these documentation pages only (`g-*` classes)                                    |
| `concept-template.html`                        | The page to copy when proposing new interface. `concept-*.html` pages are pending decisions |

Mockups labelled **Before** show the interface the system replaced. They explain a decision and are never a reference. Everything else on these pages is the specification.

## Components

Import from `@repo/ui/components/ds/<file>` or `@repo/ui/components/ui/<file>`.

| Need                                    | Component                                                                                                                                                                                                                                                                                                                                              | File                                 |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------ |
| An action                               | `Button` (`default`, `primary`, `ghost`, `danger`, `link`; `xs`, `sm`, `md`; `icon`)                                                                                                                                                                                                                                                                   | `ui/button`                          |
| A form field                            | `Label`, `Input`, `Select`                                                                                                                                                                                                                                                                                                                             | `ui/label`, `ui/input`, `ds/toolbar` |
| Sections of one item                    | `Tabs` (underline)                                                                                                                                                                                                                                                                                                                                     | `ui/tabs`                            |
| Independent workspace views             | `WorkspaceTabs`                                                                                                                                                                                                                                                                                                                                        | `ds/workspace-tabs`                  |
| A view or range switch                  | `Segmented`                                                                                                                                                                                                                                                                                                                                            | `ds/segmented`                       |
| Any table                               | `TableScroll`, `Table`, `TableColumns`, `TableRow`, `TableHead`, `TableCell`, `TableSortButton`, `TableSelectionBar`, `TableSelectionResult`, `TableState`; a record's parts: `TableRow part`, `TablePartToggle`, `TablePartSlot`, `TablePartTitle`; a group row with actions: `TableGroupActions`; a total over the rows below it: `TableRow summary` | `ui/table`                           |
| A state                                 | `Status`                                                                                                                                                                                                                                                                                                                                               | `ds/status`                          |
| A job, sync or batch                    | `JobIndicator` (`ds/job-indicator`); in the app `JobStatusIndicator`, `BatchIndicator`, `SyncIndicator`                                                                                                                                                                                                                                                | `ds/job-indicator`                   |
| A tag, filter, count, rating            | `Pill`, `Pills`, `Count`, `Rating`, `EmptyValue`                                                                                                                                                                                                                                                                                                       | `ds/pill`                            |
| A provider's logo                       | `ProviderMark`: the logo file's shape in muted grey (`src`, `size`, `hidden`); a globe without `src`                                                                                                                                                                                                                                                   | `ds/pill`                            |
| Play, Add to queue and More             | `PlayPair` (tile, row; `more`), `MoreButton`, `BrowseActions` (More alone), `PlayHeaderButtons`                                                                                                                                                                                                                                                        | `ds/play`                            |
| Add to Library                          | `ItemMore` with `addition`: Add to Library, then Add to playlist… in the item's More menu; `MoreButton feedback` shows Adding… and failure. A saved item has the library menu.                                                                                                                                                                         | `ds/play`                            |
| Artwork                                 | `Art`, `Thumb`, `ArtFallback`                                                                                                                                                                                                                                                                                                                          | `ds/artwork`                         |
| A grid item                             | `CardGrid`, `Card`, `CardTitle`                                                                                                                                                                                                                                                                                                                        | `ds/card`                            |
| A list item                             | `List`, `ListRow`, `RowTitle`, `RowValue`, `ListHead`                                                                                                                                                                                                                                                                                                  | `ds/list-row`                        |
| A similar album                         | `SuggestionRow` (`place`: In library, On Spotify, Not on Spotify, Not looked up on Spotify), `SuggestionLink`, `SuggestionRowSkeleton`                                                                                                                                                                                                                 | `ds/suggestion`                      |
| Facts, headline figures, a titled group | `Facts`, `KeyValues`, `Stats`, `Section`                                                                                                                                                                                                                                                                                                               | `ds/facts`                           |
| A share or progress                     | `Meter`, `Progress`, `Coverage`                                                                                                                                                                                                                                                                                                                        | `ds/meter`                           |
| A provider's record for an item         | `SourceRow`, `SourceBlock`, `Timeline`                                                                                                                                                                                                                                                                                                                 | `ds/source`                          |
| Messages, empty, loading and error      | `Notice`, `State`, `Skeleton`                                                                                                                                                                                                                                                                                                                          | `ds/feedback`                        |
| The head of an item                     | `DetailHeader` (`play` under the artwork, `links` for the service logos, `actions`), `DetailActionsSpacer`                                                                                                                                                                                                                                             | `ds/detail-header`                   |
| The head of a page and its controls     | `PageHead`, `Toolbar`, `ToolbarCount`, `ToolbarEnd`, `ToolbarToggle`, `FilterLine`                                                                                                                                                                                                                                                                     | `ds/toolbar`                         |
| An open saved view in the rail          | `ViewName` (“Changed” while it differs), `RailView`, `RailActions` (Save, Update, Close under the filters)                                                                                                                                                                                                                                             | `ds/rail`                            |
| The field a list is sorted by           | `SortPicker`                                                                                                                                                                                                                                                                                                                                           | `ds/sort-picker`                     |
| Counts over time                        | `TrendChart`, `Sparkline`                                                                                                                                                                                                                                                                                                                              | `ds/trend-chart`                     |
| A range of counts, set by its bars      | `Histogram`                                                                                                                                                                                                                                                                                                                                            | `ds/histogram`                       |
| A filter rule written as a sentence     | `Condition`, `ConditionLine`                                                                                                                                                                                                                                                                                                                           | `ds/condition`                       |
| Where Tags filters read tags            | `TagLocation`: Auto and the Track, Album and Artist levels, with `nextTagLocation` for its rules                                                                                                                                                                                                                                                       | `ds/tag-location`                    |
| Require and Exclude for one tag         | `TagModeButtons`: plus requires the tag and minus excludes it, the pressed one showing its mode                                                                                                                                                                                                                                                        | `ds/tag-mode`                        |
| A pane beside the results               | `WorkArea` holding a `SidePane` (`wide`) and the results, each scrolling on its own                                                                                                                                                                                                                                                                    | `ds/side-pane`                       |

The components page states the rules for each one. The ones that matter most:

- **One table.** 28px header, 32px rows (44px for two lines), the identity column first, numbers right-aligned, ISO dates, one sort control per sortable header, selection in the inverse bar. Columns have set widths and a handle on the header's right edge that changes them. At widths up to 700px and on touch-first devices in either orientation, the entire table scrolls horizontally, including selection, identity, artwork and trailing actions. This applies to Browse, Ratings, comparisons and embedded tables. Headers can stay at the top during vertical scrolling. Only wider layouts with a fine primary pointer may pin columns. Check this by scrolling the table and measuring the displacement of actual header and body cells.
- **Similar albums and tracks.** Use the Tracks Browse toolbar, column chooser, resizable headers, list rows and grid cards for track recommendations. Start in Table in provider order. Remember column and view choices across Similar tabs. A catalog track’s title and artwork open its normal detail. Show Unavailable when a track cannot play and put Spotify search beside the title of an unmatched library track or a Last.fm suggestion with no playable match. Browse layouts keep provider links and library match evidence in More, which starts with Add to Library and Add to playlist… for a track outside the library. Albums start in Detail and also offer Grid and Table. A track's list chooses TIDAL, Last.fm or Explore with a `Segmented` switch in the line above the list; Last.fm's list adds a Match column. Explore merges the stored TIDAL and Last.fm lists: each row puts plain evidence pills ("TIDAL 39", "Last.fm 97.5%") followed by the ghost layers button of the source popover (each list's position and match, sources, links) where other rows put genres, and Table shows them in Evidence and Links columns. Opening the tab reads nothing: a source never read for the track offers **Read from TIDAL** or **Read from Last.fm**, in Explore as a `Notice` above the rows. An album's list chooses TIDAL or Lists the same way; a Lists row puts an "N shared lists" pill with the source popover (shared lists and score calculation) where TIDAL rows put genres, and Table shows it in a Shared lists column.
- **Play.** Play is always immediately followed by Add to queue, then More. The Mixes browser uses that group for supported recordings. Films, subscription items and mixes without a supported recording keep More alone in the same place. Artwork and titles open the item; only the group plays. On artwork that carries a badge the group sits above the badge; it never covers it, and on short artwork the gap closes before the group leaves the artwork.
- **Card.** Clean artwork, then title, creator, a line for the year and rating or the sorted value, and a line of tags.
- **Pills** are never clipped or scrolled: show what fits and count the rest (`+N`).
- **Status** uses one vocabulary: Queued, Running, Waiting, Done, Failed, Cancelled, Paused, Never.
- **Job indicator** is the only way a job's state is shown: the Status in a small bordered control that opens the job. The button that started the job keeps its label and is disabled while the job runs.
- **Tabs** switch sections of one item. Segmented controls change the current view, range, grid size, Similar source or scoring choice.
- **Ratings panels.** Scoring uses the wide variant of the shared Filters drawer. Its settings reflow as space narrows, and a phone shows each source name above its weight and optional minimum-votes controls. Use wrapping segmented controls for longer text choices. Keep exact histogram values within their own bars and allow long calculation values to wrap. The Rating inputs table keeps its own horizontal scroll.
- **Workspace tabs** switch between independent views. The strip stays visible with one tab. Each tab has a close button and the strip has an icon-only New tab button that opens Search. See [workspace tabs](components.html#workspace-tabs).
- **One toolbar order:** actions, search, sort picker, direction, view switch, library scope toggle, Tags panel button, Filters button, count. At 700px and below the Tags panel button ends the search row. Grid size and columns are in the Filters drawer.
- **One chart.** `TrendChart` picks days, weeks, months, quarters or years so each point has enough in it to read as a line.
- **A filter on a count** is one filter with two views: `Histogram` sets a range by its bars, `Condition` cards state it exactly. It applies on change and is written out as a sentence.
- **Ambiguous Similar tracks.** Keep the normal Play control beside the title. A ghost button with the Layers icon and a numeric count opens the editions in a detail dialog. Give the button a descriptive accessible name and tooltip. The same action opens from the chosen track's Overview.
- **No green** in any role.

## How it is organised

- **Tokens** are the only source of colour, type, space, size, radius and shadow. Nothing else uses a literal value.
- **Components** are CSS classes in `components.css` with a React component that renders them. A component has no page-specific variant.
- **Screens** put components together and add layout only, in the stylesheet for their area under `packages/ui/src/styles/`.
- **These pages** draw the same classes with `assets/ds.js`. When a component changes, change the stylesheet, the React component and its section here together.

`packages/ui/src/globals.css` sets the cascade: the reset, the tokens, the components, the utilities, then the area stylesheets.

## Adding or changing interface

Putting existing components together into a new screen needs no approval.

A new visual element, a variant with its own look, or a change to how an existing component looks does. The owner decides it:

1. Stop that part of the work.
2. Copy `concept-template.html` to `concept-<name>.html` and draw two or three concepts on it, built from the existing tokens and components and following `assets/ds.js` for markup. Use invented data.
3. Show the owner the concepts with the trade-off of each and a recommendation. Wait for the owner to accept one. Do not choose for the owner, and do not ship a temporary version.
4. Add the accepted concept to the system: tokens if it needs them (with the reason on the Foundations page), its styles in `components.css`, its React component, and its section with rules on the components page. Delete the concept pages.
5. Continue the feature with the new component.

## Checks

Two checks hold the app to these rules in CI: the style check fails on a literal colour, font, shadow or radius, or a literal size where a token exists, outside the design system, and on a style file outside the design system and `packages/ui/src/styles`; the table audit lists every table and fails on one that does not use the one table. Run both with `corepack pnpm --filter @repo/ui check:design`. Older code that breaks the rules is recorded in their baselines and allowed until it is fixed. [Development](../development.md#checks) describes what each one reads and how to shrink a baseline.

## Rules for changing this library

- All names, titles, counts and dates are invented. Do not paste real library contents, measured counts, screenshots of a real library, private plugin names or machine paths into these files.
- Interface copy is functional: no slogans, taglines or decorative headings.
- No green in any colour role.
- A new value needs a new token, and a new token needs a reason on the Foundations page.
- Keep Play immediately followed by Add to queue, then More, wherever music can be played.
- Every table uses the one table component.
