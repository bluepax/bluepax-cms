// Conversion events for the tracking code set in the CMS ("追踪"). Loaded only when tracking is
// on; `data-events` lists the events switched on there. Each one is pushed to `dataLayer`,
// where a GTM container (or custom code) picks it up:
//   im_click     a click on the instant messaging button (`data-track="im_click"`)
//   phone_click  a click on a `tel:` link
//   email_click  a click on a `mailto:` link
//   search       a search results page (`data-track-search` holds the words searched for)
//   inquiry_submit  the page after an inquiry was sent (`data-track-inquiry` holds its ID), once
/* global document, window, Element */
(function () {
  var script = document.currentScript;
  var enabled = ((script && script.getAttribute('data-events')) || '').split(' ');
  var layer = (window.dataLayer = window.dataLayer || []);
  function on(name) {
    return enabled.indexOf(name) !== -1;
  }
  function push(name, details) {
    var entry = { event: name };
    for (var key in details) entry[key] = details[key];
    layer.push(entry);
  }

  document.addEventListener('click', function (event) {
    var link = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (!link) return;
    var href = link.getAttribute('href') || '';
    var name =
      link.getAttribute('data-track') ||
      (href.indexOf('tel:') === 0
        ? 'phone_click'
        : href.indexOf('mailto:') === 0
          ? 'email_click'
          : '');
    if (!name || !on(name)) return;
    push(name, name === 'im_click' ? { channel: link.getAttribute('data-channel') || '' } : {});
  });

  function sent() {
    var page = document.querySelector('[data-track-inquiry]');
    if (!page || !on('inquiry_submit')) return;
    // Opening the page again is no new inquiry.
    var key = 'inquiry:' + page.getAttribute('data-track-inquiry');
    try {
      if (window.sessionStorage.getItem(key)) return;
      window.sessionStorage.setItem(key, '1');
    } catch {
      // No storage: counted each time.
    }
    push('inquiry_submit', {});
  }
  function searched() {
    var results = document.querySelector('[data-track-search]');
    if (results && on('search')) {
      push('search', { search_term: results.getAttribute('data-track-search') || '' });
    }
  }
  function loaded() {
    searched();
    sent();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', loaded);
  else loaded();
})();
