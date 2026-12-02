# Model Prices

A sandboxed plugin that answers one question: which gateway is cheapest for the
models I use, right now, in roubles per 1M tokens.

It draws a `Model Prices` panel in the right column with one row per model and one
column per gateway — `Kodik`, `Tokenator`, `TeamoRouter` — plus a `Best` column
that names the cheapest gateway for that row. Every price is in roubles per 1M
tokens: 1M input + 1M output, so the columns are comparable at a glance.

## Sources

| Gateway      | What is read                                                                                                                    | How the rouble price is computed                                                                                          |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| KodikRouter  | `api.kodikrouter.ru/v1/catalog/models?q=<id>` in USD per 1M                                                                     | USD × Central Bank USD/RUB × (1 + `kodikMarkupPercent`)                                                                   |
| Tokenator    | one page per model (`tokenator.cloud/models/<slug>`) for the universal-token multipliers, and the package list any page carries | `multiplier × price of 1M universal tokens`; that price is the package price ÷ its size, or `tokenatorRubPerMln` when set |
| TeamoRouter  | `teamorouter.com/v1/models/pricing` in USD per 1M                                                                               | USD × Central Bank USD/RUB × (1 + `teamorouterMarkupPercent`)                                                             |
| Central Bank | `www.cbr-xml-daily.ru/daily_json.js`                                                                                            | the daily USD quote, unless `usdRub` holds a rate of your own                                                             |

Every request goes through the host (`nest.net.httpsRequest`): the sandbox has no
`socket`, no `fetch` and no way to reach a host the manifest did not name.

## Behaviour

- The last report is cached in the plugin's own storage and served until it is
  older than `refreshHours` (24 by default). `Refresh prices` in the panel, the
  palette command and the status bar item all force a fetch.
- A gateway that fails is reported, not fatal: the other columns still fill, and
  the panel's status line names each source as `ok`, `partial` or `error`.
- When every gateway fails and a stored report exists, yesterday's numbers stay
  on screen marked as stored, and the plugin shows a notification.
- The status bar item reads `Prices: <n> models`, or `Prices: offline` when
  nothing at all could be loaded.

## Manifest

`nest-plugin.json` declares `execution: "sandbox"` and `pluginApi: 1`. Its
capabilities are the whole permission surface and are approved as a set:

- `storage:own` — the cached report and nothing else.
- `settings:own` — the six settings below.
- `notifications:show` — one notice when a refresh falls back to stored prices.
- `net:https` with hosts `api.kodikrouter.ru`, `tokenator.cloud`,
  `teamorouter.com`, `www.cbr-xml-daily.ru`. Any other host is refused by the
  host, and adding a host to a later version asks the user for consent again.

Settings: `refreshHours`, `usdRub`, `kodikMarkupPercent`,
`teamorouterMarkupPercent`, `tokenatorPackageMln`, `tokenatorRubPerMln`.

## Validate and install

```sh
pnpm validate:extension examples/plugins/model-prices
```

The validator runs the install checks — manifest schema, engine range, path
safety, size limits, contribution ids — without executing the bundle. To use it
in Nest: **Settings → Extensions → Install from folder…**, then **Approve &
Enable**. Disabling the plugin stops its sandbox and removes the panel, the status
bar item and the command immediately.
