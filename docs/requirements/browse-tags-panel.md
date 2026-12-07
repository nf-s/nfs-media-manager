# Tags panel in Browse, and Ratings under Browse

Status: accepted by the owner on 2026-12-06 from an interactive prototype, which is the approved design for the layout, controls, labels, defaults and interactions below. Stage 1 (the tags panel) is built. Stage 2 (Ratings under Browse, the shared query and Browse without its title row) is not built. Each stage is released through `main` on its own.

## What changes for the owner

- A tag button on the Browse toolbar docks a panel left of the results. It lists the tags of the results shown beside it as a tree, with the number of results each tag would match, so a query can be built and checked one tag at a time.
- Every number opens the items behind it, with the tag that matched and where it came from, or what is missing. From there the results can be narrowed to those items, or the items selected for the selection bar's actions.
- The header gains no line at any width.
- Stage 2: Ratings becomes a second-level item under Browse in the sidebar, carries the query and selection to and from Browse, and Browse loses its title row.

## Stage 1: Tags panel

### The button and the panel

- TAGP-01: The Browse toolbar of Films, Albums and Tracks, and of Ratings for Films and Albums, has an icon button **Tags panel** (tag icon, title "Tags of these results"). Above 700px it follows the library scope toggle and precedes Filters, and shows a pressed state while the panel is open. At 700px and below it ends the search row. It adds no row and no height to the header at either width. Lists inside a detail do not have it.
- TAGP-02: Above 700px the button docks the panel left of the results in Grid, List and Table and beside every Ratings view. The panel and the results scroll independently, and the selection bar spans both. The panel has no heading or close button of its own: the toolbar button closes it. The panel is `calc(var(--ds-rail) * 1.9)` wide.
- TAGP-03: A header button (**Counts per tag location and in the library**) widens the panel to its content, to at most 60% of the work area, and adds the location and Library columns (TAGP-11). The same button returns it to the narrow form.
- TAGP-04: `tagPanel=true` and `tagPanelWide=true` in the URL hold the open and wide states, are left out when false, and are remembered per page with the other view settings. `tagSort` and `tagDir` hold the panel's sort when it differs from the default. None of them changes the rows or count request, the scroll position of the results or the selection.
- TAGP-05: At 700px and below the button opens the panel as a sheet over the results titled **Tags of these albums** (or films, tracks), with every column of the wide form, no widen button and a Close button. The sheet is not in the URL. A number opens its items over the sheet, and closing them returns to it. Tapping a tag, its plus or minus, a toggle or a column heading keeps the sheet open and keeps its vertical and horizontal scroll position.

### Rows

- TAGP-06: The panel is the one table in compact density with a sticky heading row. The first rows are **With tags** and **Without tags**, on the header's fill. The tag tree follows: tags without a parent first, each with its visible subtags nested beneath it, a tag with two parents under each. **Outside the hierarchy** comes last and groups the visible tags with neither a parent nor a subtag. Hidden tags are left out as in Browse.
- TAGP-07: A tag is listed when its count in the first column or in any location column is not zero, whether or not that column is shown. A tag in the current Tags filter stays listed, with the tags above it, when it matches nothing, and the tags above it open down to it through levels that match nothing.
- TAGP-08: Rows start collapsed. A row with listed subtags has a toggle (**Show subtags of Rock**, **Hide subtags of Rock**) and shows their number after its name. **Expand all** in the heading opens every row and becomes **Collapse all**. Expansion is kept per path, so a tag under two parents opens under each on its own, and is kept while the page stays open.
- TAGP-09: Every column heading sorts. The first click on **Tag** sorts A to Z and on a count column largest first; a second click reverses it. The default is the first count column, largest first, with ties by name. Sorting applies within each list of siblings. With tags and Without tags stay first and Outside the hierarchy stays last.

### Numbers

- TAGP-10: The first count column is named for the library (**Albums**, **Films**, **Tracks**). For a tag it is the number of shown results that a Tags filter on that tag would match under the view's Tag location, subtags included, each result counted once. Its share of the shown results is a bar with a percentage: a whole number, except one decimal below 0.5% and from 99.5% (`0.3%`, `99.7%`), and `0%` and `100%` exactly. With tags counts the results with at least one tag under the same rule and Without tags the rest.
- TAGP-11: The wide form and the sheet add one column per tag location, counting the results with the tag, or a subtag, among that location's own tags whatever the Tag location: **Track tags**, **Album tags** and **Artist tags** on Tracks, **Album tags** and **Artist tags** on Albums, none on Films. A location column can exceed the first column. **Library** is the first column's count over the whole library under the current library scope, archived and editions settings, without search, filters or ranges.
- TAGP-12: Counts are over the results shown: after a results limit and, in the Ratings ranking, after **Hide without a score**. The other Ratings views count the matching items without that cut. The panel recounts whenever the query changes. While Tracks groups recordings the panel shows no counts and says **Tags are not counted while recordings are grouped.**
- TAGP-13: A count that is not zero is a button whose label says what it counts (`25 albums with Electronic · the current results. Show them.`). Zero shows as `—` and opens nothing. Counts use the shared count format.

### Building the query

- TAGP-14: A tag's name adds a Tags filter on it as Any. Plus (**Require Rock**) adds it as Required and minus (**Exclude Rock**) as Excluded, and each shows a pressed state for its mode. On a tag already in the filter, plus or minus switches it to that mode, or removes it when it is already in that mode. The filter added is the one the filter chips show, and the panel and the results recount.
- TAGP-15: A tag in the Tags filter shows as its chip in the row, in the colour of its mode, in place of its name. The chip removes the filter. Filters on Track tags, Album tags and Artist tags do not show as chips in the panel.
- TAGP-16: Fields **Has tags**, **Has album tags** and **Has artist tags** join **Has track tags** (Yes or No). Has tags follows the Tags field and the Tag location. Tracks have all four, Albums have Has tags, Has album tags and Has artist tags, and Films have Has tags. They are Browse filters and sorts like any other yes or no field, computed for each request from the same rule as the With tags counts, so a filter always equals the panel's number. Search suggests them when the text contains `has`. A filter or sort on one is answered by the API, not by a library copy on the device.

### Evidence

- TAGP-17: A count opens a drawer, a sheet on phones, listing the items behind it in the order of the results, in bounded pages. Its heading names the row and the column (`Ambient · Tags`, `Without album tags`) and its first line says how many of how many it lists (`10 of 25 albums in the current results carry Ambient or one of its 3 subtags.`). The list is the Browse query with one more filter, so it equals the count.
- TAGP-18: For a row that matches, each item shows the tags that matched, two and then `+N`, and where they came from: the location, and its providers where known (`Album · Discogs, Last.fm`). Films show no location. For a Without row, each item shows the tags of the other locations, and on Tracks a location column also gives a reason for the gap where the stored data establishes one (`Album not in library`, `Album has no tags`, `Artist has no tags`, `No Spotify match to look up`, `Not looked up`).
- TAGP-19: **Narrow results to these** adds the filter behind the count as Required, replacing a filter on the same field and value, and closes the drawer. Outside the hierarchy has no such filter and no such action. **Select these 10** selects exactly those items and shows the Browse selection bar with its actions. A Library count offers **Replace filters with this tag** in place of both: it leaves that one filter and clears search, ranges and listening rules, keeping the scope.

### Read API

| Interaction                                     | Request and result                                                                                                                                                                                                                                                                                                                                           |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Open the panel or change the query with it open | One authenticated read, `GET /api/v1/{tracks,albums,films}/tag-counts`, for the Browse query: the listed tags with their parents, each tag's counts for the first column and each location, the With tags and Outside the hierarchy counts per column and the number of results shown. No request while the panel is closed. Superseded reads are cancelled. |
| Widen the panel or open the sheet               | The same read once more with only the scope settings, for the Library column. It is kept until the scope or the library changes.                                                                                                                                                                                                                             |
| Sort the panel or expand a row                  | No request.                                                                                                                                                                                                                                                                                                                                                  |
| Open a count                                    | `GET …/tag-counts/items`: one bounded page of the library's Browse rows for the results behind that cell, in the order of the results, with each item's matched tags, their locations and providers, or its other tags and the reason for a gap. Its total equals the panel's number.                                                                        |
| Select these                                    | `GET …/tag-counts/item-ids`: the ordered IDs behind the cell, up to the Browse selection limit.                                                                                                                                                                                                                                                              |

- TAGP-20: The three reads take the Browse query parameters of their library, validated with the shared schemas, and the Ratings settings where they decide which items are shown. Tags are identified by normalised name, as in the hierarchy. Each read resolves the tag hierarchy once per statement and reads only stored data: no provider call and no job. They are answered by the API, not by a library copy on the device. The counts read has workloads in the [performance suite](../query-performance.md#performance-review-for-a-feature).

### Design system

The owner accepted three new looks with the prototype. Each is a design-system component with rules on the components page: a second scrolling pane beside the results, summary rows on the header's fill, and a minus icon for Exclude beside the plus for Require. Everything else is built from existing components: the one table with depth rows, the meter, pills in their mode colours, ghost icon buttons and the drawer.

Done when: on a disposable database with synthetic data, at 1280 and 375 wide, the top of the results is where it was before the button was added; each panel number equals what its drawer lists and what Narrow results to these then shows; name, plus and minus add Any, Required and Excluded and both panes recount; the sheet keeps its scroll position when a tag is tapped; the console is clean; the counts workload passes in the performance suite.

## Stage 2: Ratings under Browse

- TAGP-30: **Ratings** is a second-level sidebar item under Browse for Films and Albums, without an icon, its label in line with Browse's. At 700px and below it is in the page select beside the library select. There is no Albums, Ratings and Tags switcher.
- TAGP-31: Browse and Ratings are one screen. Search, filters, ranges, scope, the selection and the open tags panel (open and wide) carry between them. Layout, columns and sort belong to each page.
- TAGP-32: Browse loses its title row at every width and keeps its heading for assistive technology. Ratings keeps one row for its views and Options.
- TAGP-33: The top of the results is at most 88px at 1280 wide and 162px at 375 wide on Browse, and at most 132px and 211px on Ratings.

Done when: the old screens' controls and links are listed and each is checked in a browser afterwards at both widths; the heights in TAGP-33 are measured; moving between Browse and Ratings keeps the query, the selection and the panel.
