/**
 * Model Prices — a sandboxed plugin that compares token prices across gateways.
 *
 * It asks four public sources, all over the host's `net:httpsRequest` (there is
 * no `fetch` in the sandbox), converts everything to roubles per 1M tokens and
 * draws one table:
 *
 * - KodikRouter publishes a public catalogue in USD per 1M tokens and charges
 *   roubles at the Central Bank rate plus its own gateway markup.
 * - TeamoRouter publishes its live price list in USD per 1M tokens; its rouble
 *   figure is that price at the Central Bank rate plus an optional spread.
 * - Tokenator sells universal tokens in packages, and every model spends them at
 *   its own multiplier, so 1M input tokens cost `multiplier × price of 1M
 *   universal tokens`.
 * - The Central Bank daily file (`cbr-xml-daily.ru`) gives USD/RUB, unless the
 *   user typed a rate in the plugin settings.
 *
 * Prices change slowly, so the last report is kept in the plugin's own storage
 * and served until it is older than `refreshHours`. A gateway that fails is
 * reported, never fatal: the other two still fill their columns, and a complete
 * failure keeps yesterday's numbers with a `stale` flag.
 *
 * The host runs this file as the body of `(function (module, exports, nest) { … })`.
 */

/* global module */

var CBR_URL = 'https://www.cbr-xml-daily.ru/daily_json.js';
var KODIK_CATALOG_URL = 'https://api.kodikrouter.ru/v1/catalog/models';
var TOKENATOR_MODELS_URL = 'https://tokenator.cloud/models';
var TEAMO_PRICING_URL = 'https://teamorouter.com/v1/models/pricing';

/** The stored copy's key carries the report shape: an older one is ignored. */
var CACHE_KEY = 'prices.report.v1';

var PROVIDERS = ['kodik', 'tokenator', 'teamorouter'];

var PROVIDER_LABEL = {
  kodik: 'Kodik',
  tokenator: 'Tokenator',
  teamorouter: 'TeamoRouter',
};

/** The models the table lists, with the id each gateway uses for them. */
var MODELS = [
  {
    name: 'GPT-6.2 Astra',
    kodik: 'openai/gpt-6.2-astra',
    tokenator: 'gpt-6.2-astra',
    teamorouter: 'gpt-6.2-astra',
  },
  {
    name: 'GPT-6 Astra',
    kodik: 'openai/gpt-6-astra',
    tokenator: 'gpt-6-astra',
    teamorouter: 'gpt-6-astra',
  },
  {
    name: 'Gemini 4 Neon',
    kodik: 'google/gemini-4-neon',
    tokenator: 'gemini-4-neon',
    teamorouter: 'gemini-4-neon',
  },
  {
    name: 'deepseek/deepseek-v4.1-flash-1017',
    kodik: 'deepseek/deepseek-v4.1-flash-1017',
    tokenator: 'deepseek-v4.1-flash-1017',
    teamorouter: 'deepseek-flash-1017',
  },
  {
    name: 'GLM 5.3 Flash',
    kodik: 'z-ai/glm-5.3-flash',
    tokenator: 'glm-5.3-flash',
    teamorouter: 'glm-5.3-flash',
  },
  {
    name: 'GLM 5.4',
    kodik: 'z-ai/glm-5.4',
    tokenator: 'glm-5.4',
    teamorouter: 'glm-5.4',
  },
];

var DEFAULT_SETTINGS = {
  refreshHours: 24,
  usdRub: null,
  kodikMarkupPercent: 10,
  teamorouterMarkupPercent: 0,
  tokenatorPackageMln: 100,
  tokenatorRubPerMln: null,
};

/* ------------------------------ small helpers ----------------------------- */

function message(error) {
  return error instanceof Error ? error.message : String(error);
}

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function finite(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim().length > 0) {
    var parsed = Number(value.replace(',', '.'));
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function round(value, digits) {
  var factor = Math.pow(10, typeof digits === 'number' ? digits : 4);
  return Math.round(value * factor) / factor;
}

function strings(value) {
  if (!Array.isArray(value)) return [];
  var out = [];
  for (var index = 0; index < value.length; index += 1) {
    var name = text(value[index]);
    if (name.length > 0 && out.indexOf(name) === -1) out.push(name);
  }
  return out;
}

/** A `<script type="application/json" id="…">` payload, or null when there is none. */
function embeddedJson(html, id) {
  var pattern = new RegExp('<script[^>]*id="' + id + '"[^>]*>([\\s\\S]*?)</script>', 'i');
  var match = pattern.exec(html);
  if (!match || !match[1]) return null;
  try {
    return JSON.parse(match[1]);
  } catch (error) {
    void error;
    return null;
  }
}

/* -------------------------------- settings -------------------------------- */

function integer(value, fallback, min, max) {
  var raw = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(raw)) return fallback;
  return Math.min(max, Math.max(min, Math.round(raw)));
}

/** A setting written as text: empty means "work it out yourself". */
function numberOrNull(value) {
  var raw =
    typeof value === 'number'
      ? value
      : typeof value === 'string'
        ? Number(value.replace(',', '.'))
        : NaN;
  return Number.isFinite(raw) && raw > 0 ? raw : null;
}

function readSettings(raw) {
  var values = raw && typeof raw === 'object' ? raw : {};
  return {
    refreshHours: integer(values.refreshHours, DEFAULT_SETTINGS.refreshHours, 1, 720),
    usdRub: numberOrNull(values.usdRub),
    kodikMarkupPercent: integer(
      values.kodikMarkupPercent,
      DEFAULT_SETTINGS.kodikMarkupPercent,
      0,
      200,
    ),
    teamorouterMarkupPercent: integer(
      values.teamorouterMarkupPercent,
      DEFAULT_SETTINGS.teamorouterMarkupPercent,
      0,
      200,
    ),
    tokenatorPackageMln: integer(
      values.tokenatorPackageMln,
      DEFAULT_SETTINGS.tokenatorPackageMln,
      1,
      5000,
    ),
    tokenatorRubPerMln: numberOrNull(values.tokenatorRubPerMln),
  };
}

/* -------------------------------- parsing --------------------------------- */

/** Kodik's `?q=` answer into `id -> dollars per 1M tokens`. */
function parseKodikCatalog(raw) {
  var prices = new Map();
  var items = Array.isArray(raw && raw.items) ? raw.items : Array.isArray(raw) ? raw : [];
  for (var index = 0; index < items.length; index += 1) {
    var card = items[index];
    if (!card || typeof card !== 'object') continue;
    var id = text(card.id);
    var input = finite(card.input_price_per_1m);
    var output = finite(card.output_price_per_1m);
    if (id.length === 0 || input === null || output === null) continue;
    if ((text(card.price_currency) || 'USD') !== 'USD') continue;
    prices.set(id, { input: input, output: output });
  }
  return prices;
}

/** TeamoRouter's price list into `id -> dollars per 1M`, with its suppliers. */
function parseTeamoPricing(raw) {
  var prices = new Map();
  var list = Array.isArray(raw && raw.models) ? raw.models : Array.isArray(raw) ? raw : [];
  for (var index = 0; index < list.length; index += 1) {
    var card = list[index];
    if (!card || typeof card !== 'object') continue;
    var id = text(card.id);
    var cost = card.cost && typeof card.cost === 'object' ? card.cost : {};
    var input = finite(cost.input);
    var output = finite(cost.output);
    if (id.length === 0 || input === null || output === null) continue;
    prices.set(id, { input: input, output: output, suppliers: strings(card.suppliers) });
  }
  return prices;
}

/** One Tokenator model page: its universal-token multipliers. */
function parseTokenatorModel(html) {
  var card = embeddedJson(html, 'tk-model');
  if (!card || typeof card !== 'object') return null;
  var id = text(card.id);
  if (id.length === 0) return null;
  var input =
    finite(card.token_multiplier_max) !== null
      ? finite(card.token_multiplier_max)
      : finite(card.token_multiplier_min) !== null
        ? finite(card.token_multiplier_min)
        : finite(card.token_multiplier);
  if (input === null) return null;
  var output =
    finite(card.output_multiplier_max) !== null
      ? finite(card.output_multiplier_max)
      : finite(card.output_multiplier_min) !== null
        ? finite(card.output_multiplier_min)
        : input;
  var providers = [];
  var list = Array.isArray(card.providers) ? card.providers : [];
  for (var index = 0; index < list.length; index += 1) {
    var item = list[index];
    var name = item && typeof item === 'object' ? text(item.name) : '';
    if (name.length > 0 && providers.indexOf(name) === -1) providers.push(name);
  }
  return {
    id: id,
    name: text(card.display_name) || id,
    inputMultiplier: input,
    outputMultiplier: output,
    providers: providers,
  };
}

/** The universal token packages a Tokenator page lists, cheapest first. */
function parseTokenatorPackages(html) {
  var boot = embeddedJson(html, 'tk-acct-boot');
  var landing = embeddedJson(html, 'tk-landing-data');
  var list = [];
  if (boot && Array.isArray(boot.catalog)) list = boot.catalog;
  else if (landing && Array.isArray(landing.products)) list = landing.products;

  var packages = [];
  for (var index = 0; index < list.length; index += 1) {
    var product = list[index];
    if (!product || typeof product !== 'object') continue;
    var priceRub = finite(product.price_rub);
    var tokenLimit = finite(product.token_limit);
    if (priceRub === null || tokenLimit === null) continue;
    if (priceRub <= 0 || tokenLimit <= 0) continue;
    packages.push({
      priceRub: priceRub,
      tokenLimit: tokenLimit,
      category: text(product.category),
    });
  }
  return packages.sort(function (left, right) {
    return left.tokenLimit - right.tokenLimit;
  });
}

/** The package the base price comes from, or null when the catalogue lacks it. */
function pickPackage(packages, packageMln) {
  var wanted = Math.round(packageMln * 1000000);
  var exact = packages.filter(function (entry) {
    return entry.tokenLimit === wanted;
  });
  if (exact.length === 0) return null;
  // `llm` is the universal API package; combos add image and video generations.
  for (var index = 0; index < exact.length; index += 1) {
    if (exact[index].category === 'llm' || exact[index].category === '') return exact[index];
  }
  return exact[0];
}

/** The Central Bank daily quote: roubles per dollar, and the day it belongs to. */
function parseCbr(raw) {
  var usd = raw && raw.Valute && raw.Valute.USD ? raw.Valute.USD : null;
  var value = usd ? finite(usd.Value) : null;
  if (value === null || value <= 0) return null;
  return { usdRub: value, date: text(raw.Date).slice(0, 10) };
}

/* -------------------------------- network --------------------------------- */

/** One HTTPS request through the host; the sandbox never opens a socket itself. */
function requestText(nest, url) {
  return Promise.resolve()
    .then(function () {
      return nest.net.httpsRequest({
        url: url,
        method: 'GET',
        headers: {
          accept: 'application/json,text/html;q=0.9,*/*;q=0.8',
          'user-agent': 'nest-model-prices/0.1',
        },
      });
    })
    .then(function (response) {
      if (!response || typeof response.status !== 'number') {
        throw new Error('no response');
      }
      if (response.status < 200 || response.status >= 300) {
        throw new Error('HTTP ' + response.status);
      }
      return typeof response.text === 'string' ? response.text : '';
    });
}

function requestJson(nest, url) {
  return requestText(nest, url).then(function (body) {
    return JSON.parse(body);
  });
}

/** A source's status line: how many models answered, and the first failure. */
function sourceOf(failures, answered, found) {
  return {
    status: failures.length === 0 ? 'ok' : answered === 0 ? 'error' : 'partial',
    message:
      failures.length === 0
        ? found + ' of ' + MODELS.length + ' models in the catalogue'
        : found + ' of ' + MODELS.length + ' in the catalogue; ' + failures[0],
  };
}

/* ------------------------------- catalogues -------------------------------- */

/** Kodik: one small `?q=` request per model, because the catalogue is huge. */
function loadKodik(nest) {
  var prices = new Map();
  var failures = [];
  var answered = 0;
  var work = MODELS.map(function (model) {
    if (model.kodik.length === 0) return Promise.resolve();
    var url = KODIK_CATALOG_URL + '?q=' + encodeURIComponent(model.kodik) + '&limit=50';
    return requestJson(nest, url).then(
      function (raw) {
        answered += 1;
        var hit = parseKodikCatalog(raw).get(model.kodik);
        if (hit) prices.set(model.kodik, hit);
      },
      function (error) {
        failures.push(model.kodik + ': ' + message(error));
      },
    );
  });
  return Promise.all(work).then(function () {
    return { prices: prices, source: sourceOf(failures, answered, prices.size) };
  });
}

/** TeamoRouter: the whole price list is one JSON document. */
function loadTeamo(nest) {
  return requestJson(nest, TEAMO_PRICING_URL).then(
    function (raw) {
      var prices = parseTeamoPricing(raw);
      return {
        prices: prices,
        source: {
          status: prices.size === 0 ? 'error' : 'ok',
          message:
            prices.size === 0
              ? 'the price list is empty'
              : prices.size + ' models priced by the gateway',
        },
      };
    },
    function (error) {
      return {
        prices: new Map(),
        source: { status: 'error', message: message(error) },
      };
    },
  );
}

/** Tokenator: a page per model, plus the package list any page carries. */
function loadTokenator(nest) {
  var cards = new Map();
  var packages = [];
  var failures = [];
  var answered = 0;

  var takePackages = function (html) {
    if (packages.length > 0) return;
    packages = parseTokenatorPackages(html);
  };

  var index = requestText(nest, TOKENATOR_MODELS_URL).then(takePackages, function (error) {
    failures.push('index: ' + message(error));
  });

  var pages = MODELS.map(function (model) {
    if (model.tokenator.length === 0) return Promise.resolve();
    var url = TOKENATOR_MODELS_URL + '/' + encodeURIComponent(model.tokenator);
    return requestText(nest, url).then(
      function (html) {
        answered += 1;
        takePackages(html);
        var card = parseTokenatorModel(html);
        if (card) cards.set(card.id, card);
      },
      function (error) {
        failures.push(model.tokenator + ': ' + message(error));
      },
    );
  });

  return Promise.all([index].concat(pages)).then(function () {
    return {
      cards: cards,
      packages: packages,
      source: sourceOf(failures, answered, cards.size),
    };
  });
}

/** The USD/RUB rate: the user's own figure first, the Central Bank second. */
function loadRate(nest, settings) {
  if (settings.usdRub !== null && settings.usdRub > 0) {
    return Promise.resolve({
      usdRub: round(settings.usdRub, 4),
      date: '',
      source: 'setting',
      message: '',
    });
  }
  return requestJson(nest, CBR_URL).then(
    function (raw) {
      var quote = parseCbr(raw);
      if (!quote) throw new Error('the Central Bank answer carries no USD rate');
      return { usdRub: quote.usdRub, date: quote.date, source: 'cbr', message: '' };
    },
    function (error) {
      return { usdRub: null, date: '', source: 'none', message: message(error) };
    },
  );
}

/* --------------------------------- report --------------------------------- */

function price(input, output) {
  var inputRub = round(input);
  var outputRub = round(output);
  return { input: inputRub, output: outputRub, sum: round(inputRub + outputRub) };
}

function usdPrice(usd, rubPerUsd) {
  if (rubPerUsd === null) return null;
  return price(usd.input * rubPerUsd, usd.output * rubPerUsd);
}

/** Cheapest and dearest of the gateways that answered, and the gap between them. */
function compare(prices) {
  var answered = [];
  for (var index = 0; index < PROVIDERS.length; index += 1) {
    var provider = PROVIDERS[index];
    if (prices[provider]) answered.push({ provider: provider, sum: prices[provider].price.sum });
  }
  if (answered.length < 2) {
    return {
      cheapest: answered.length === 1 ? answered[0].provider : null,
      saving: null,
      gap: null,
    };
  }
  var cheapest = answered[0];
  var dearest = answered[0];
  for (var other = 1; other < answered.length; other += 1) {
    if (answered[other].sum < cheapest.sum) cheapest = answered[other];
    if (answered[other].sum > dearest.sum) dearest = answered[other];
  }
  var saving = round(dearest.sum - cheapest.sum);
  return {
    cheapest: cheapest.provider,
    saving: saving,
    gap: cheapest.sum > 0 ? round(dearest.sum / cheapest.sum, 2) : null,
  };
}

/** Every model with each gateway's price in roubles, and which gateway wins. */
function buildModels(input) {
  return MODELS.map(function (model) {
    var notes = [];

    var kodikUsd = input.kodik.get(model.kodik);
    var kodik = kodikUsd ? usdPrice(kodikUsd, input.rates.kodik) : null;
    if (!kodikUsd) notes.push('Kodik: not in the catalogue');
    else if (!kodik) notes.push('Kodik: no USD/RUB rate');

    var teamoUsd = input.teamorouter.get(model.teamorouter);
    var teamo = teamoUsd ? usdPrice(teamoUsd, input.rates.teamorouter) : null;
    if (!teamoUsd) notes.push('TeamoRouter: not in the catalogue');
    else if (!teamo) notes.push('TeamoRouter: no USD/RUB rate');

    var card = input.tokenator.get(model.tokenator);
    var tokenator =
      card && input.rates.tokenatorBase !== null
        ? price(
            card.inputMultiplier * input.rates.tokenatorBase,
            card.outputMultiplier * input.rates.tokenatorBase,
          )
        : null;
    if (!card) notes.push('Tokenator: not in the catalogue');
    else if (!tokenator) notes.push('Tokenator: no package price');

    var prices = {
      kodik: kodik ? { price: kodik, upstreams: [] } : null,
      tokenator: tokenator ? { price: tokenator, upstreams: card ? card.providers : [] } : null,
      teamorouter: teamo ? { price: teamo, upstreams: teamoUsd ? teamoUsd.suppliers : [] } : null,
    };

    var comparison = compare(prices);
    return {
      name: model.name,
      prices: prices,
      cheapest: comparison.cheapest,
      saving: comparison.saving,
      gap: comparison.gap,
      notes: notes,
    };
  });
}

/** Everything the panel shows: three catalogues, the rate, and the comparison. */
function loadReport(nest, settings, now) {
  return Promise.all([
    loadKodik(nest),
    loadTokenator(nest),
    loadTeamo(nest),
    loadRate(nest, settings),
  ]).then(function (results) {
    var kodik = results[0];
    var tokenator = results[1];
    var teamo = results[2];
    var rate = results[3];

    var kodikRate =
      rate.usdRub === null ? null : round(rate.usdRub * (1 + settings.kodikMarkupPercent / 100), 4);
    var teamoRate =
      rate.usdRub === null
        ? null
        : round(rate.usdRub * (1 + settings.teamorouterMarkupPercent / 100), 4);

    var chosen = pickPackage(tokenator.packages, settings.tokenatorPackageMln);
    var fromPackage = chosen ? chosen.priceRub / (chosen.tokenLimit / 1000000) : null;
    var basePrice =
      settings.tokenatorRubPerMln !== null && settings.tokenatorRubPerMln > 0
        ? settings.tokenatorRubPerMln
        : fromPackage;

    return {
      updatedAt: now,
      models: buildModels({
        kodik: kodik.prices,
        teamorouter: teamo.prices,
        tokenator: tokenator.cards,
        rates: { kodik: kodikRate, teamorouter: teamoRate, tokenatorBase: basePrice },
      }),
      rate: {
        usdRub: rate.usdRub === null ? null : round(rate.usdRub, 4),
        date: rate.date,
        source: rate.source,
        message: rate.message,
        kodik: { rubPerUsd: kodikRate, markupPercent: settings.kodikMarkupPercent },
        teamorouter: { rubPerUsd: teamoRate, markupPercent: settings.teamorouterMarkupPercent },
      },
      tokenator: {
        packageMln: settings.tokenatorPackageMln,
        packageRub: chosen ? chosen.priceRub : null,
        baseRubPerMln: basePrice === null ? null : round(basePrice, 4),
        source:
          settings.tokenatorRubPerMln !== null && settings.tokenatorRubPerMln > 0
            ? 'setting'
            : fromPackage !== null
              ? 'package'
              : 'none',
      },
      sources: {
        kodik: kodik.source,
        tokenator: tokenator.source,
        teamorouter: teamo.source,
      },
      stale: false,
    };
  });
}

/* --------------------------------- cache ---------------------------------- */

/** A copy from an older build may miss gateways or fields; better to refetch. */
function looksLikeReport(value) {
  if (!value || typeof value !== 'object') return false;
  if (typeof value.updatedAt !== 'number') return false;
  if (!Array.isArray(value.models)) return false;
  if (!value.sources || typeof value.sources !== 'object') return false;
  if (!value.rate || !value.tokenator) return false;
  for (var index = 0; index < PROVIDERS.length; index += 1) {
    if (!value.sources[PROVIDERS[index]]) return false;
  }
  return true;
}

function readCache(nest) {
  return Promise.resolve()
    .then(function () {
      return nest.storage.get(CACHE_KEY);
    })
    .then(function (stored) {
      if (!stored || typeof stored !== 'object') return null;
      if (typeof stored.at !== 'number' || !looksLikeReport(stored.report)) return null;
      return { at: stored.at, report: stored.report };
    })
    .catch(function (error) {
      void error;
      return null;
    });
}

function writeCache(nest, cache) {
  return Promise.resolve()
    .then(function () {
      return nest.storage.set(CACHE_KEY, cache);
    })
    .catch(function (error) {
      // A failed write only costs a refetch next time.
      void error;
    });
}

/* ------------------------------- formatting -------------------------------- */

/** `1 234,5 ₽`; `—` when there is no price. */
function rub(value) {
  if (value === null || typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    return '—';
  }
  if (value === 0) return '0 ₽';
  if (value < 0.1) return value.toFixed(3).replace('.', ',') + ' ₽';
  if (value < 10) return value.toFixed(2).replace('.', ',') + ' ₽';
  if (value < 100) return value.toFixed(1).replace('.', ',') + ' ₽';
  return String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ' ') + ' ₽';
}

/** `28.11.2026 14:05` in the machine's own zone. */
function stamp(at) {
  var date = new Date(at);
  var day = String(date.getDate()).padStart(2, '0');
  var month = String(date.getMonth() + 1).padStart(2, '0');
  var hours = String(date.getHours()).padStart(2, '0');
  var minutes = String(date.getMinutes()).padStart(2, '0');
  return day + '.' + month + '.' + date.getFullYear() + ' ' + hours + ':' + minutes;
}

function rateValue(report) {
  if (report.rate.usdRub === null) return '—';
  return (
    report.rate.usdRub.toFixed(2) + ' ₽/$' + (report.rate.source === 'setting' ? ' (own)' : '')
  );
}

/** One gateway's rouble cell: 1M input + 1M output, right-aligned. */
function cell(quote) {
  return quote ? Number(quote.price.sum.toFixed(2)) : '—';
}

function pricedCount(report) {
  return report.models.filter(function (model) {
    return PROVIDERS.some(function (provider) {
      return model.prices[provider] !== null;
    });
  }).length;
}

/** The package the Tokenator column is computed from, in roubles. */
function tokenatorLine(report) {
  var base = report.tokenator.baseRubPerMln;
  if (base === null) return 'Tokenator: no package price found, its column stays empty';
  if (report.tokenator.source === 'setting') {
    return 'Tokenator: 1M universal tokens = ' + rub(base) + ' (set by hand)';
  }
  return (
    'Tokenator: ' +
    rub(report.tokenator.packageRub) +
    ' for ' +
    report.tokenator.packageMln +
    'M tokens = ' +
    rub(base) +
    ' per 1M universal tokens'
  );
}

function sourceLine(report) {
  var parts = PROVIDERS.map(function (provider) {
    return PROVIDER_LABEL[provider] + ': ' + report.sources[provider].status;
  });
  return parts.join(' · ') + (report.stale ? ' · serving the stored report' : '');
}

function buildNodes(report) {
  var rows = report.models.map(function (model) {
    return {
      model: model.name,
      kodik: cell(model.prices.kodik),
      tokenator: cell(model.prices.tokenator),
      teamorouter: cell(model.prices.teamorouter),
      best: model.cheapest === null ? '—' : PROVIDER_LABEL[model.cheapest],
    };
  });

  return [
    { type: 'text', text: 'Token prices per 1M tokens', variant: 'title' },
    {
      type: 'text',
      text: 'Each gateway column is 1M input + 1M output in roubles. The Best column names the cheapest gateway for that model.',
      variant: 'caption',
      tone: 'muted',
    },
    {
      type: 'stack',
      direction: 'horizontal',
      gap: 'md',
      children: [
        { type: 'indicator', label: 'USD/RUB', value: rateValue(report), tone: 'accent' },
        {
          type: 'indicator',
          label: 'Updated',
          value: stamp(report.updatedAt),
          tone: report.stale ? 'warn' : 'success',
        },
      ],
    },
    { type: 'text', text: sourceLine(report), variant: 'caption', tone: 'muted' },
    { type: 'text', text: tokenatorLine(report), variant: 'caption', tone: 'muted' },
    { type: 'divider' },
    {
      type: 'table',
      columns: [
        { key: 'model', label: 'Model' },
        { key: 'kodik', label: 'Kodik', align: 'right' },
        { key: 'tokenator', label: 'Tokenator', align: 'right' },
        { key: 'teamorouter', label: 'TeamoRouter', align: 'right' },
        { key: 'best', label: 'Best' },
      ],
      rows: rows,
      emptyText: 'No prices yet: press Refresh prices.',
    },
    { type: 'divider' },
    {
      type: 'stack',
      direction: 'horizontal',
      gap: 'sm',
      children: [
        {
          type: 'button',
          label: 'Refresh prices',
          command: 'model-prices.refresh',
          variant: 'primary',
        },
      ],
    },
  ];
}

/** Draws the panel and the status bar item from one report. */
function render(nest, report) {
  nest.panels.set('prices', buildNodes(report));

  var count = pricedCount(report);
  nest.statusBar.set({
    id: 'model-prices.status',
    text: count === 0 ? 'Prices: offline' : 'Prices: ' + count + ' models',
    tooltip: 'Click to refresh model prices',
    command: 'model-prices.refresh',
    tone: count === 0 ? 'warn' : report.stale ? 'warn' : 'neutral',
  });
}

/* -------------------------------- activate -------------------------------- */

/** The run in flight, so the panel button and the palette command share it. */
var pending = null;

/** A stored report with yesterday's numbers and today's source status. */
function staleCopy(cached, sources) {
  return {
    updatedAt: cached.report.updatedAt,
    models: cached.report.models,
    rate: cached.report.rate,
    tokenator: cached.report.tokenator,
    sources: sources === null ? cached.report.sources : sources,
    stale: true,
  };
}

/** Asks every gateway, and falls back to the stored copy when they all fail. */
function load(nest, force) {
  return Promise.resolve()
    .then(function () {
      return nest.settings.get();
    })
    .catch(function () {
      return {};
    })
    .then(function (raw) {
      var settings = readSettings(raw);
      return readCache(nest).then(function (cached) {
        var now = Date.now();
        if (!force && cached && now - cached.at < settings.refreshHours * 3600000) {
          return cached.report;
        }
        return loadReport(nest, settings, now).then(
          function (fresh) {
            var allFailed = PROVIDERS.every(function (provider) {
              return fresh.sources[provider].status === 'error';
            });
            if (allFailed && cached) {
              nest.notifications.show('Model Prices', 'Refresh failed, showing the stored prices');
              return staleCopy(cached, fresh.sources);
            }
            return writeCache(nest, { at: now, report: fresh }).then(function () {
              return fresh;
            });
          },
          function (error) {
            if (!cached) throw error;
            nest.notifications.show('Model Prices', 'Refresh failed, showing the stored prices');
            return staleCopy(cached, null);
          },
        );
      });
    });
}

/** The current report; concurrent callers wait for the same run. */
function report(nest, force) {
  if (pending) return pending;
  pending = load(nest, force).then(
    function (value) {
      pending = null;
      return value;
    },
    function (error) {
      pending = null;
      throw error;
    },
  );
  return pending;
}

/** The panel when neither the network nor the storage has a single price. */
function renderOffline(nest, error) {
  nest.panels.set('prices', [
    { type: 'text', text: 'Token prices per 1M tokens', variant: 'title' },
    {
      type: 'text',
      text: 'No prices could be loaded and no stored report exists: ' + message(error),
      tone: 'danger',
    },
    {
      type: 'stack',
      direction: 'horizontal',
      gap: 'sm',
      children: [
        {
          type: 'button',
          label: 'Refresh prices',
          command: 'model-prices.refresh',
          variant: 'primary',
        },
      ],
    },
  ]);
  nest.statusBar.set({
    id: 'model-prices.status',
    text: 'Prices: offline',
    tooltip: 'Click to refresh model prices',
    command: 'model-prices.refresh',
    tone: 'warn',
  });
}

/** Paints the stored report at once, then the fresh one when it arrives. */
function start(nest) {
  readCache(nest).then(function (cached) {
    if (cached) render(nest, cached.report);
  });
  report(nest, false).then(
    function (fresh) {
      render(nest, fresh);
    },
    function (error) {
      renderOffline(nest, error);
    },
  );
}

module.exports = {
  activate: function (nest) {
    nest.commands.register('model-prices.refresh', function () {
      return report(nest, true).then(function (fresh) {
        render(nest, fresh);
      });
    });

    start(nest);
  },
};
