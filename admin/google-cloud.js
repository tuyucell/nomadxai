const mounts = new WeakMap();
const number = new Intl.NumberFormat('en', { maximumFractionDigits: 2 });

const messages = {
  credentials_not_configured: 'Google reporting credentials have not been connected.',
  credentials_rejected: 'Google rejected the reporting credentials.',
  billing_export_not_configured: 'Cloud Billing export to BigQuery has not been connected.',
  permission_or_api_disabled: 'Google API access or reporting permission is unavailable.',
  source_not_found: 'Google reporting source could not be found.',
  rate_limited: 'Google reporting request limit reached.',
  billing_query_incomplete: 'Google billing query did not finish.',
  quota_metrics_unavailable: 'Google quota metrics are unavailable.',
  report_too_large: 'The report exceeded the retrieval limit.',
  source_error: 'Google reporting data could not be retrieved.',
};

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

export function displayedNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? number.format(value) : '—';
}

export function actualCostTotals(costs) {
  if (costs?.status !== 'available' || !Array.isArray(costs.data) || costs.data.length === 0) return null;
  const totals = new Map();
  for (const row of costs.data) {
    if (!/^[A-Z]{3}$/.test(row.currency) || !Number.isFinite(row.net)) return null;
    totals.set(row.currency, (totals.get(row.currency) ?? 0) + row.net);
  }
  return totals;
}

function money(value, currency) {
  if (!Number.isFinite(value) || !/^[A-Z]{3}$/.test(currency)) return '—';
  return new Intl.NumberFormat('en', {
    style: 'currency', currency, minimumFractionDigits: 2, maximumFractionDigits: 4,
  }).format(value);
}

function time(value) {
  if (!value || !Number.isFinite(Date.parse(value))) return '—';
  return new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value));
}

function unavailable(source) {
  return messages[source?.reason] || 'Data unavailable.';
}

function statusNote(source, emptyText) {
  if (source?.status === 'available') return emptyText || '';
  if (source?.status === 'partial') return 'Partial report · some Google quota metrics are unavailable.';
  return unavailable(source);
}

function card(label, value, detail) {
  const item = el('article', undefined, 'mini-metric google-cloud-card');
  item.append(el('small', label), el('strong', value), el('span', detail, 'metric-detail'));
  return item;
}

function panel(title, description) {
  const article = el('article', undefined, 'panel google-cloud-panel');
  const heading = el('div', undefined, 'panel-heading');
  const text = el('div');
  text.append(el('h2', title), el('p', description));
  heading.append(text);
  article.append(heading);
  return article;
}

function table(columns, rows, emptyText) {
  const scroll = el('div', undefined, 'table-scroll');
  const element = el('table');
  const head = el('thead');
  const header = el('tr');
  for (const column of columns) header.append(el('th', column));
  head.append(header);
  const body = el('tbody');
  for (const row of rows) {
    const tr = el('tr');
    for (const cell of row) {
      const td = el('td');
      if (typeof cell === 'string') td.textContent = cell;
      else td.append(cell);
      tr.append(td);
    }
    body.append(tr);
  }
  if (!rows.length) {
    const tr = el('tr');
    const td = el('td', emptyText, 'empty-state');
    td.colSpan = columns.length;
    tr.append(td);
    body.append(tr);
  }
  element.append(head, body);
  scroll.append(element);
  return scroll;
}

function usageMeter(used, limit) {
  const wrapper = el('div', undefined, 'google-quota-meter');
  wrapper.append(el('span', `${displayedNumber(used)} / ${displayedNumber(limit)}`));
  if (Number.isFinite(used) && Number.isFinite(limit) && limit > 0) {
    const bar = el('progress');
    bar.max = limit;
    bar.value = Math.min(limit, Math.max(0, used));
    bar.setAttribute('aria-label', 'Quota consumption');
    if (used >= limit * 0.8) bar.className = 'quota-warning';
    wrapper.append(bar);
  }
  return wrapper;
}

function localPlaces(places) {
  const section = panel('NomadX Places limits',
    'Server-side request reservations, reset at UTC midnight and at the start of each UTC month.');
  if (places?.status !== 'available' || !places.data) {
    section.append(el('p', 'Application quota data unavailable.', 'empty-state'));
    return section;
  }
  const data = places.data;
  const rows = [
    ['Daily · ' + data.day, data.day_used, data.day_limit],
    ['Monthly · ' + data.month, data.month_used, data.month_limit],
  ];
  section.append(el('p', `Provider ${data.enabled ? 'enabled' : 'disabled'} · ${data.user_daily_search_limit} searches per user per day.`),
    table(['Period', 'Reserved / limit', 'Remaining'], rows.map(([period, used, limit]) =>
      [period, usageMeter(used, limit), displayedNumber(Math.max(0, limit - used))]), 'No application quota data.'));
  return section;
}

export function serviceRows(snapshot) {
  const services = new Map((snapshot?.services?.data ?? []).map(item => [item.id, item.title]));
  const today = snapshot?.requests_today?.data ?? {};
  const month = snapshot?.requests_month?.data ?? {};
  const quotas = quotaRows(snapshot);
  const ids = new Set([...services.keys(), ...Object.keys(today), ...Object.keys(month),
    ...quotas.map(row => row.service)]);
  return [...ids].sort((a, b) => (month[b] ?? -1) - (month[a] ?? -1) || a.localeCompare(b))
    .map(id => ({
      id, title: services.get(id) ?? id,
      enabled: services.has(id) ? 'Enabled' : snapshot?.services?.status === 'available' ? 'Observed' : 'Unknown',
      today: today[id] ?? null, month: month[id] ?? null,
      quotas: quotas.filter(row => row.service === id).length,
    }));
}

export function configuredQuotaUsage(config, telemetry) {
  const unit = config.unit || '';
  const dimensions = Object.keys(config.dimensions ?? {});
  // A default regional bucket applies separately in each region. Its
  // consumption cannot be treated as a single global allowance.
  if (!/\{project\}/.test(unit) || /\{user\}|\{key\}|\{client\}/.test(unit) ||
      dimensions.some(name => name !== 'region' && name !== 'zone')) return null;
  const location = config.dimensions?.region ?? config.dimensions?.zone ?? 'global';
  if (location === 'global' && /\{region\}|\{zone\}/.test(unit)) return null;
  const samePeriod = row => {
    if (/\/(d|day)\//.test(unit)) return row.basis.startsWith('Today') || /^(86400s|86400|1d)$/.test(row.window ?? '');
    if (/\/(min|minute)\//.test(unit)) return row.basis.startsWith('10-minute') || /^(60s|60|1m)$/.test(row.window ?? '');
    return !/\/(s|sec|h|hour|mo|month|week)\//.test(unit) && row.basis === 'Last reported allocation';
  };
  const possible = telemetry.filter(row => row.service === config.service && row.metric === config.metric &&
    row.location === location && row.limit === config.limit &&
    Boolean(row.unlimited) === Boolean(config.unlimited) && samePeriod(row));
  return possible.length === 1 ? possible[0] : null;
}

export function quotaRows(snapshot) {
  const configured = snapshot?.configured_quotas?.data ?? [];
  const telemetry = snapshot?.quotas?.data ?? [];
  const candidates = configured.map(config => ({ config, measured: configuredQuotaUsage(config, telemetry) }));
  const counts = new Map();
  for (const { measured } of candidates) {
    if (measured) counts.set(measured, (counts.get(measured) ?? 0) + 1);
  }
  const consumed = new Set();
  const rows = candidates.map(({ config, measured }) => {
    const match = measured && counts.get(measured) === 1 ? measured : null;
    if (match) consumed.add(match);
    return {
      service: config.service, title: match?.limit_name || config.name, metric: config.metric,
      scope: Object.entries(config.dimensions ?? {}).map(([key, value]) => `${key}: ${value}`).join(', ') || 'Default',
      unit: config.unit, basis: match?.basis, window: match?.window,
      limit: config.limit, unlimited: config.unlimited,
      used: match?.used ?? null, remaining: match?.remaining ?? null,
      observed_at: match?.observed_at, limit_observed_at: match?.limit_observed_at,
      source: match ? 'Service Usage · Monitoring' : 'Service Usage',
    };
  });
  for (const row of telemetry) {
    if (consumed.has(row)) continue;
    rows.push({ ...row, title: row.limit_name, scope: row.location, source: 'Monitoring' });
  }
  return rows.sort((a, b) => a.service.localeCompare(b.service) ||
    (a.title ?? '').localeCompare(b.title ?? '') || a.scope.localeCompare(b.scope));
}

function render(root, payload) {
  const snapshot = payload?.snapshot;
  const billing = snapshot?.billing_status;
  const costs = snapshot?.costs;
  const totals = actualCostTotals(costs);
  const count = snapshot?.services?.status === 'available' ? snapshot.services.data.length : null;
  const summary = el('div', undefined, 'mini-metric-grid google-cloud-summary');
  const billingText = billing?.status === 'available'
    ? billing.data.enabled ? 'Active' : billing.data.linked ? 'Inactive' : 'Unlinked' : 'Unavailable';
  summary.append(
    card('Cloud Billing', billingText, billing?.status === 'available' ?
      'Google project billing status' : unavailable(billing)),
    card('Month-to-date actual net cost',
      totals ? [...totals].map(([currency, amount]) => money(amount, currency)).join(' · ') : 'Unavailable',
      costs?.status === 'available' ? costs.data.length ? 'Usage charges and applied credits' :
        'No billing export rows reported for this month' : unavailable(costs)),
    card('Enabled Google APIs', displayedNumber(count), 'Service Usage inventory'),
    card('Data collected', time(snapshot?.observed_at), snapshot ?
      `${snapshot.month} · Pacific time · refresh at most every 15 min` : 'Awaiting first report'),
  );
  const notice = el('p', '', 'google-cloud-notice');
  notice.setAttribute('role', 'status');
  if (payload?.refreshing) notice.textContent = 'A refresh is in progress. Previously collected data may be displayed.';
  else if (payload?.error) notice.textContent = 'The report could not be refreshed. Previously collected data may be displayed.';
  else if (!snapshot) notice.textContent = 'Waiting for the Google report.';
  else notice.textContent = 'Google API measurements and cost exports can arrive with a delay. Dates and data availability are shown throughout.';

  const apiPanel = panel('Google services and API requests',
    'Completed API requests reported by Cloud Monitoring. A dash indicates missing telemetry.');
  const apiNotes = [snapshot?.services, snapshot?.requests_today, snapshot?.requests_month]
    .map(value => statusNote(value)).filter(Boolean);
  if (apiNotes.length) apiPanel.append(el('p', [...new Set(apiNotes)].join(' '), 'google-cloud-notice'));
  apiPanel.append(table(['Service / API', 'State', 'Today (PT)', 'Month (PT)', 'Quota entries'],
    serviceRows(snapshot).map(row => {
      const name = el('div', undefined, 'google-cloud-service');
      name.append(el('strong', row.title), el('small', row.id));
      return [name, row.enabled, displayedNumber(row.today), displayedNumber(row.month),
        row.quotas ? displayedNumber(row.quotas) : '—'];
    }), 'No Google service records available.'));

  const quotaPanel = panel('Google quota usage and remaining capacity',
    'Effective limits from Service Usage and matching Cloud Monitoring measurements. Quotas without comparable measurements remain visible.');
  const quota = snapshot?.quotas;
  const configured = snapshot?.configured_quotas;
  const quotaNotes = [statusNote(configured), statusNote(quota)].filter(Boolean);
  if (quotaNotes.length) quotaPanel.append(el('p', [...new Set(quotaNotes)].join(' '), 'google-cloud-notice'));
  if (configured?.missing?.length) {
    quotaPanel.append(el('p', 'Quota inventory unavailable for: ' + configured.missing.join(', '),
      'google-cloud-notice'));
  }
  quotaPanel.append(table(['Service / quota', 'Scope and unit', 'Measurement window', 'Usage / limit', 'Remaining', 'Source'],
    quotaRows(snapshot).map(row => {
      const label = el('div', undefined, 'google-cloud-service');
      label.append(el('strong', row.title), el('small', row.service), el('small', row.metric));
      const scope = el('div', undefined, 'google-cloud-service');
      scope.append(el('span', row.scope));
      if (row.unit) scope.append(el('small', row.unit));
      const basis = [row.window, row.basis].filter(Boolean).join(' · ') || '—';
      const sourceLabel = el('div', undefined, 'google-cloud-service');
      sourceLabel.append(el('span', row.source));
      if (row.observed_at) sourceLabel.append(el('small', `Usage · ${time(row.observed_at)}`));
      else if (row.limit_observed_at) sourceLabel.append(el('small', `Limit · ${time(row.limit_observed_at)}`));
      const meter = row.unlimited ? `${displayedNumber(row.used)} / Unlimited` : usageMeter(row.used, row.limit);
      return [label, scope, basis, meter,
        row.unlimited ? 'Unlimited' : displayedNumber(row.remaining), sourceLabel];
    }), 'No quota limits reported by Google.'));

  const costPanel = panel('Actual Google costs by service and SKU',
    'Project usage costs from Cloud Billing export. Gross cost, applied credits and net cost are shown in the billing currency.');
  const costNote = statusNote(costs, costs?.data?.length ? '' : 'No usage cost records have been exported for this period.');
  if (costNote) costPanel.append(el('p', costNote, 'google-cloud-notice'));
  costPanel.append(table(['Service / SKU', 'Billed usage', 'Gross', 'Credits', 'Net cost', 'Exported at'],
    (costs?.data ?? []).map(row => {
      const label = el('div', undefined, 'google-cloud-service');
      label.append(el('strong', row.service), el('small', row.sku));
      return [label, `${displayedNumber(row.usage)} ${row.unit ?? ''}`.trim(),
        money(row.gross, row.currency), money(row.credits, row.currency), money(row.net, row.currency),
        time(row.exported_at)];
    }), 'No actual cost data available.'));
  costPanel.append(el('p', 'Free-tier allowances can be shared across billing-account projects and depend on the SKU. Applied free-tier credits appear in the reported cost records. Quotas with unpublished usage or limits remain unavailable.', 'metric-detail'));
  root.replaceChildren(summary, notice, localPlaces(payload?.places), apiPanel, quotaPanel, costPanel);
}

export function unmountGoogleCloud(root) {
  if (!root) return;
  mounts.delete(root);
  root.replaceChildren();
}

export async function mountGoogleCloud(root, load, ownerId) {
  if (!root) return;
  let session = mounts.get(root);
  if (!session || session.ownerId !== ownerId) {
    unmountGoogleCloud(root);
    session = { ownerId, busy: false };
    mounts.set(root, session);
  }
  if (session.busy) return;
  session.busy = true;
  root.setAttribute('aria-busy', 'true');
  if (!root.children.length) root.append(el('p', 'Loading Google Cloud data…', 'empty-state'));
  try {
    const result = await load();
    if (mounts.get(root) !== session) return;
    render(root, result);
  } catch {
    if (mounts.get(root) === session) {
      root.replaceChildren(el('p', 'Google Cloud dashboard unavailable. Refresh to try again.', 'empty-state'));
    }
  } finally {
    if (mounts.get(root) === session) {
      session.busy = false;
      root.setAttribute('aria-busy', 'false');
    }
  }
}
