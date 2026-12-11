import { html } from '../../../packages/wire-node/src/index.mjs';
import { paths } from '../routes/TicketingPaths.mjs';

const timestamp = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' });

function date(value) {
  return html`<time datetime="${new Date(value).toISOString()}">${timestamp.format(value)} UTC</time>`;
}

function shows(rows, phase, empty) {
  if (!rows.length) return html`<p class="public-empty">${empty}</p>`;
  return html`<ul class="public-article-list">${rows.map(row => html`<li data-show-phase="${phase}">
    <h3><a href="${paths.event(row.id)}">${row.title}</a></h3><p>${row.venue}</p><p>Starts ${date(row.startsAt)}${row.endsAt != null ? html` · Ends ${date(row.endsAt)}` : ''}</p></li>`)}</ul>`;
}

export function publicShows(ctx) {
  const schedule = ctx.auth.ticketing.publicSchedule();
  return html`<section class="public-prose" data-public-shows aria-labelledby="public-shows-heading">
    <div class="public-section-heading"><div><p class="eyebrow">EVENT TICKETING</p><h2 id="public-shows-heading">Show schedule</h2></div><a href="${paths.catalog}">View tickets</a></div>
    <div class="public-columns"><section><div class="public-section-heading"><h3>Now showing</h3></div>
      ${shows(schedule.current, 'now', 'No show is in progress right now.')}</section>
      <section><div class="public-section-heading"><h3>Upcoming shows</h3></div>${shows(schedule.upcoming, 'upcoming', 'No upcoming shows are scheduled.')}</section></div>
    <p class="muted">Status is based on the scheduled start and end times.</p></section>`;
}
