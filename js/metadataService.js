// metadataService.js — Busca automática de metadados (categoria, tipo,
// editora, autor, ano) para HQs e Mangás usando APIs públicas sem API key:
//   - AniList GraphQL API (CORS *): primária para Mangás, Manhwas e Manhuas.
//   - Open Library Search API: primária para HQs ocidentais, editoras
//     (DC Comics, Marvel, Panini, Image, Dark Horse...) e autores.
//   - Jikan API v4 (MyAnimeList): fallback opcional caso AniList falhe.

const TIMEOUT_MS = 6500;

const GENRE_PT = {
  'action': 'Ação',
  'adventure': 'Aventura',
  'avant garde': 'Vanguarda',
  'award winning': 'Premiado',
  'boys love': 'BL',
  'comedy': 'Comédia',
  'drama': 'Drama',
  'ecchi': 'Ecchi',
  'erotica': 'Erótico',
  'fantasy': 'Fantasia',
  'girls love': 'GL',
  'gourmet': 'Gastronomia',
  'horror': 'Terror',
  'mystery': 'Mistério',
  'romance': 'Romance',
  'sci-fi': 'Ficção Científica',
  'science fiction': 'Ficção Científica',
  'slice of life': 'Cotidiano',
  'sports': 'Esportes',
  'supernatural': 'Sobrenatural',
  'suspense': 'Suspense',
  'thriller': 'Suspense',
  'historical': 'Histórico',
  'history': 'Histórico',
  'psychological': 'Psicológico',
  'superhero': 'Super-herói',
  'superheroes': 'Super-herói',
  'super power': 'Superpoderes',
  'crime': 'Crime',
  'detective': 'Detetive',
  'martial arts': 'Artes Marciais',
  'mecha': 'Mecha',
  'military': 'Militar',
  'music': 'Música',
  'parody': 'Paródia',
  'samurai': 'Samurai',
  'school': 'Escolar',
  'space': 'Espacial',
  'vampire': 'Vampiros',
  'shounen': 'Shounen',
  'shonen': 'Shounen',
  'seinen': 'Seinen',
  'shoujo': 'Shoujo',
  'shojo': 'Shoujo',
  'josei': 'Josei',
  'kids': 'Infantil',
  'isekai': 'Isekai',
  'dark fantasy': 'Fantasia Sombria',
  'cyberpunk': 'Cyberpunk',
  'post-apocalyptic': 'Pós-apocalíptico',
  'western': 'Faroeste',
  'war': 'Guerra'
};

const KNOWN_PUBLISHERS = [
  'DC Comics',
  'Marvel Comics',
  'Marvel',
  'Panini Comics',
  'Panini',
  'Image Comics',
  'Dark Horse',
  'Vertigo',
  'IDW',
  'Boom! Studios',
  'Valiant',
  'Shueisha',
  'Kodansha',
  'Shogakukan',
  'VIZ Media',
  'JBC',
  'NewPOP',
  'Pipoca & Nanquim',
  'Devir',
  'Abril',
  'Editora Abril',
  'Mauricio de Sousa',
  'Globo',
  'Titan Comics',
  'Dynamite',
  'Oni Press',
  'Square Enix',
  'Kadokawa',
  'Hakusensha',
  'Akita Shoten'
];

function withTimeout(promise, ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return Promise.resolve(promise(controller.signal)).finally(() => clearTimeout(timer));
}

/** Limpa nomes típicos de arquivos de HQ para melhorar o acerto nas APIs. */
export function cleanComicTitle(rawName) {
  return String(rawName || '')
    .replace(/\.[^.]+$/, '')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\{[^}]*\}/g, ' ')
    .replace(/\b(vol(?:ume)?\.?\s*\d+|v\.?\s*\d+|ch(?:ap(?:ter)?)?\.?\s*\d+|cap(?:[ií]tulo)?\.?\s*\d+|t(?:omo)?\.?\s*\d+|ed(?:i[cç][aã]o)?\.?\s*\d+|#\d+|digital|scan|pt-?br|br|hq|manga|mang[aá])\b/gi, ' ')
    .replace(/[._-]+/g, ' ')
    .replace(/\s+/g, ' ')
    // Remove numeração de edição/capítulo no final (ex.: "One Piece 01", "Spider Man 001").
    .replace(/\s+(?:0\d{1,3}|\d{1,4}\s*[-–]\s*\d{1,4})$/, '')
    .trim();
}

function normalizeText(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function titleScore(query, candidate) {
  const q = normalizeText(query);
  const c = normalizeText(candidate);
  if (!q || !c) return 0;
  if (q === c) return 1;
  if (c.includes(q) || q.includes(c)) return 0.85;
  const qTokens = new Set(q.split(' ').filter((t) => t.length > 1));
  const cTokens = new Set(c.split(' ').filter((t) => t.length > 1));
  if (!qTokens.size || !cTokens.size) return 0;
  let hits = 0;
  for (const t of qTokens) {
    if (cTokens.has(t)) hits++;
  }
  return hits / Math.max(qTokens.size, cTokens.size);
}

function translateCategory(name) {
  const raw = String(name || '').trim();
  if (!raw) return null;
  const key = raw.toLowerCase();
  if (GENRE_PT[key]) return GENRE_PT[key];
  return null;
}

const IGNORED_PUBLISHERS_RE = /independently published|createspace|amazon|lulu|blurb|unknown|self[- ]publish|s\.n\.|turtleback|paw prints|library bound|capstone|enslow|abdo|gareth stevens|perfection learning/i;

function pickPublisher(list) {
  if (!Array.isArray(list) || !list.length) return null;
  const clean = list
    .map((p) => String(p || '').trim())
    .filter((p) => p && !IGNORED_PUBLISHERS_RE.test(p));
  if (!clean.length) return null;
  for (const known of KNOWN_PUBLISHERS) {
    const match = clean.find((p) => p.toLowerCase().includes(known.toLowerCase()));
    if (match) return known;
  }
  return clean[0] || null;
}

function extractCategoriesFromSubjects(subjects) {
  if (!Array.isArray(subjects)) return [];
  const out = new Set();
  for (const s of subjects) {
    const lower = String(s || '').toLowerCase();
    for (const [en, pt] of Object.entries(GENRE_PT)) {
      if (lower === en || lower.includes(en)) {
        out.add(pt);
      }
    }
    if (out.size >= 4) break;
  }
  return [...out];
}

async function queryJikan(query) {
  const url = `https://api.jikan.moe/v4/manga?q=${encodeURIComponent(query)}&limit=5&sfw`;
  const data = await withTimeout(async (signal) => {
    const resp = await fetch(url, { signal });
    if (!resp.ok) throw new Error(`Jikan HTTP ${resp.status}`);
    return resp.json();
  }, TIMEOUT_MS);

  const items = Array.isArray(data?.data) ? data.data : [];
  let best = null;
  let bestScore = 0;
  for (const item of items) {
    const titles = [item.title, item.title_english, item.title_japanese, ...(item.titles || []).map((t) => t.title)];
    const score = Math.max(...titles.map((t) => titleScore(query, t)));
    if (score > bestScore) {
      bestScore = score;
      best = item;
    }
  }
  if (!best || bestScore < 0.45) return null;

  const typeMap = {
    Manga: 'Mangá',
    Manhwa: 'Manhwa',
    Manhua: 'Manhua',
    'One-shot': 'Mangá',
    Doujinshi: 'Mangá'
  };
  const kind = typeMap[best.type] || 'Mangá';
  const rawCats = [
    ...(best.genres || []).map((g) => g.name),
    ...(best.themes || []).map((g) => g.name),
    ...(best.demographics || []).map((g) => g.name)
  ];
  const categories = [...new Set(rawCats.map((c) => translateCategory(c) || c).filter(Boolean))].slice(0, 5);
  const publisher = best.serializations?.[0]?.name || null;
  const author = best.authors?.[0]?.name || null;
  const year = best.published?.prop?.from?.year || null;

  return {
    score: bestScore,
    kind,
    publisher,
    categories,
    author,
    year,
    metadataSource: 'jikan'
  };
}

async function queryAniList(query) {
  const gql = `
    query ($search: String) {
      Page(perPage: 5) {
        media(type: MANGA, search: $search, sort: [SEARCH_MATCH, POPULARITY_DESC]) {
          title { romaji english native }
          countryOfOrigin
          genres
          popularity
          startDate { year }
          staff(perPage: 2) { edges { node { name { full } } } }
        }
      }
    }
  `;
  const data = await withTimeout(async (signal) => {
    const resp = await fetch('https://graphql.anilist.co', {
      method: 'POST',
      signal,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ query: gql, variables: { search: query } })
    });
    if (!resp.ok) throw new Error(`AniList HTTP ${resp.status}`);
    return resp.json();
  }, TIMEOUT_MS);

  const items = data?.data?.Page?.media || [];
  let best = null;
  let bestRank = 0;
  for (const item of items) {
    const titles = [item.title?.romaji, item.title?.english, item.title?.native];
    const score = Math.max(...titles.map((t) => titleScore(query, t)));
    if (score < 0.45) continue;
    const popBoost = Math.min(0.15, (item.popularity || 0) / 250000);
    if (score + popBoost > bestRank) {
      bestRank = score + popBoost;
      best = { ...item, _score: score };
    }
  }
  if (!best) return null;

  const countryKind = { JP: 'Mangá', KR: 'Manhwa', CN: 'Manhua', TW: 'Manhua' };
  const kind = countryKind[best.countryOfOrigin] || 'Mangá';
  const categories = [...new Set((best.genres || []).map((g) => translateCategory(g) || g).filter(Boolean))].slice(0, 5);
  const author = best.staff?.edges?.[0]?.node?.name?.full || null;

  return {
    score: best._score,
    popularity: best.popularity || 0,
    kind,
    publisher: null,
    categories,
    author,
    year: best.startDate?.year || null,
    metadataSource: 'anilist'
  };
}

async function queryOpenLibrary(query) {
  const url = `https://openlibrary.org/search.json?q=${encodeURIComponent(query)}&fields=title,author_name,publisher,subject,first_publish_year&limit=5`;
  const data = await withTimeout(async (signal) => {
    const resp = await fetch(url, { signal });
    if (!resp.ok) throw new Error(`Open Library HTTP ${resp.status}`);
    return resp.json();
  }, TIMEOUT_MS);

  const docs = Array.isArray(data?.docs) ? data.docs : [];
  let best = null;
  let bestScore = 0;
  for (const doc of docs) {
    const score = titleScore(query, doc.title);
    const subjectsStr = (doc.subject || []).join(' ').toLowerCase();
    const isComicLike = /comic|graphic novel|manga|superhero|bande dessin|quadrinh/.test(subjectsStr);
    const boost = isComicLike ? 0.12 : 0;
    if (score + boost > bestScore && score >= 0.45) {
      bestScore = score + boost;
      best = doc;
    }
  }
  if (!best) return null;

  const subjectsStr = (best.subject || []).join(' ').toLowerCase();
  const isManga = /manga/.test(subjectsStr);
  const publisher = pickPublisher(best.publisher);
  const categories = extractCategoriesFromSubjects(best.subject);

  return {
    score: Math.min(1, bestScore),
    kind: isManga ? 'Mangá' : 'HQ',
    publisher,
    categories,
    author: best.author_name?.[0] || null,
    year: best.first_publish_year || null,
    metadataSource: 'openlibrary'
  };
}

/**
 * Busca metadados combinando Open Library (ótimo para HQs/editoras) e
 * Jikan/AniList (ótimo para mangás/manhwas/demografias).
 */
export async function fetchComicMetadata(rawTitle) {
  const query = cleanComicTitle(rawTitle);
  if (!query || query.length < 2) return null;

  const [olResult, aniResult] = await Promise.allSettled([
    queryOpenLibrary(query),
    queryAniList(query)
  ]);

  let mangaHit = aniResult.status === 'fulfilled' ? aniResult.value : null;
  if (!mangaHit && aniResult.status === 'rejected') {
    mangaHit = await queryJikan(query).catch(() => null);
  }
  const comicHit = olResult.status === 'fulfilled' ? olResult.value : null;

  if (!mangaHit && !comicHit) return null;

  // Se Open Library encontrou HQ ocidental de editora conhecida e o hit de mangá
  // tem pouca popularidade (ex.: homônimo obscuro como "Sandman"), prioriza Open Library.
  const comicHasKnownPublisher = !!comicHit?.publisher && KNOWN_PUBLISHERS.some(
    (p) => comicHit.publisher.toLowerCase().includes(p.toLowerCase())
  );
  const mangaIsObscure = mangaHit && (mangaHit.popularity ?? 999999) < 8000;

  let primary;
  if (comicHit && comicHasKnownPublisher && mangaIsObscure && comicHit.score >= 0.7) {
    primary = comicHit;
  } else if (mangaHit && (!comicHit || mangaHit.score >= comicHit.score)) {
    primary = mangaHit;
  } else {
    primary = comicHit;
  }
  const secondary = primary === mangaHit ? comicHit : mangaHit;

  const categories = [
    ...new Set([...(primary.categories || []), ...(secondary && !mangaIsObscure ? secondary.categories || [] : [])])
  ].slice(0, 5);

  return {
    kind: primary.kind || secondary?.kind || 'HQ',
    publisher: primary.publisher || (secondary?.score >= 0.8 ? secondary.publisher : null) || null,
    categories,
    author: primary.author || secondary?.author || null,
    year: primary.year || secondary?.year || null,
    metadataSource: primary.metadataSource
  };
}
