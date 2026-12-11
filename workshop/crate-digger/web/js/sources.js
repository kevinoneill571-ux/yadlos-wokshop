// Where Crate-Digger looks for sounds.
// Each source turns a search into a list of "finds" that all have the same shape:
// { id, source, title, creator, year, duration, license, pageUrl, tracks, trackIndex, resolved }
// Sources that need an API key say so (needsKey) and name the setting it's kept in (keyName).

const STOPWORDS = new Set(('a an and the of with for in on to some sound sounds sample samples ' +
  'loop loops style type kind like that this from by').split(' '));

// Turn "dusty 1970s jazz piano chords" into words + a year range.
function parseQuery(text) {
  let yearFrom = null, yearTo = null;
  let rest = text.toLowerCase();
  const decade = rest.match(/\b(19|20)(\d)0'?s\b/) || rest.match(/\b'?(\d)0'?s\b/);
  if (decade) {
    const start = decade.length === 3 ? Number(decade[1] + decade[2] + '0') : Number('19' + decade[1] + '0');
    yearFrom = start; yearTo = start + 9;
    rest = rest.replace(decade[0], ' ');
  } else {
    const year = rest.match(/\b(19|20)\d\d\b/);
    if (year) { yearFrom = yearTo = Number(year[0]); rest = rest.replace(year[0], ' '); }
  }
  const words = rest.replace(/[^a-z0-9\s-]/g, ' ').split(/\s+/).filter((w) => w && !STOPWORDS.has(w));
  const core = words.filter((w) => !VIBE_WORDS.has(w));
  return { words, core: core.length ? core : words, yearFrom, yearTo };
}

// Words that describe a feel rather than what the record is. Archives rarely tag
// things "dusty", so if a search comes back thin we try again without these.
const VIBE_WORDS = new Set(('dusty warm dark lofi lo-fi vintage old crispy crunchy mellow smooth gritty chill ' +
  'eerie dreamy soulful funky raw clean grimy moody sad happy spooky lush airy heavy chords chord stab stabs ' +
  'break breaks melody melodies riff riffs vibe vibes texture textures one-shot one-shots').split(' '));

// Try the full search first; if it finds too little, loosen it step by step.
async function withFallback(q, minResults, run) {
  const attempts = [[q.words, 'AND'], [q.core, 'AND'], [q.core, 'OR']];
  let all = [], seen = new Set(), lastKey = '';
  for (const [words, joiner] of attempts) {
    const key = words.join(' ') + joiner;
    // Spoken word searches are usually names ("martin luther king"), where any-word
    // matches bring up the wrong people, so those never loosen to any-word.
    if (key === lastKey || (joiner === 'OR' && (words.length < 2 || q.speech))) continue;
    lastKey = key;
    for (const r of await run(words, joiner)) if (!seen.has(r.id)) { seen.add(r.id); all.push(r); }
    if (all.length >= minResults) break;
  }
  return all;
}

// Sort a license into one of four plain-language groups.
function classifyLicense(text) {
  const t = (text || '').toLowerCase();
  if (!t) return { tier: 'unclear', label: 'UNCLEAR', note: 'No license listed. Preview only.' };
  if (t.includes('publicdomain') || t.includes('public domain') || t.includes('cc0') || t === 'pd' || t.startsWith('pd-') || t === 'pdm')
    return { tier: 'clear', label: 'CLEAR', note: 'Public domain or CC0. Free to use.' };
  if (/(^|[^a-z])(nc|nd)([^a-z]|$)|non-?commercial|noderivs|sampling\+/.test(t))
    return { tier: 'limited', label: 'NON-COMMERCIAL', note: 'Fine for practice. Not for beats you sell or release.' };
  if (t.includes('by') || t.includes('creativecommons'))
    return { tier: 'credit', label: 'CREDIT', note: 'Free to use if you credit the creator.' };
  return { tier: 'unclear', label: 'UNCLEAR', note: 'License unclear: ' + text + '. Preview only.' };
}

async function getJSON(url, tries = 2) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return await res.json();
    } catch (e) { lastErr = e; await new Promise((r) => setTimeout(r, 600)); }
  }
  throw lastErr;
}

// ---------- Spoken word mode ----------
// With "Spoken word & speeches" ticked, each source looks only for talking: speeches,
// interviews, sermons, lectures, poetry, old radio. (q.speech is set by the search.)
//
// Internet Archive: things tagged as spoken, or in its old-time radio and poetry
// collections. Its station-recording, podcast and audiobook collections are left out:
// they're mostly hour-long broadcasts or book readings, which bury the speeches.
const IA_SPEECH = '-collection:radioprograms AND -collection:podcasts AND -collection:librivoxaudio AND ' +
  '(subject:(speech OR speeches OR "spoken word" OR lecture OR interview OR sermon OR oration OR address OR ' +
  '"old time radio" OR poetry OR "oral history") OR collection:(oldtimeradio OR audio_bookspoetry))';
// Wikimedia Commons: its "Audio files of speeches" category first, then your words
// together with each of these (one small search each, run side by side; Commons drops
// your words if they're combined with an "OR" list). Readings of Wikipedia articles and
// one-word pronunciation clips (En-us-hello.ogg, LL-...) are left out.
const WM_SPEECH_CAT = 'deepcat:"Audio files of speeches"';
const WM_SPEECH_KINDS = ['speech', 'address', 'interview', 'sermon', 'lecture', 'poem'];
const WM_SPEECH_SKIP = ' -incategory:"Spoken Wikipedia" -intitle:LL-';
const isPronunciation = (title) => /^File:(LL-|[A-Z][a-z]{1,2}(-[a-z]{2,3})?-)/.test(title);

// ---------- Internet Archive ----------
const InternetArchive = {
  id: 'ia', name: 'Internet Archive', needsKey: false,
  async search(q, limit = 20) {
    // Match words in the title or subject tags (not long descriptions, which pull in
    // unrelated concert recordings), and skip the live-concert tape collection.
    const run = async (words, joiner) => {
      const w = words.map((x) => x.replace(/[^a-z0-9-]/g, '')).filter(Boolean).join(' ' + joiner + ' ');
      let query = 'mediatype:audio AND -collection:etree';
      if (w) query = `(title:(${w}) OR subject:(${w})) AND ` + query;
      if (q.speech) query += ' AND ' + IA_SPEECH;
      if (q.yearFrom) query += ` AND year:[${q.yearFrom} TO ${q.yearTo}]`;
      const url = 'https://archive.org/advancedsearch.php?q=' + encodeURIComponent(query) +
        ['identifier', 'title', 'year', 'licenseurl', 'creator'].map((f) => '&fl[]=' + f).join('') +
        `&rows=${limit}&output=json`;
      return (await getJSON(url)).response.docs.map((d) => Object.assign(d, { id: d.identifier }));
    };
    const docs = await withFallback(q, 8, run);
    return docs.slice(0, limit).map((d) => ({
      id: 'ia:' + d.identifier,
      source: 'ia', sourceName: 'Internet Archive',
      title: String(d.title || d.identifier),
      creator: Array.isArray(d.creator) ? d.creator.join(', ') : (d.creator || ''),
      year: d.year ? String(d.year) : '',
      duration: null,
      license: Object.assign(classifyLicense(d.licenseurl), { url: d.licenseurl || '' }),
      pageUrl: 'https://archive.org/details/' + d.identifier,
      identifier: d.identifier,
      tracks: [], trackIndex: 0, resolved: false
    }));
  },
  // An archive item is often a whole album. Look up its MP3 tracks.
  async resolve(find) {
    const data = await getJSON('https://archive.org/metadata/' + encodeURIComponent(find.identifier) + '/files', 3);
    let files = (data.result || []).filter((f) => /\.mp3$/i.test(f.name));
    if (!files.length) files = (data.result || []).filter((f) => /\.(ogg|flac|wav)$/i.test(f.name));
    // Prefer the original MP3s; skip the low-quality 64kb copies when better ones exist.
    let pick = files.filter((f) => !/_64kb\.mp3$/i.test(f.name));
    if (!pick.length) pick = files;
    find.tracks = pick.map((f) => ({
      name: f.name,
      title: f.title || f.name.replace(/\.(mp3|ogg|flac|wav)$/i, ''),
      duration: f.length ? parseLength(f.length) : null,
      size: f.size ? Number(f.size) : null,
      url: 'https://archive.org/download/' + encodeURIComponent(find.identifier) + '/' + f.name.split('/').map(encodeURIComponent).join('/'),
      mime: /\.mp3$/i.test(f.name) ? 'audio/mpeg' : 'audio/other'
    }));
    find.resolved = true;
    return find;
  }
};

function parseLength(v) {
  if (typeof v === 'number') return v;
  if (String(v).includes(':')) return String(v).split(':').reduce((acc, p) => acc * 60 + Number(p), 0);
  return Number(v) || null;
}

// ---------- Wikimedia Commons ----------
const WikimediaCommons = {
  id: 'wm', name: 'Wikimedia Commons', needsKey: false,
  async search(q, limit = 20) {
    const run = async (words, joiner, extra = '') => {
      const url = 'https://commons.wikimedia.org/w/api.php?action=query&format=json&origin=*' +
        '&generator=search&gsrnamespace=6&gsrlimit=' + limit +
        '&gsrsearch=' + encodeURIComponent('filetype:audio ' + (joiner === 'OR' && words.length > 1 ? '(' + words.join(' OR ') + ')' : words.join(' ')) + extra) +
        '&prop=imageinfo&iiprop=url|size|mime|extmetadata' +
        '&iiextmetadatafilter=LicenseShortName|Artist|DateTimeOriginal|ObjectName';
      const data = await getJSON(url);
      return Object.values((data.query && data.query.pages) || {}).sort((a, b) => a.index - b.index)
        .map((p) => Object.assign(p, { id: p.pageid }));
    };
    let pages;
    if (q.speech) {
      // The speeches category first; if that's thin, add files named as speeches.
      pages = await withFallback(q, 5, (w, j) => run(w, j, ' ' + WM_SPEECH_CAT));
      if (pages.length < 8) {
        const seen = new Set(pages.map((p) => p.id));
        const lists = await Promise.all(WM_SPEECH_KINDS.map((k) =>
          withFallback(q, 3, (w, j) => run(w, j, ' ' + k + WM_SPEECH_SKIP)).catch(() => [])));
        // Take them in turns, so one kind (say, sermons) doesn't crowd out the rest.
        for (let i = 0; i < limit; i++) for (const l of lists) if (l[i] && !seen.has(l[i].id)) { seen.add(l[i].id); pages.push(l[i]); }
      }
      pages = pages.filter((p) => !isPronunciation(p.title));
    } else pages = await withFallback(q, 5, run);
    return pages.slice(0, limit).filter((p) => p.imageinfo && p.imageinfo[0]).map((p) => {
      const info = p.imageinfo[0], meta = info.extmetadata || {};
      const strip = (h) => String(h || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
      const lic = strip(meta.LicenseShortName && meta.LicenseShortName.value);
      const date = strip(meta.DateTimeOriginal && meta.DateTimeOriginal.value);
      const track = { name: p.title, title: p.title, duration: info.duration || null, size: info.size, url: info.url.split('?')[0], mime: info.mime };
      return {
        id: 'wm:' + p.pageid,
        source: 'wm', sourceName: 'Wikimedia Commons',
        title: p.title.replace(/^File:/, '').replace(/\.(ogg|oga|opus|wav|flac|mp3|webm|mid)$/i, '').replace(/_/g, ' '),
        creator: strip(meta.Artist && meta.Artist.value).slice(0, 80),
        year: (date.match(/\b(1[89]|20)\d\d\b/) || [''])[0],
        duration: info.duration || null,
        license: Object.assign(classifyLicense(lic), { url: info.descriptionurl, text: lic }),
        pageUrl: info.descriptionurl,
        tracks: [track], trackIndex: 0, resolved: true
      };
    }).filter((f) => !/midi/i.test(f.tracks[0].mime || ''));
  },
  async resolve(find) { return find; }
};

// ---------- Freesound (needs a free API key) ----------
const Freesound = {
  id: 'fs', name: 'Freesound', needsKey: true, keyName: 'freesoundKey',
  async search(q, limit = 20, keys = {}) {
    const key = keys.freesound;
    if (!key) return [];
    // Freesound's own tags include feel words like "dusty", so keep the full search here.
    const url = 'https://freesound.org/apiv2/search/text/?query=' + encodeURIComponent(q.words.join(' ')) +
      (q.speech ? '&filter=' + encodeURIComponent('tag:(speech OR speaking OR spoken OR voice OR talk OR interview OR speeches)') : '') +
      '&page_size=' + limit + '&fields=id,name,username,duration,license,previews,url,created' +
      '&token=' + encodeURIComponent(key);
    const data = await getJSON(url, 1);
    return (data.results || []).map((s) => ({
      id: 'fs:' + s.id,
      source: 'fs', sourceName: 'Freesound',
      title: s.name.replace(/\.(wav|aiff?|mp3|flac|ogg)$/i, ''),
      creator: s.username,
      year: (s.created || '').slice(0, 4),
      duration: s.duration,
      license: Object.assign(classifyLicense(s.license), { url: s.license }),
      pageUrl: s.url,
      tracks: [{ name: s.name, title: s.name, duration: s.duration, size: null, url: s.previews['preview-hq-mp3'], mime: 'audio/mpeg' }],
      trackIndex: 0, resolved: true
    }));
  },
  async resolve(find) { return find; }
};

// ---------- Openverse (no key needed) ----------
// Searches openly licensed audio from Jamendo (full songs by independent artists) and
// Freesound. Jamendo does not let web pages read its files directly, so those go through
// Crate-Digger itself on this Mac (the /proxy address, which only passes Jamendo files).
function viaProxy(url) { return new URL("proxy?url=" + encodeURIComponent(url), location.href).href; }

const Openverse = {
  id: "ov", name: "Openverse", needsKey: false,
  async search(q, limit = 20, keys = {}) {
    const key = keys.freesound;
    // With a Freesound key, Freesound has its own source, so only add Jamendo here.
    // Jamendo is all music, so spoken word searches only look in Freesound.
    if (q.speech && key) return [];
    const from = q.speech ? "freesound" : key ? "jamendo" : "jamendo,freesound";
    const run = async (words, joiner) => {
      if (q.speech) words = words.concat("speech");
      const url = "https://api.openverse.org/v1/audio/?q=" + encodeURIComponent(words.join(joiner === "OR" ? " | " : " ")) +
        "&source=" + from + "&page_size=" + limit + "&mature=false";
      return (await getJSON(url)).results || [];
    };
    const found = await withFallback(q, 8, run);
    return found.filter((r) => r.url).slice(0, limit).map((r) => {
      const jamendo = r.source === "jamendo";
      const where = jamendo ? "Jamendo" : "Freesound";
      const lic = (r.license === "cc0" || r.license === "pdm" ? r.license : "cc " + r.license) + (r.license_version ? " " + r.license_version : "");
      const duration = r.duration ? r.duration / 1000 : null;
      return {
        id: "ov:" + r.id,
        source: "ov", sourceName: where,
        title: String(r.title || "Untitled").replace(/\.(wav|aiff?|mp3|flac|ogg)$/i, ""),
        creator: r.creator || "",
        year: "",
        duration,
        license: Object.assign(classifyLicense(lic), { url: r.license_url || "", text: lic.toUpperCase() }),
        pageUrl: r.foreign_landing_url,
        tracks: [{ name: r.title, title: r.title, duration, size: r.filesize || null, url: jamendo ? viaProxy(r.url) : r.url, mime: "audio/mpeg" }],
        trackIndex: 0, resolved: true
      };
    });
  },
  async resolve(find) { return find; }
};

// ---------- Citizen DJ (Library of Congress, no key needed) ----------
// The Library of Congress's free-to-use sample packs: Edison and variety stage records,
// National Jukebox records that are now public domain, interviews, dialect recordings,
// music boxes and more. Citizen DJ has no search, so Crate-Digger carries a list of
// every record (js/citizen-dj-index.js, made by tools/citizen-dj-index.rb) and searches
// that. Each record comes as excerpts of about 30 seconds, as WAVs.
const CDJ_FILES = 'https://s3.amazonaws.com/citizen-dj-assets.labs.loc.gov/audio/samplepacks/';
// The talking collections, for spoken word searches.
const CDJ_SPEECH = /joe-smith|tony-schwartz|dialect/;

const CitizenDJ = {
  id: 'cdj', name: 'Citizen DJ (LOC)', needsKey: false,
  async search(q, limit = 20) {
    if (typeof CITIZEN_DJ === 'undefined') return [];
    const { collections, items } = CITIZEN_DJ;
    const escape = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const run = async (words, joiner) => {
      const tests = words.map((w) => new RegExp('\\b' + escape(w), 'i'));
      const hits = [];
      for (const it of items) {
        const c = collections[it.c];
        if (q.speech && !CDJ_SPEECH.test(c.uid)) continue;
        const y = Number(it.y);
        if (q.yearFrom && !(y >= q.yearFrom && y <= q.yearTo)) continue;
        const text = it.t + ' ' + it.w + ' ' + c.name;
        const n = tests.filter((t) => t.test(text)).length;
        if (joiner === 'AND' ? n === tests.length : n > 0) hits.push({ it, n, id: it.c + ':' + (it.u || it.x[0][0]) });
      }
      // Most words matched first, then titles that match over ones that only match tags.
      return hits.sort((a, b) => b.n - a.n || (tests.some((t) => t.test(b.it.t)) - tests.some((t) => t.test(a.it.t)))).slice(0, limit);
    };
    const hits = await withFallback(q, 8, run);
    return hits.slice(0, limit).map(({ it, id }) => {
      const c = collections[it.c];
      const useUrl = 'https://citizen-dj.labs.loc.gov/' + c.uid + '/use/';
      const credit = /attribution/i.test(c.rights);
      return {
        id: 'cdj:' + id,
        source: 'cdj', sourceName: 'Citizen DJ',
        title: it.t,
        creator: c.name,
        year: it.y || '',
        duration: null,
        license: credit
          ? { tier: 'credit', label: 'CREDIT', note: 'Free to use if you credit the copyright owner (see the Library of Congress page).', text: c.rights, url: useUrl }
          : { tier: 'clear', label: 'PUBLIC DOMAIN', note: 'Free to use, even commercially. The Library of Congress suggests crediting it.', text: c.rights, url: useUrl },
        pageUrl: it.u ? 'https://www.loc.gov/item/' + it.u + '/' : useUrl,
        tracks: it.x.map(([file, at]) => ({
          name: file + '.wav', title: 'Excerpt from ' + at.replace(/^0(\d:)/, '$1'), duration: null, size: null,
          url: CDJ_FILES + c.uid + '/' + encodeURIComponent(file) + '.wav', mime: 'audio/wav'
        })),
        trackIndex: 0, resolved: true
      };
    });
  },
  async resolve(find) { return find; }
};

// ---------- UCSB Cylinder Audio Archive (no key needed) ----------
// Wax cylinder records from the 1890s to the 1920s, digitized by UC Santa Barbara.
// Cylinders released before 1923 are free for any use, and UCSB asks to be credited.
// Its transfers of later cylinders are CC BY-NC 2.5, so those are marked non-commercial.
// The archive has no search API, so Crate-Digger reads its search pages (through the
// /proxy address, as web pages can't read them directly). Not every cylinder has been
// digitized, so each result's page is checked for audio, and ones without are dropped.
const UCSB = 'https://cylinders.library.ucsb.edu/';

async function ucsbPage(url) {
  const res = await fetch(viaProxy(url));
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return new DOMParser().parseFromString(await res.text(), 'text/html');
}

// The archive gives years as "1908", "between 1902 and 1928" or "189-?" (the 1890s).
function ucsbYears(text) {
  const years = (String(text || '').match(/\b1[89]\d\d\b/g) || []).map(Number);
  const decade = String(text || '').match(/\b(1[89]\d)-/);
  if (!years.length && decade) return [Number(decade[1] + '0'), Number(decade[1] + '9')];
  return years;
}
const ucsbYearLabel = (text) => {
  const y = ucsbYears(text);
  return !y.length ? '' : Math.min(...y) === Math.max(...y) ? String(y[0]) : Math.min(...y) + '–' + Math.max(...y);
};

function ucsbLicense(yearText) {
  // A span like "between 1902 and 1928" might be after 1922, so it goes by the last year.
  const years = ucsbYears(yearText);
  const last = years.length ? Math.max(...years) : 0;
  const url = UCSB + 'licensing.php';
  return last && last <= 1922
    ? { tier: 'credit', label: 'CREDIT', note: 'Released before 1923: free for any use, even commercial. Credit the UCSB Library.', text: 'Public domain recording. Courtesy of the UCSB Library, Cylinder Audio Archive', url }
    : { tier: 'limited', label: 'NON-COMMERCIAL', note: 'Released after 1922 or undated: UCSB\'s transfer is CC BY-NC 2.5. Fine for practice, not for beats you sell or release.', text: 'CC BY-NC 2.5, UCSB Library, Cylinder Audio Archive', url };
}

const UCSBCylinders = {
  id: 'ucsb', name: 'UCSB Cylinders', needsKey: false,
  async search(q, limit = 20) {
    // The archive's search needs every word to match, and can't do "any word".
    const run = async (words, joiner) => {
      if (joiner === 'OR' || !words.length) return [];
      const terms = words.concat(q.yearFrom && q.yearFrom === q.yearTo ? [String(q.yearFrom)] : []);
      const doc = await ucsbPage(UCSB + 'search.php?nq=1&query_type=keyword&query=' + encodeURIComponent(terms.join(' ')));
      return [...doc.querySelectorAll('.result-row')].map((row) => {
        const link = row.querySelector('a[href*="detail.php"]');
        const mms = link && (link.getAttribute('href').match(/query=(\d+)/) || [])[1];
        const field = (label) => {
          const l = [...row.querySelectorAll('.data-label')].find((el) => el.textContent.trim().toLowerCase().startsWith(label));
          const entry = l && l.closest('.pure-g').querySelector('.data-entry');
          return entry ? entry.textContent.replace(/\s+/g, ' ').trim() : '';
        };
        return { id: mms, title: field('title').replace(/^[\s:]+|[\s.]+$/g, ''), creator: field('performer').replace(/\.$/, ''), year: field('release year') };
      }).filter((r) => r.id);
    };
    let rows = await withFallback(q, 8, run);
    if (q.yearFrom) rows = rows.filter((r) => { const y = ucsbYears(r.year)[0]; return y >= q.yearFrom && y <= q.yearTo; });
    return rows.slice(0, limit).map((r) => ({
      id: 'ucsb:' + r.id,
      source: 'ucsb', sourceName: 'UCSB Cylinders',
      title: r.title || 'Untitled cylinder',
      creator: r.creator.slice(0, 80),
      year: ucsbYearLabel(r.year),
      duration: null,
      license: ucsbLicense(r.year),
      pageUrl: UCSB + 'detail.php?query_type=mms_id&query=' + r.id,
      mms: r.id,
      tracks: [], trackIndex: 0, resolved: false
    }));
  },
  // Look for the cylinder's audio (some have more than one take).
  async resolve(find) {
    const doc = await ucsbPage(find.pageUrl);
    const srcs = [...new Set([...doc.querySelectorAll('audio[src]')].map((a) => a.getAttribute('src')))];
    find.tracks = srcs.filter((s) => /^https:\/\/cylinders\.s3-us-west-2\.amazonaws\.com\//.test(s)).map((s, i, all) => ({
      name: s.split('/').pop(),
      title: all.length > 1 ? 'Take ' + (i + 1) : find.title,
      duration: null, size: null, url: viaProxy(s), mime: 'audio/mpeg'
    }));
    find.resolved = true;
    return find;
  }
};

// ---------- NASA (no key needed) ----------
// NASA's audio library: launches, mission audio, space sounds, Artemis recordings.
// Work by NASA itself isn't copyrighted in the US. NASA asks that you don't use its logo
// or suggest it endorses your track. Anything NASA marks with another copyright holder's
// name (or credits to someone outside NASA) is marked "license unclear" instead.
const NASA = {
  id: 'nasa', name: 'NASA', needsKey: false,
  async search(q, limit = 20) {
    // NASA's search matches any of the words, best matches first, so one search is enough.
    let url = 'https://images-api.nasa.gov/search?media_type=audio&page_size=' + limit +
      '&q=' + encodeURIComponent(q.words.join(' '));
    if (q.yearFrom) url += `&year_start=${q.yearFrom}&year_end=${q.yearTo}`;
    let items = ((await getJSON(url)).collection || {}).items || [];
    if (!items.length && q.core.length < q.words.length)
      items = ((await getJSON(url.replace(/&q=[^&]*/, '&q=' + encodeURIComponent(q.core.join(' '))))).collection || {}).items || [];
    return items.filter((it) => it.data && it.data[0]).slice(0, limit).map((it) => {
      const d = it.data[0];
      const credit = [d.photographer, d.secondary_creator].filter(Boolean).join(', ');
      const outside = /©|copyright|courtesy/i.test((d.description || '') + ' ' + credit) || (credit && !/nasa/i.test(credit));
      return {
        id: 'nasa:' + d.nasa_id,
        source: 'nasa', sourceName: 'NASA',
        title: String(d.title || d.nasa_id).replace(/\s*-\s*$/, '').replace(/\.(mp3|wav|m4a)$/i, ''),
        creator: credit || d.center || 'NASA',
        year: (d.date_created || '').slice(0, 4),
        duration: null,
        license: outside
          ? { tier: 'unclear', label: 'UNCLEAR', note: 'Credited to someone outside NASA, so it may be copyrighted. Preview only.', text: credit, url: 'https://www.nasa.gov/nasa-brand-center/images-and-media/' }
          : { tier: 'clear', label: 'PUBLIC DOMAIN', note: 'NASA audio isn\'t copyrighted in the US. Don\'t use NASA\'s logo or suggest NASA endorses your track.', text: 'NASA media (not copyrighted)', url: 'https://www.nasa.gov/nasa-brand-center/images-and-media/' },
        pageUrl: 'https://images.nasa.gov/details/' + encodeURIComponent(d.nasa_id),
        collectionUrl: it.href,
        tracks: [], trackIndex: 0, resolved: false
      };
    });
  },
  // Each item lists its files: pick an MP3 (a WAV original can be hundreds of MB).
  async resolve(find) {
    const files = (await getJSON(find.collectionUrl)).map((u) => u.replace(/^http:/, 'https:'));
    const rank = (u) => (/~orig\.mp3$/i.test(u) ? 0 : /~128k\.mp3$/i.test(u) ? 1 : /\.mp3$/i.test(u) ? 2 : /\.m4a$/i.test(u) ? 3 : /\.wav$/i.test(u) ? 4 : 9);
    const best = files.filter((u) => rank(u) < 9).sort((a, b) => rank(a) - rank(b))[0];
    find.tracks = best ? [{
      name: decodeURIComponent(best.split('/').pop()), title: find.title, duration: null, size: null,
      url: encodeURI(decodeURI(best)), mime: /\.mp3$/i.test(best) ? 'audio/mpeg' : 'audio/other'
    }] : [];
    find.resolved = true;
    return find;
  }
};

// ---------- Europeana (needs a free API key) ----------
// Europe's libraries, archives and radio stations. Only openly licensed sound is asked
// for (CC BY, CC BY-SA, CC0 or public domain). Its files live on each museum's own
// website, and some of those don't let other pages play them, so results whose file
// can't be reached are left out.
const Europeana = {
  id: 'eu', name: 'Europeana', needsKey: true, keyName: 'europeanaKey',
  async search(q, limit = 20, keys = {}) {
    if (!keys.europeana) return [];
    const run = async (words, joiner) => {
      let query = words.map((w) => w.replace(/[^\p{L}\p{N}-]/gu, '')).filter(Boolean).join(joiner === 'OR' ? ' OR ' : ' AND ') || '*';
      if (q.speech) query = '(' + query + ') AND (speech OR talk OR interview OR lecture OR poem OR poetry OR sermon OR address)';
      let url = 'https://api.europeana.eu/record/v2/search.json?wskey=' + encodeURIComponent(keys.europeana) +
        '&query=' + encodeURIComponent(query) + '&qf=TYPE:SOUND&reusability=open&media=true&profile=rich&rows=' + (limit + 10);
      if (q.yearFrom) url += '&qf=' + encodeURIComponent(`YEAR:[${q.yearFrom} TO ${q.yearTo}]`);
      return ((await getJSON(url, 1)).items || []).filter((r) => r.edmIsShownBy && r.edmIsShownBy[0]);
    };
    const found = await withFallback(q, 8, run);
    // Keep the ones whose file actually answers (in a few seconds). Only the first reply
    // is read: the download stops as soon as the file says what it is.
    const reachable = await Promise.all(found.map(async (r) => {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), 4000);
      try {
        const res = await fetch(r.edmIsShownBy[0], { signal: ctl.signal });
        ctl.abort();
        return res.ok && /audio|octet-stream|ogg/i.test(res.headers.get('content-type') || '');
      } catch (e) { return false; } finally { clearTimeout(timer); }
    }));
    const first = (v) => (Array.isArray(v) ? v[0] : v) || '';
    return found.filter((r, i) => reachable[i]).slice(0, limit).map((r) => {
      const file = r.edmIsShownBy[0], rights = first(r.rights);
      const lic = classifyLicense(rights);
      return {
        id: 'eu:' + r.id,
        source: 'eu', sourceName: 'Europeana',
        title: String(first(r.title) || 'Untitled'),
        creator: String(first(r.dcCreator) || first(r.dataProvider)).slice(0, 80),
        year: String(first(r.year)),
        duration: null,
        license: Object.assign(lic, { url: rights, text: rights.replace(/^https?:\/\/(creativecommons\.org\/)?/, '').replace(/\/$/, '') }),
        pageUrl: 'https://www.europeana.eu/item' + r.id,
        tracks: [{ name: file.split('/').pop().split('?')[0], title: String(first(r.title) || 'Untitled'), duration: null, size: null, url: file, mime: /\.mp3/i.test(file) ? 'audio/mpeg' : 'audio/other' }],
        trackIndex: 0, resolved: true
      };
    });
  },
  async resolve(find) { return find; }
};

// ---------- Sample packs: SampleRadar and Goldbaby (no key needed) ----------
// Free packs made for producers: SampleRadar's are by MusicRadar's sister magazines
// Computer Music and Future Music; Goldbaby's are vintage drum machines and tape. Both
// are royalty-free to use in your music, releases included, but the samples themselves
// mustn't be shared on. Each pack is one ZIP, so Crate-Digger carries a list of the
// packs (js/packs-index.js, made by tools/packs-index.rb), finds packs by name and by
// the names of the sounds inside, and pulls single sounds out of the ZIP (js/zip.js).
const PACK_AUDIO = /\.(wav|aif|aiff|mp3|flac|ogg)$/i;

function packSource(id, site, name, maker, license) {
  return {
    id, name, needsKey: false,
    async search(q, limit = 20) {
      if (typeof SAMPLE_PACKS === 'undefined' || q.speech) return [];
      const escape = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const packs = SAMPLE_PACKS.filter((p) => p.s === site);
      const run = async (words, joiner) => {
        const tests = words.map((w) => new RegExp('\\b' + escape(w), 'i'));
        const hits = [];
        for (const p of packs) {
          const inTitle = tests.filter((t) => t.test(p.t)).length;
          const n = tests.filter((t) => t.test(p.t + ' ' + p.d + ' ' + p.k)).length;
          if (joiner === 'AND' ? n === tests.length : n > 0) hits.push({ p, n, inTitle, id: p.z });
        }
        // Most words matched first, then packs named for them over packs that just contain them.
        return hits.sort((a, b) => b.n - a.n || b.inTitle - a.inTitle || b.p.n - a.p.n).slice(0, limit);
      };
      const hits = await withFallback(q, 6, run);
      return hits.slice(0, limit).map(({ p }) => ({
        id: id + ':' + p.z,
        source: id, sourceName: name,
        title: p.t,
        creator: maker,
        year: '',
        duration: null,
        license: Object.assign({}, license),
        pageUrl: p.p,
        zipUrl: p.z, packCount: p.n, words: q.words,
        tracks: [], trackIndex: 0, resolved: false
      }));
    },
    // Read the pack's list of sounds. The first sound to show is the one that best
    // matches your search ("snare" opens on a snare).
    async resolve(find) {
      const files = (await zipList(find.zipUrl)).filter((f) =>
        PACK_AUDIO.test(f.name) && !f.name.includes('__MACOSX') && !/(^|\/)\._/.test(f.name));
      const tops = new Set(files.map((f) => f.name.split('/')[0]));
      const root = tops.size === 1 && files.every((f) => f.name.includes('/')) ? [...tops][0] + '/' : '';
      const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
      files.sort((a, b) => collator.compare(a.name, b.name));
      find.tracks = files.map((f) => {
        const path = f.name.slice(root.length);
        const cut = path.lastIndexOf('/');
        return {
          name: path.split('/').pop(), title: path.slice(cut + 1).replace(PACK_AUDIO, ''),
          folder: cut > 0 ? path.slice(0, cut) : '',
          duration: null, size: null, url: 'pack:' + find.zipUrl + '#' + f.name,
          mime: /\.mp3$/i.test(f.name) ? 'audio/mpeg' : /\.wav$/i.test(f.name) ? 'audio/wav' : /\.aiff?$/i.test(f.name) ? 'audio/aiff' : 'audio/other',
          zip: { url: find.zipUrl, entry: f }
        };
      });
      const tests = (find.words || []).map((w) => new RegExp(w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i'));
      let best = 0, bestScore = 0;
      find.tracks.forEach((t, i) => {
        const score = tests.filter((r) => r.test(t.folder + '/' + t.title)).length;
        if (score > bestScore) { best = i; bestScore = score; }
      });
      find.trackIndex = best;
      find.resolved = true;
      return find;
    }
  };
}

const SampleRadar = packSource('sr', 'sr', 'SampleRadar', 'MusicRadar', {
  tier: 'clear', label: 'ROYALTY-FREE',
  note: 'Royalty-free: use it in your music however you like, releases included. Don\'t share the raw samples.',
  text: 'SampleRadar (MusicRadar) royalty-free samples. Use in your music; don\'t redistribute the samples',
  url: 'https://www.musicradar.com/news/tech/sampleradar-free-sample-downloads-217833'
});
const Goldbaby = packSource('gb', 'gb', 'Goldbaby', 'Goldbaby', {
  tier: 'clear', label: 'ROYALTY-FREE',
  note: 'Royalty-free for any music, releases included. Don\'t share the raw samples.',
  text: 'Goldbaby free pack, royalty-free. Use in your music; don\'t redistribute the samples',
  url: 'https://www.goldbaby.co.nz/termsandconditio.html'
});

const SOURCES = [InternetArchive, WikimediaCommons, Openverse, CitizenDJ, UCSBCylinders, NASA, SampleRadar, Goldbaby, Europeana, Freesound];
