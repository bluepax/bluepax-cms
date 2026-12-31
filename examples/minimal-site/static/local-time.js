// Writes the times of the page again in the visitor's time zone. The CMS delivers UTC and the
// server renders UTC, so the HTML is the same for everybody and may be cached; the browser knows
// the zone of its device. No address is looked up and no location is asked for. Without
// JavaScript the times stay in UTC. The formats are those of src/lib/format.ts.
/* global document */
for (const element of document.querySelectorAll('time[data-local]')) {
  const date = new Date(element.dateTime);
  if (Number.isNaN(date.getTime())) continue;
  const lang = element.closest('[lang]')?.lang || undefined;
  const format =
    element.dataset.local === 'time'
      ? { dateStyle: 'medium', timeStyle: 'long' }
      : { dateStyle: 'long' };
  element.textContent = new Intl.DateTimeFormat(lang, format).format(date);
}
