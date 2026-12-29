const $ = id => document.getElementById(id);
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const tools = $('research-tools');
const select = $('research-company');
const follow = $('research-follow');
const slider = $('research-chart-day');
const alertForm = $('research-alert-form');
const stop = $('research-alert-stop');
let state;
let request;
let generation = 0;
let workingGeneration = -1;

export function resetResearchTools() {
  generation += 1;
  request = undefined;
  state = undefined;
  tools.hidden = true;
  tools.removeAttribute('aria-busy');
  select.disabled = false;
  $('research-tools-privacy').hidden = true;
  $('research-company-panel').hidden = true;
  $('research-tools-message').textContent = '';
  alertForm.reset();
}

export async function loadResearchTools(api) {
  request = api;
  tools.hidden = false;
  $('research-tools-privacy').hidden = false;
  await run(fetchCompany);
}

async function run(task) {
  if (!request || workingGeneration === generation) return;
  const currentGeneration = generation;
  const api = request;
  workingGeneration = currentGeneration;
  tools.setAttribute('aria-busy', 'true');
  select.disabled = true;
  $('research-tools-message').textContent = '';
  try {
    await task(api, currentGeneration);
  } catch (error) {
    if (currentGeneration === generation) $('research-tools-message').textContent = error.message || 'Research tools are unavailable.';
  } finally {
    if (workingGeneration === currentGeneration) workingGeneration = -1;
    if (currentGeneration === generation) {
      tools.removeAttribute('aria-busy');
      select.disabled = false;
    }
  }
}

async function fetchCompany(api, currentGeneration, symbol) {
  if (currentGeneration !== generation) return;
  const result = await api('research-tools' + (symbol ? '?' + new URLSearchParams({ symbol }) : ''));
  if (currentGeneration !== generation) return;
  state = result;
  render();
}

function link(label, url) {
  const a = document.createElement('a');
  a.textContent = label;
  a.href = url;
  return a;
}

function render() {
  const { chart, companies, alerts } = state;
  $('research-company-panel').hidden = !chart;
  if (!chart) {
    $('research-tools-message').textContent = 'Company coverage will appear here when the first chart is published.';
    return;
  }
  select.replaceChildren(...companies.map(company => {
    const option = document.createElement('option');
    option.value = company.symbol;
    option.textContent = `${company.symbol} · ${company.name}`;
    return option;
  }));
  select.value = chart.symbol;
  follow.textContent = chart.followed ? `Unfollow ${chart.symbol}` : `Follow ${chart.symbol}`;
  const followed = companies.filter(company => company.followed).map(company => company.symbol);
  $('research-follows').textContent = followed.length ? `Following ${followed.join(', ')}` : 'Your watchlist is empty.';
  $('research-history').hidden = !chart.prices.length;
  $('research-no-prices').hidden = !!chart.prices.length;
  const externalChart = $('research-external-chart');
  externalChart.hidden = !!chart.prices.length || !chart.externalChartUrl;
  externalChart.replaceChildren();
  if (!externalChart.hidden) externalChart.append(link(`View ${chart.symbol} chart on the provider’s site`, chart.externalChartUrl));
  if (chart.prices.length) {
    slider.max = String(chart.prices.length - 1);
    slider.value = slider.max;
    slider.disabled = chart.prices.length === 1;
    const source = $('research-chart-source');
    source.replaceChildren('Source: ', chart.sourceUrl ? link(chart.sourceName, chart.sourceUrl) : chart.sourceName,
      ` · Historical USD closes through ${chart.prices.at(-1).day}`);
    drawChart();
  }
  $('research-no-events').hidden = !!chart.events.length;
  $('research-events').replaceChildren(...chart.events.map(event => {
    const item = document.createElement('li');
    const date = document.createElement('time');
    date.dateTime = event.day;
    date.textContent = event.day;
    item.append(date, ' · ', event.headline, ' · ',
      link('Read edition', '/?' + new URLSearchParams({ edition: event.edition }) + '#research'));
    if (event.sourceUrl) item.append(' · ', link('Original source', event.sourceUrl));
    return item;
  }));
  alertForm.hidden = alerts.enabled || !alerts.deliveryAvailable;
  stop.hidden = !alerts.enabled;
  $('research-alert-email').value = alerts.email;
  $('research-alert-consent').checked = false;
  $('research-alert-status').textContent = alerts.enabled
    ? (alerts.deliveryAvailable ? `Watchlist email is enabled for ${alerts.email}.` : 'Watchlist email is enabled. Sending is currently paused.')
    : (alerts.deliveryAvailable ? 'Watchlist email is off.' : 'Watchlist email is currently unavailable.');
}

function drawChart() {
  const { prices, events } = state.chart;
  const selected = Number(slider.value);
  const point = prices[selected];
  const price = usd.format(point.closeCents / 100);
  const headlines = events.filter(event => event.day === point.day).map(event => event.headline);
  const summary = `${point.day} · ${price}${headlines.length ? ' · ' + headlines.join(' / ') : ''}`;
  $('research-chart-value').textContent = summary;
  slider.setAttribute('aria-valuetext', summary);
  const canvas = $('research-chart');
  const context = canvas.getContext('2d');
  if (!context) return;
  const eventDays = new Set(events.map(event => event.day));
  const closes = prices.map(day => day.closeCents);
  const min = Math.min(...closes);
  const max = Math.max(...closes);
  const x = i => prices.length === 1 ? canvas.width / 2 : 80 + i * (canvas.width - 102) / (prices.length - 1);
  const y = value => max === min ? canvas.height / 2 : 24 + (max - value) * (canvas.height - 56) / (max - min);
  context.clearRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = '#cedcea';
  context.font = '14px system-ui';
  context.fillText(usd.format(max / 100), 12, 22);
  if (max !== min) context.fillText(usd.format(min / 100), 12, canvas.height - 22);
  context.beginPath();
  context.strokeStyle = '#a6edcf';
  context.lineWidth = 2;
  prices.forEach((day, i) => {
    if (i === 0) context.moveTo(x(i), y(day.closeCents));
    else context.lineTo(x(i), y(day.closeCents));
  });
  context.stroke();
  prices.forEach((day, i) => {
    if (!eventDays.has(day.day) && i !== selected) return;
    context.beginPath();
    context.fillStyle = i === selected ? '#eef5f8' : '#ffbd79';
    context.arc(x(i), y(day.closeCents), i === selected ? 6 : 4, 0, Math.PI * 2);
    context.fill();
  });
}

select.addEventListener('change', () => run(async (api, currentGeneration) => {
  try { await fetchCompany(api, currentGeneration, select.value); }
  catch (error) {
    if (currentGeneration === generation && state?.chart) select.value = state.chart.symbol;
    throw error;
  }
}));
slider.addEventListener('input', drawChart);
follow.addEventListener('click', () => run(async (api, currentGeneration) => {
  const { symbol, followed } = state.chart;
  await api('research-watchlist', { symbol, follow: !followed });
  await fetchCompany(api, currentGeneration, symbol);
}));
alertForm.addEventListener('submit', event => {
  event.preventDefault();
  if (!$('research-alert-consent').checked) return;
  run(async (api, currentGeneration) => {
    const { symbol } = state.chart;
    await api('research-alerts', { enabled: true, email: $('research-alert-email').value });
    await fetchCompany(api, currentGeneration, symbol);
  });
});
stop.addEventListener('click', () => run(async (api, currentGeneration) => {
  const { symbol } = state.chart;
  await api('research-alerts', { enabled: false });
  await fetchCompany(api, currentGeneration, symbol);
}));
