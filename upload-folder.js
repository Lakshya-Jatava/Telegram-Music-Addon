#!/usr/bin/env node
/**
 * upload-folder.js — bulk-upload a whole music folder (with all subfolders) to your Telegram music channel.
 *
 * Usage (run from the Telegram-Music-Addon folder, after `npm install`):
 *   node upload-folder.js "D:\Music\CDs"
 *
 * Options:
 *   --parallel N     files uploaded at the same time            (default 2)
 *   --workers N      connections used per file                  (default 4)
 *   --images MODE    cover pictures:                            (default auto)
 *                      auto  = same-name picture, or the folder's cover.jpg/folder.jpg
 *                              copied under each track's name (only for tracks with no embedded cover)
 *                      match = only pictures whose name matches an audio file
 *                      all   = every picture file
 *                      none  = no pictures
 *   --no-tags        keep original file names (by default "[221102]" from the folder name and a
 *                    "[24bit_96kHz]"-style tag for hi-res files are added to the END of each file name)
 *   --quality MODE   which quality tag goes at the end of the file name:  (default hires)
 *                      hires = only for hi-res files ([24bit_96kHz]); all = also [16bit_44.1kHz]; none = no tag
 *   --playlist NAME  put every track in a playlist called NAME (default: the album folder's name)
 *   --no-playlist    do not add the album folder name as a playlist name
 *   --no-lookup      do not look up English/romaji names of the anime and its songs online (AniList + Jikan)
 *   --skip-cd-images skip ALL whole-disc FLAC images (one big file + .cue); they play as ONE long track
 *   --keep-cd-images upload whole-disc images even when the same folder already has the separate tracks
 *                    (by default those redundant images are skipped automatically)
 *   --skip-garbled   skip tracks whose tags are unreadable mojibake (e.g. ､筅ｷ､・)
 *   --cue            also upload .cue files (the addon ignores them)
 *   --premium        allow files up to 4 GB (Telegram Premium); default limit is 2 GB
 *   --dry-run        show what would be uploaded, upload nothing
 *   --reset          forget which files were already uploaded
 *
 * It uses its OWN Telegram login (saved in .upload-config.json) so it never clashes with the
 * session your Render server uses. Already-uploaded files are skipped, so you can re-run it any time.
 */
// Newer Node.js versions print a harmless "localStorage is not available" warning from a library
const originalEmitWarning = process.emitWarning;
process.emitWarning = (warning, ...rest) => {
  if (String((warning && warning.message) || warning).includes('localStorage')) return undefined;
  return originalEmitWarning.call(process, warning, ...rest);
};
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { TelegramClient, Api } = require('telegram');
const { StringSession } = require('telegram/sessions');
const { CustomFile } = require('telegram/client/uploads');
const mm = require('music-metadata');

const AUDIO_EXT = ['flac', 'mp3', 'm4a', 'aac', 'wav', 'ogg', 'opus', 'alac', 'ec3', 'eac3'];
const IMAGE_EXT = ['jpg', 'jpeg', 'png', 'webp'];
const COVER_NAME_RE = /^(cover|folder|front|album|albumart|artwork|art|jacket|booklet01|scan01)/i;
const MIME = {
  flac: 'audio/flac', mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav',
  ogg: 'audio/ogg', opus: 'audio/ogg', alac: 'audio/mp4', ec3: 'audio/eac3', eac3: 'audio/eac3',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', cue: 'application/x-cue',
};

const CONFIG_PATH = path.join(process.cwd(), '.upload-config.json');
const STATE_PATH = path.join(process.cwd(), '.upload-state.json');

// ── argument parsing ────────────────────────────────────────────────────────
function parseArgs(argv) {
  const opts = { folder: null, parallel: 2, workers: 4, images: 'auto', cue: false, premium: false, dryRun: false, reset: false, tags: true, playlist: null, skipCdImages: false, skipGarbled: false, quality: 'hires', lookup: true, autoPlaylist: true, keepCdImages: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--parallel') opts.parallel = Math.max(1, parseInt(argv[++i], 10) || 2);
    else if (a === '--workers') opts.workers = Math.max(1, Math.min(16, parseInt(argv[++i], 10) || 4));
    else if (a === '--images') opts.images = String(argv[++i] || 'auto').toLowerCase();
    else if (a === '--no-tags') opts.tags = false;
    else if (a === '--playlist') opts.playlist = String(argv[++i] || '').trim() || null;
    else if (a === '--skip-cd-images') opts.skipCdImages = true;
    else if (a === '--quality') opts.quality = String(argv[++i] || 'hires').toLowerCase();
    else if (a === '--no-lookup') opts.lookup = false;
    else if (a === '--keep-cd-images') opts.keepCdImages = true;
    else if (a === '--no-playlist') opts.autoPlaylist = false;
    else if (a === '--skip-garbled') opts.skipGarbled = true;
    else if (a === '--cue') opts.cue = true;
    else if (a === '--premium') opts.premium = true;
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--reset') opts.reset = true;
    else if (!a.startsWith('--') && !opts.folder) opts.folder = a;
  }
  if (!['auto', 'match', 'all', 'none'].includes(opts.images)) opts.images = 'auto';
  if (!['hires', 'all', 'none'].includes(opts.quality)) opts.quality = 'hires';
  return opts;
}

// ── helpers ─────────────────────────────────────────────────────────────────
const extOf = (n) => (path.extname(n).slice(1) || '').toLowerCase();
const baseOf = (n) => path.basename(n, path.extname(n));
const fmtMB = (b) => `${(b / (1024 * 1024)).toFixed(1)} MB`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function walk(dir, out = []) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) {
    console.warn(`  ! Cannot read folder: ${dir} (${e.message})`);
    return out;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (e.isFile()) out.push(full);
  }
  return out;
}

// ── tags added to file names ────────────────────────────────────────────────
const DATE_TAG_RE = /\[(\d{6}|\d{8})\]/;               // "[221102] ...", "[Hi-Res][160824] ...", "[EAC][170310] ..."
const QUALITY_TAG_RE = /\[(\d{2}bit_[\d.]+kHz)\]/i;  // "... [24bit_96kHz] (flac)"

// "composer / artist" COMPOSER tags (common on store rips that have no ARTIST tag)
function artistFromComposerTag(composers) {
  const list = Array.isArray(composers) ? composers : (composers ? [composers] : []);
  for (const raw of list) {
    const parts = String(raw || '').trim().split(/\s+\/\s+/);
    if (parts.length >= 2 && parts[parts.length - 1].trim()) return parts[parts.length - 1].trim();
  }
  return null;
}

// Half-width katakana soup (EUC-JP/Shift-JIS read the wrong way) = broken tags
function looksGarbled(str) {
  const text = String(str || '');
  if (text.length < 2) return false;
  const half = (text.match(/[\uFF61-\uFF9F]/g) || []).length;
  return half / text.length > 0.4;
}

async function probeAudio(file) {
  const empty = { hasCover: false, bits: 0, rate: 0, duration: 0, title: null, artist: null, artistFrom: null, album: null, date: null, garbled: false };
  try {
    const meta = await mm.parseFile(file, { duration: false, skipPostHeaders: true });
    const c = meta.common || {};
    let artist = null; let artistFrom = null;
    if (c.artists && c.artists.length) { artist = c.artists.join(', '); artistFrom = 'tag'; }
    else if (c.artist) { artist = c.artist; artistFrom = 'tag'; }
    else {
      const fromComposer = artistFromComposerTag(c.composer);
      if (fromComposer) { artist = fromComposer; artistFrom = 'composer tag'; }
      else if (c.albumartist) { artist = String(c.albumartist).trim(); artistFrom = 'album artist'; }
    }
    return {
      hasCover: Boolean(c.picture && c.picture.length),
      bits: (meta.format && meta.format.bitsPerSample) || 0,
      rate: (meta.format && meta.format.sampleRate) || 0,
      duration: Math.round((meta.format && meta.format.duration) || 0),
      title: c.title || null,
      artist, artistFrom,
      album: c.album || null,
      date: c.date ? String(c.date) : null,
      garbled: looksGarbled(c.title) || looksGarbled(c.album) || looksGarbled(artist),
    };
  } catch (_) {
    return empty;
  }
}

// Looks at the file's folder and every folder above it, up to the folder you chose.
function folderTags(file, rootFolder) {
  const root = path.resolve(rootFolder);
  let dir = path.dirname(path.resolve(file));
  let date = null; let quality = null;
  for (;;) {
    const name = path.basename(dir);
    if (!date) { const m = name.match(DATE_TAG_RE); if (m) date = `[${m[1]}]`; }
    if (!quality) { const m = name.match(QUALITY_TAG_RE); if (m) quality = `[${m[1]}]`; }
    if (dir === root) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return { date, quality };
}

function qualityTag(probe, ft, opts) {
  if (opts.quality === 'none') return null;
  if (probe && probe.bits && probe.rate) {
    const hi = probe.bits > 16 || probe.rate > 48000;
    if (!hi && opts.quality !== 'all') return null;
    return `[${probe.bits}bit_${+(probe.rate / 1000).toFixed(1)}kHz]`;
  }
  return ft.quality || null; // file could not be read: fall back to the folder's own tag
}

function dateTagFromTag(dateStr) {
  const m = String(dateStr || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `[${m[1].slice(2)}${m[2]}${m[3]}]` : null;
}

// "01. TRUE FOOL LOVE" -> "01. TRUE FOOL LOVE [221102] [24bit_96kHz]"
function buildTaggedBase(base, ft, probe, opts) {
  if (!opts.tags) return base;
  const lower = base.toLowerCase();
  const add = [];
  const date = ft.date || dateTagFromTag(probe.date);
  if (date && !lower.includes(date.toLowerCase())) add.push(date);
  // The real file decides the quality tag (read from its own header, never from the folder name)
  const quality = qualityTag(probe, ft, opts);
  if (quality && !lower.includes(quality.toLowerCase()) && !/\d+bit_[\d.]+khz/i.test(base)) add.push(quality);
  return add.length ? `${base} ${add.join(' ')}` : base;
}

// ── names for searching: playlist, anime titles, alternative song names ─────
// These go into the Telegram caption as hidden search keywords. They NEVER replace the
// real title, so a wrong guess can only add a search word, not break a song name.
const LOOKUP_CACHE_PATH = path.join(process.cwd(), '.lookup-cache.json');
const ALIAS_FILE_PATH = path.join(process.cwd(), 'title-aliases.json');
let lookupCache = {};
try { lookupCache = JSON.parse(fs.readFileSync(LOOKUP_CACHE_PATH, 'utf-8')); } catch (_) { lookupCache = {}; }
function saveLookupCache() { try { fs.writeFileSync(LOOKUP_CACHE_PATH, JSON.stringify(lookupCache)); } catch (_) {} }

function normText(str) { return String(str || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ''); }
function wordsOf(str) { return String(str || '').normalize('NFKC').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean); }

// "[BeanSub&VCB-Studio] Ansatsu Kyoushitsu S2 [Ma10p_1080p]" -> "Ansatsu Kyoushitsu S2"
function cleanSeriesName(folderName) {
  return String(folderName || '').replace(/\[[^\]]*\]/g, ' ').replace(/\([^)]*\)/g, ' ').replace(/\s+/g, ' ').trim();
}
// "[211103] ｢Dark seeks light／散文的LIFE｣／ニノミヤユイ [24bit_96kHz] (flac)" -> same without "(flac)"
function cleanPlaylistName(name) {
  return String(name || '').replace(/\s*\((?:flac|wv|ape|mp3|wav|aac|m4a)[^)]*\)\s*$/i, '').replace(/[#\r\n]+/g, ' ').trim();
}

const GENERIC_FOLDERS = new Set(['songs', 'song', 'music', 'cds', 'cd', 'downloads', 'download', 'audio', 'ost', 'soundtracks', 'users']);
function usableName(n) {
  const c = cleanSeriesName(n);
  return c.length >= 2 && !/^[a-z]:$/i.test(c) && !GENERIC_FOLDERS.has(c.toLowerCase());
}

// Which album folder / anime does this file belong to?  (…\<Series>\<Release>\CDs\<Album>\file)
function contextForFile(file, rootFolder) {
  const dirParts = path.resolve(file).split(path.sep).slice(0, -1);
  const cdsIdx = dirParts.findIndex((p) => p.toLowerCase() === 'cds');
  let albumFolder; let sub = ''; const names = [];
  if (cdsIdx >= 0 && dirParts.length > cdsIdx + 1) {
    albumFolder = dirParts[cdsIdx + 1];
    sub = dirParts.slice(cdsIdx + 2).join(' - ');
    for (const n of [dirParts[cdsIdx - 2], dirParts[cdsIdx - 1]]) if (n && usableName(n)) names.push(cleanSeriesName(n));
  } else {
    const rootParts = path.resolve(rootFolder).split(path.sep);
    albumFolder = dirParts[rootParts.length] || dirParts[dirParts.length - 1];
    sub = dirParts.slice(rootParts.length + 1).join(' - ');
    const rootName = rootParts[rootParts.length - 1];
    if (rootName && usableName(rootName)) names.push(cleanSeriesName(rootName));
  }
  const seen = new Set();
  const uniqueNames = names.filter((n) => { const k = normText(n); if (!k || seen.has(k)) return false; seen.add(k); return true; });
  const playlist = cleanPlaylistName(albumFolder) + (sub ? ` - ${sub}` : '');
  return { playlist, animeNames: uniqueNames, animeKeywords: [...uniqueNames], themeGroups: [] };
}

async function fetchJson(url, options = {}, timeoutMs = 9000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...options, signal: ctrl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally { clearTimeout(timer); }
}

function titleLooksRight(query, media) {
  const q = new Set(wordsOf(query));
  if (!q.size || !media || !media.title) return false;
  const cands = [media.title.romaji, media.title.english, media.title.native, ...(media.synonyms || [])].filter(Boolean);
  let best = 0;
  for (const c of cands) {
    const cw = new Set(wordsOf(c));
    if (!cw.size) continue;
    let hit = 0;
    for (const w of q) if (cw.has(w)) hit++;
    best = Math.max(best, hit / Math.min(q.size, cw.size));
  }
  return best >= 0.8;
}

// AniList answers HTTP 404 when nothing matches: that means "not found", not "broken"
async function aniListSearch(name) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 12000);
  try {
    const query = 'query($s:String){Media(search:$s,type:ANIME,sort:SEARCH_MATCH){idMal title{romaji english native} synonyms}}';
    const res = await fetch('https://graphql.anilist.co', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ query, variables: { s: name } }),
      signal: ctrl.signal,
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    return (json && json.data && json.data.Media) || null;
  } finally { clearTimeout(timer); }
}

// "Ansatsu Kyoushitsu S2 Kagai Jugyo Hen" -> also tries it without "S2", then shorter and shorter, down to "Ansatsu Kyoushitsu"
function nameVariants(name) {
  const words = String(name).split(/\s+/).filter(Boolean);
  const noSeason = words.filter((w) => !/^(s\d+|season|\d+(st|nd|rd|th)|part|cour)$/i.test(w));
  const out = [words.join(' ')];
  const base = noSeason.length ? noSeason : words;
  for (let n = base.length; n >= Math.min(2, base.length) && out.length < 7; n--) {
    const v = base.slice(0, n).join(' ');
    if (!out.includes(v)) out.push(v);
  }
  return out;
}

// AniList: all known names of a series (romaji, English, Japanese, synonyms)
async function lookupAnime(name) {
  const key = `anime:${normText(name)}`;
  if (lookupCache[key] !== undefined) return lookupCache[key];
  try {
    let result = null;
    for (const variant of nameVariants(name)) {
      const m = await aniListSearch(variant);
      if (m && titleLooksRight(variant, m)) {
        result = { malId: m.idMal || null, names: [m.title.romaji, m.title.english, m.title.native, ...(m.synonyms || [])].filter(Boolean) };
        break;
      }
      await sleep(350);
    }
    lookupCache[key] = result;
    saveLookupCache();
    return result;
  } catch (e) {
    console.warn(`  ! name lookup failed for "${name}": ${e.message} (continuing without it)`);
    return undefined; // not cached: try again next time
  }
}

// `1: "Kaikai Kitan (廻廻奇譚)" by Eve (eps 1-13)`  ->  ["Kaikai Kitan", "廻廻奇譚"]
function parseThemeString(str) {
  const q = String(str || '').match(/"([^"]+)"/);
  if (!q) return null;
  const inner = q[1].trim();
  const m = inner.match(/^(.*\S)\s*\(([^()]+)\)\s*$/);
  return m ? [m[1].trim(), m[2].trim()] : [inner];
}

// Jikan (MyAnimeList): opening / ending songs with romaji + Japanese names
async function lookupThemes(malId) {
  const key = `themes:${malId}`;
  if (lookupCache[key] !== undefined) return lookupCache[key];
  try {
    await sleep(700);
    let json;
    try {
      json = await fetchJson(`https://api.jikan.moe/v4/anime/${malId}/themes`, {}, 25000);
    } catch (first) {
      await sleep(1500); // Jikan is sometimes slow or rate-limited: one more try
      json = await fetchJson(`https://api.jikan.moe/v4/anime/${malId}/themes`, {}, 25000);
    }
    const d = (json && json.data) || {};
    const groups = [...(d.openings || []), ...(d.endings || [])].map(parseThemeString).filter((g) => g && g.length >= 2);
    lookupCache[key] = groups;
    saveLookupCache();
    return groups;
  } catch (e) {
    console.warn(`  ! song-name lookup failed for MAL #${malId}: ${e.message} (continuing without it)`);
    return [];
  }
}

// Your own list:  title-aliases.json  =  { "廻廻奇譚": "Kaikai Kitan", "ノスタルジー": ["Nostalgia"] }
function loadAliasGroups() {
  try {
    const raw = JSON.parse(fs.readFileSync(ALIAS_FILE_PATH, 'utf-8'));
    return Object.entries(raw).map(([k, v]) => [k, ...(Array.isArray(v) ? v : [v])].map(String));
  } catch (_) { return []; }
}

function coreTitleKey(title) {
  return normText(String(title || '').replace(/[(\[（【][^)\]）】]*[)\]）】]/g, ' ').replace(/-[^-]{1,24}-\s*$/, ' '));
}
function aliasesForTitle(title, groups) {
  const key = coreTitleKey(title); const full = normText(title);
  const out = [];
  for (const group of groups) {
    const keys = group.map(normText);
    if (keys.some((k) => k.length >= 2 && (k === key || k === full))) {
      for (const g of group) { const n = normText(g); if (n !== key && n !== full && !out.includes(g)) out.push(g); }
    }
  }
  return out;
}

// Fill in anime names (AniList) and song-name pairs (Jikan) for every series found in the plan
async function enrichContexts(plan, opts) {
  const series = new Map();
  for (const p of plan) if (p.kind === 'audio' && p.ctx) for (const n of p.ctx.animeNames) series.set(normText(n), n);
  const found = new Map();
  if (opts.lookup && typeof fetch === 'function' && series.size) {
    console.log(`Looking up names for ${series.size} series on AniList/Jikan (use --no-lookup to skip)...`);
    for (const [k, n] of series) {
      const info = await lookupAnime(n);
      if (info) found.set(k, { names: info.names, themes: info.malId ? await lookupThemes(info.malId) : [] });
      await sleep(400);
    }
    console.log(`  matched ${found.size} of ${series.size} series.`);
  } else if (opts.lookup && typeof fetch !== 'function') {
    console.warn('  (this Node.js has no fetch(): update to Node 18+ to enable name lookups)');
  }
  for (const p of plan) {
    if (p.kind !== 'audio' || !p.ctx) continue;
    const kw = [...p.ctx.animeNames];
    for (const n of p.ctx.animeNames) {
      const f = found.get(normText(n));
      if (f) { kw.push(...f.names); p.ctx.themeGroups.push(...f.themes); }
    }
    const seen = new Set();
    p.ctx.animeKeywords = kw.map((x) => String(x).replace(/[;#\r\n]+/g, ' ').trim()).filter((x) => { const k = normText(x); if (!k || seen.has(k)) return false; seen.add(k); return true; });
  }
}

// "#playlist …", "#anime a; b", "#alt x; y"  (Telegram allows ~1000 characters)
function buildCaption(item, aliasGroups, opts) {
  if (item.kind !== 'audio' || !item.ctx) return null;
  const budget = 950;
  const lines = [];
  const playlist = opts.playlist || (opts.autoPlaylist ? item.ctx.playlist : null);
  if (playlist) lines.push(`#playlist ${String(playlist).replace(/[#\r\n]+/g, ' ').trim()}`);
  let used = lines.join('\n').length;
  const fit = (tag, list) => {
    const kept = [];
    for (const x of list) {
      const next = used + (kept.length ? 2 : tag.length + 2) + x.length + 1;
      if (next > budget) break;
      kept.push(x);
      used = next;
    }
    if (kept.length) lines.push(`${tag} ${kept.join('; ')}`);
  };
  fit('#anime', item.ctx.animeKeywords || []);
  const alts = aliasesForTitle((item.probe && item.probe.title) || baseOf(item.file), [...aliasGroups, ...(item.ctx.themeGroups || [])])
    .map((x) => String(x).replace(/[;#\r\n]+/g, ' ').trim()).filter(Boolean);
  fit('#alt', alts);
  return lines.length ? lines.join('\n') : null;
}

// Build the list of things to upload.
async function buildPlan(rootFolder, opts) {
  const files = walk(rootFolder);
  const byDir = new Map();
  for (const f of files) {
    const d = path.dirname(f);
    if (!byDir.has(d)) byDir.set(d, []);
    byDir.get(d).push(f);
  }

  const plan = [];
  plan.unsupported = {};
  for (const f of files) {
    const e = extOf(f);
    if (['wv', 'ape', 'tak', 'tta', 'dsf', 'dff', 'wma', 'mka'].includes(e)) plan.unsupported[e] = (plan.unsupported[e] || 0) + 1;
  }
  for (const [, list] of byDir) {
    const audio = list.filter((f) => AUDIO_EXT.includes(extOf(f)));
    const images = list.filter((f) => IMAGE_EXT.includes(extOf(f)));
    const cues = list.filter((f) => extOf(f) === 'cue');

    // Probe every audio file once: embedded cover, bit depth, sample rate
    const info = new Map();
    const planStart = plan.length;
    for (const f of audio) {
      const probe = await probeAudio(f);
      const ext = path.extname(f);
      const origBase = path.basename(f, ext);
      const newBase = buildTaggedBase(origBase, folderTags(f, rootFolder), probe, opts);
      info.set(f, { probe, origBase, newBase });
      const hasCue = list.some((x) => extOf(x) === 'cue' && baseOf(x).toLowerCase() === origBase.toLowerCase());
      const cdImage = hasCue || (!probe.title && probe.duration > 15 * 60);
      plan.push({
        kind: 'audio', file: f, name: `${newBase}${ext}`, probe, cdImage, ctx: contextForFile(f, rootFolder),
        note: newBase !== origBase ? `renamed from ${path.basename(f)}` : undefined,
      });
    }
    // A whole-disc image next to the separate tracks of the same disc would just duplicate the music
    {
      const items = plan.slice(planStart).filter((x) => x.kind === 'audio');
      const splits = items.filter((x) => !x.cdImage);
      const splitSecs = splits.reduce((sum, x) => sum + ((x.probe && x.probe.duration) || 0), 0);
      for (const img of items.filter((x) => x.cdImage)) {
        const d = (img.probe && img.probe.duration) || 0;
        if (splits.length >= 2 && (!d || !splitSecs || (splitSecs / d > 0.9 && splitSecs / d < 1.1))) img.redundant = true;
      }
    }
    if (opts.cue) for (const f of cues) plan.push({ kind: 'cue', file: f, name: path.basename(f) });
    if (opts.images === 'none' || images.length === 0) continue;

    if (opts.images === 'all') {
      for (const f of images) plan.push({ kind: 'image', file: f, name: path.basename(f) });
      continue;
    }

    // Same-name pictures (song.flac + song.jpg). The picture takes the audio file's NEW name.
    const audioByOrigBase = new Map(audio.map((f) => [info.get(f).origBase.toLowerCase(), f]));
    const matchedAudio = new Set();
    const matchedImages = new Set();
    for (const img of images) {
      const a = audioByOrigBase.get(baseOf(img).toLowerCase());
      if (a) {
        plan.push({ kind: 'image', file: img, name: `${info.get(a).newBase}${path.extname(img)}` });
        matchedAudio.add(a);
        matchedImages.add(img);
      }
    }

    if (opts.images === 'auto' && audio.length) {
      // A folder-level cover (cover.jpg, folder.png, or the only picture in the folder)
      const spare = images.filter((i) => !matchedImages.has(i));
      let folderCover = spare.find((i) => COVER_NAME_RE.test(baseOf(i)));
      if (!folderCover && images.length === 1 && spare.length === 1) folderCover = spare[0];
      if (folderCover) {
        for (const a of audio) {
          if (matchedAudio.has(a)) continue;
          if (info.get(a).probe.hasCover) continue;
          // Upload the folder cover under THIS track's name so the addon pairs them
          plan.push({
            kind: 'image',
            file: folderCover,
            name: `${info.get(a).newBase}${path.extname(folderCover)}`,
            note: `cover for ${path.basename(a)}`,
          });
        }
      }
    }
  }
  return plan;
}

// ── config / login ──────────────────────────────────────────────────────────
function loadConfig() {
  try { return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8')); } catch (_) { return {}; }
}
function saveConfig(cfg) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), 'utf-8');
}

async function ask(question) {
  const input = require('input');
  return input.text(question);
}

async function connect() {
  const cfg = loadConfig();
  if (!cfg.apiId) cfg.apiId = process.env.TELEGRAM_API_ID || await ask('TELEGRAM_API_ID (from my.telegram.org): ');
  if (!cfg.apiHash) cfg.apiHash = process.env.TELEGRAM_API_HASH || await ask('TELEGRAM_API_HASH: ');
  if (!cfg.channel) cfg.channel = process.env.TELEGRAM_CHANNEL || await ask('Music channel (numeric ID like -100123..., or @username): ');
  cfg.apiId = parseInt(String(cfg.apiId).trim(), 10);
  cfg.apiHash = String(cfg.apiHash).trim();
  cfg.channel = String(cfg.channel).trim();

  const client = new TelegramClient(new StringSession(cfg.session || ''), cfg.apiId, cfg.apiHash, {
    connectionRetries: 8,
    useWSS: false,
  });
  client.setLogLevel('none');

  await client.start({
    phoneNumber: async () => ask('Your phone number (with country code, e.g. +91...): '),
    password: async () => ask('2FA password (press Enter if none): '),
    phoneCode: async () => ask('Login code Telegram just sent you: '),
    onError: (err) => console.error('Telegram login error:', err.message || err),
  });
  cfg.session = client.session.save();
  saveConfig(cfg);

  // Resolve the channel (load dialogs first so numeric IDs can be found)
  let entity = null;
  try { entity = await client.getEntity(/^-?\d+$/.test(cfg.channel) ? BigInt(cfg.channel) : cfg.channel); } catch (_) {}
  if (!entity) {
    await client.getDialogs({ limit: 300 });
    entity = await client.getEntity(/^-?\d+$/.test(cfg.channel) ? BigInt(cfg.channel) : cfg.channel);
  }
  return { client, entity, cfg };
}

// ── state (resume support) ──────────────────────────────────────────────────
function loadState() {
  try { return JSON.parse(fs.readFileSync(STATE_PATH, 'utf-8')); } catch (_) { return { done: {} }; }
}
function saveState(state) {
  try { fs.writeFileSync(STATE_PATH, JSON.stringify(state), 'utf-8'); } catch (_) {}
}
function itemKey(channel, item, size) {
  return `${channel}|${path.resolve(item.file).toLowerCase()}|${size}|${item.name.toLowerCase()}`;
}

// ── upload one item ─────────────────────────────────────────────────────────
async function uploadItem(client, entity, item, size, opts) {
  const ext = extOf(item.name);
  const customFile = new CustomFile(item.name, size, item.file);
  const params = {
    file: customFile,
    forceDocument: true,
    workers: opts.workers,
    mimeType: MIME[ext] || 'application/octet-stream',
    progressCallback: undefined,
  };

  if (item.kind === 'audio') {
    const probe = item.probe || await probeAudio(item.file);
    const title = probe.title || baseOf(item.file);
    const performer = probe.artist || undefined;
    const duration = probe.duration || 0;
    if (item.caption) params.caption = item.caption;
    params.attributes = [
      new Api.DocumentAttributeAudio({ duration, title: title || undefined, performer: performer || undefined }),
      new Api.DocumentAttributeFilename({ fileName: item.name }),
    ];
  } else {
    params.attributes = [new Api.DocumentAttributeFilename({ fileName: item.name })];
  }

  if (size > 20 * 1024 * 1024) {
    let lastBucket = -1;
    params.progressCallback = (p) => {
      const pct = Math.floor((Number(p) || 0) * 100);
      const bucket = Math.floor(pct / 25);
      if (bucket !== lastBucket && pct < 100) {
        lastBucket = bucket;
        console.log(`      … ${item.name}: ${pct}%`);
      }
    };
  }

  await client.sendFile(entity, params);
}

async function withRetries(fn, label) {
  const MAX = 4;
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      const msg = String((err && (err.errorMessage || err.message)) || err);
      if (/AUTH_KEY_DUPLICATED|SESSION_REVOKED|AUTH_KEY_UNREGISTERED/i.test(msg)) throw err;
      if (/CHAT_WRITE_FORBIDDEN|CHAT_ADMIN_REQUIRED|CHANNEL_PRIVATE|USER_BANNED_IN_CHANNEL/i.test(msg)) throw err;
      if (attempt >= MAX) throw err;
      const flood = msg.match(/FLOOD_WAIT_?(\d+)|wait of (\d+) seconds/i);
      const wait = flood ? (parseInt(flood[1] || flood[2], 10) + 1) * 1000 : attempt * 3000;
      console.warn(`      ! ${label}: ${msg}. Retry ${attempt}/${MAX - 1} in ${Math.round(wait / 1000)}s...`);
      await sleep(wait);
    }
  }
}

// ── main ────────────────────────────────────────────────────────────────────
(async () => {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.folder) {
    console.log('Usage: node upload-folder.js "<folder>" [--parallel 2] [--workers 4] [--images auto|match|all|none] [--cue] [--premium] [--dry-run] [--reset]');
    process.exit(1);
  }
  const root = path.resolve(opts.folder);
  if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
    console.error(`Folder not found: ${root}`);
    process.exit(1);
  }

  console.log(`\nScanning ${root} ...`);
  let plan = await buildPlan(root, opts);
  const unsupported = plan.unsupported || {};
  const cdImageCount = plan.filter((p) => p.kind === 'audio' && p.cdImage && !p.redundant).length;
  const redundantCdCount = plan.filter((p) => p.kind === 'audio' && p.redundant).length;
  const garbledCount = plan.filter((p) => p.kind === 'audio' && p.probe && p.probe.garbled).length;

  if (opts.skipCdImages || opts.skipGarbled || (redundantCdCount && !opts.keepCdImages)) {
    const dropBases = new Set();
    plan = Object.assign(plan.filter((p) => {
      if (p.kind !== 'audio') return true;
      const drop = (opts.skipCdImages && p.cdImage) || (!opts.keepCdImages && p.redundant) || (opts.skipGarbled && p.probe && p.probe.garbled);
      if (drop) dropBases.add(baseOf(p.name).toLowerCase());
      return !drop;
    }), { unsupported });
    // also drop the cover pictures that were prepared for the skipped tracks
    plan = Object.assign(plan.filter((p) => p.kind !== 'image' || !dropBases.has(baseOf(p.name).toLowerCase())), { unsupported });
  }

  const audioCount = plan.filter((p) => p.kind === 'audio').length;
  const imageCount = plan.filter((p) => p.kind === 'image').length;
  const cueCount = plan.filter((p) => p.kind === 'cue').length;
  console.log(`Found ${audioCount} audio file(s), ${imageCount} cover picture(s)${opts.cue ? `, ${cueCount} cue file(s)` : ''}.`);
  if (redundantCdCount) console.log(`ℹ ${redundantCdCount} whole-disc image(s) ${opts.keepCdImages ? 'kept' : 'skipped automatically'}: their folder already has the separate tracks.${opts.keepCdImages ? '' : ' (use --keep-cd-images to upload them anyway)'}`);
  if (cdImageCount) console.log(`ℹ ${cdImageCount} whole-disc image file(s) with no separate tracks next to them (one big FLAC + .cue). They play as ONE long track.${opts.skipCdImages ? ' (skipped)' : ' Use --skip-cd-images to leave them out.'}`);
  if (garbledCount) console.log(`⚠ ${garbledCount} file(s) have garbled (mojibake) tags like ､筅ｷ､・ — they will look broken in BitChord.${opts.skipGarbled ? ' (skipped)' : ' Re-tag them first, or use --skip-garbled.'}`);
  const unsupportedList = Object.entries(unsupported);
  if (unsupportedList.length) console.log(`ℹ Not uploaded (format BitChord/the addon can't play): ${unsupportedList.map(([e, n]) => `${n}× .${e}`).join(', ')}`);

  // Warn about duplicate file names across folders (the addon pairs covers by file name)
  const seenNames = new Map();
  for (const p of plan.filter((x) => x.kind === 'audio')) {
    const k = p.name.toLowerCase();
    seenNames.set(k, (seenNames.get(k) || 0) + 1);
  }
  const clashes = [...seenNames.entries()].filter(([, n]) => n > 1);
  if (clashes.length) {
    console.warn(`\n⚠ ${clashes.length} audio file name(s) appear in more than one folder (e.g. "${clashes[0][0]}").`);
    console.warn('  They upload fine, but same-name covers cannot tell them apart. Rename them if covers matter.\n');
  }

  // Hidden search words: playlist (= album folder), anime names in several languages, alternative song names
  await enrichContexts(plan, opts);
  const aliasGroups = loadAliasGroups();
  for (const p of plan) if (p.kind === 'audio') p.caption = buildCaption(p, aliasGroups, opts);

  const maxBytes = (opts.premium ? 4000 : 2000) * 1024 * 1024;
  const state = opts.reset ? { done: {} } : loadState();
  if (opts.reset) saveState(state);

  if (opts.dryRun) {
    console.log('\nDRY RUN — nothing will be uploaded:\n');
    let total = 0;
    for (const p of plan) {
      const size = fs.statSync(p.file).size;
      const tooBig = size > maxBytes;
      if (!tooBig) total += size;
      const flags = [];
      if (p.kind === 'audio' && p.probe) {
        if (p.cdImage) flags.push('CD image');
        if (p.probe.garbled) flags.push('GARBLED tags');
        if (p.probe.artistFrom && p.probe.artistFrom !== 'tag') flags.push(`artist "${p.probe.artist}" from ${p.probe.artistFrom}`);
        if (!p.probe.artist) flags.push('no artist');
      }
      console.log(`  [${p.kind.padEnd(5)}] ${p.name}  (${fmtMB(size)})${p.note ? `  <- ${p.note}` : ''}${flags.length ? `  {${flags.join('; ')}}` : ''}${tooBig ? '  ** TOO BIG, would be skipped' : ''}`);
    }
    console.log(`\nTotal to upload: ${fmtMB(total)} in ${plan.length} item(s).`);

    // Show the hidden search words each album will get, so you can check them before uploading
    const shown = new Set();
    const withAlt = plan.filter((p) => p.kind === 'audio' && p.caption && /#alt /.test(p.caption)).length;
    console.log(`\nSearch words that will be added (captions), one example per album folder:`);
    for (const p of plan) {
      if (p.kind !== 'audio' || !p.caption || shown.has(p.ctx.playlist)) continue;
      shown.add(p.ctx.playlist);
      console.log(`  ── ${p.ctx.playlist}`);
      for (const line of p.caption.split('\n')) console.log(`     ${line.length > 160 ? `${line.slice(0, 157)}...` : line}`);
    }
    console.log(`\n${withAlt} track(s) also get alternative (romaji/English) names from AniList/Jikan or title-aliases.json.`);
    return;
  }

  const { client, entity, cfg } = await connect();
  console.log(`Connected. Uploading to: ${entity.title || cfg.channel}\n`);

  const todo = [];
  let skipped = 0;
  for (const p of plan) {
    let size;
    try { size = fs.statSync(p.file).size; } catch (_) { continue; }
    if (size === 0) { console.warn(`  skip (empty file): ${p.name}`); skipped++; continue; }
    if (size > maxBytes) { console.warn(`  skip (over ${opts.premium ? '4' : '2'} GB limit): ${p.name}`); skipped++; continue; }
    if (state.done[itemKey(cfg.channel, p, size)]) { skipped++; continue; }
    todo.push({ ...p, size });
  }
  console.log(`${todo.length} to upload, ${skipped} skipped (already uploaded or not allowed).\n`);

  let done = 0; let failed = 0; let idx = 0; let fatal = null;
  const total = todo.length;

  async function worker() {
    while (!fatal) {
      const i = idx++;
      if (i >= total) return;
      const item = todo[i];
      console.log(`[${i + 1}/${total}] ${item.kind === 'audio' ? '♪' : item.kind === 'image' ? '🖼' : '·'} ${item.name} (${fmtMB(item.size)})${item.note ? ` — ${item.note}` : ''}`);
      try {
        await withRetries(() => uploadItem(client, entity, item, item.size, opts), item.name);
        state.done[itemKey(cfg.channel, item, item.size)] = Date.now();
        saveState(state);
        done++;
      } catch (err) {
        const msg = String((err && (err.errorMessage || err.message)) || err);
        if (/AUTH_KEY_DUPLICATED|SESSION_REVOKED|AUTH_KEY_UNREGISTERED|CHAT_WRITE_FORBIDDEN|CHAT_ADMIN_REQUIRED|CHANNEL_PRIVATE/i.test(msg)) {
          fatal = msg;
          console.error(`\n✖ Stopping: ${msg}`);
          return;
        }
        failed++;
        console.error(`   ✖ Failed: ${item.name}: ${msg}`);
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(opts.parallel, Math.max(1, total)) }, worker));

  console.log(`\nFinished. Uploaded ${done}, failed ${failed}, skipped ${skipped}.`);
  if (failed) console.log('Run the same command again to retry the failed ones (finished files are skipped).');
  try { await client.disconnect(); } catch (_) {}
  process.exit(fatal ? 1 : 0);
})().catch((err) => {
  console.error('Upload script error:', err && err.message ? err.message : err);
  process.exit(1);
});
