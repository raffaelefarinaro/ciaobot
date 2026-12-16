// Sections are newest first. Without JavaScript the whole archive is readable.
(function () {
  var releases = Array.from(document.querySelectorAll('[data-release]'));
  var latest = releases.find(function (item) { return item.id !== 'next'; });
  var picker = document.querySelector('.release-heading select');
  var nav = document.querySelector('.release-nav');
  var group;
  releases.forEach(function (item) {
    var series = item.dataset.release.split('.')[0] + '.x';
    if (item !== latest && item.id !== 'next' && (!group || group.label !== series)) {
      group = document.createElement('optgroup');
      group.label = series;
      picker.append(group);
    }
    var label = item.dataset.release + (item === latest ? ' · Latest' : '');
    (group || picker).append(new Option(label, item.id));
  });
  picker.hidden = false;
  picker.addEventListener('change', function () { location.hash = picker.value; });

  function link(selector, item, prefix, suffix) {
    var anchor = nav.querySelector(selector);
    anchor.hidden = !item;
    if (!item) return;
    anchor.href = '#' + item.id;
    anchor.textContent = prefix + item.dataset.release + suffix;
  }

  function showRelease() {
    var target = document.getElementById(location.hash.slice(1));
    var selected = target && target.closest('[data-release]') || latest;
    var index = releases.indexOf(selected);
    releases.forEach(function (item) {
      item.hidden = item !== selected;
      if (item.hidden) item.querySelectorAll('video').forEach(function (video) { video.pause(); });
    });
    picker.value = selected.id;
    nav.hidden = releases.length < 2;
    link('[data-older]', releases[index + 1], '← Previous: ', '');
    var newer = releases[index - 1];
    link('[data-newer]', newer, newer && newer.id === 'next' ? '' : 'Newer: ', ' →');
    document.title = 'What’s new in ' + selected.dataset.release + ' · Ciaobot';
    if (target && target !== selected && selected.contains(target)) {
      target.scrollIntoView({ behavior: 'instant' });
    } else {
      window.scrollTo({ top: 0, behavior: 'instant' });
    }
  }
  window.addEventListener('hashchange', showRelease);
  showRelease();
})();
