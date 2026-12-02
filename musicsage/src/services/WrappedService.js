/**
 * WrappedService — retrospectiva anual estilo "Wrapped"
 *
 * Fonte: viewCount/lastViewedAt das faixas da seção de música do Plex.
 * lastViewedAt só reflete a ÚLTIMA reprodução, então:
 *   - intro track / receipts mensais usam a distribuição de lastViewedAt
 *     disponível (limitação do Plex: sem histórico por play).
 *   - minutos = soma(duration * viewCount) — aproximação por faixa.
 *
 * Métricas:
 *   summary       — minutos, plays, faixas/artistas/álbuns únicos
 *   topTracks     — top N por plays
 *   topArtists    — cards colecionáveis: primeiro play, faixa topo, faixas/dias
 *                   distintos, listening power (0–1000), gênero
 *   topAlbums     — critério Spotify: ≥70% das faixas do álbum ouvidas
 *   receipts      — plays por mês (janeiro..dezembro) por faixa/artista
 *   introTrack    — faixa com menor lastViewedAt do ano (primeira do ano)
 *   listeningAge  — década com mais plays ponderados
 *   soundStatus   — 6 status baseados em repeat/discovery/loyalty
 */

export class WrappedService {
  constructor({ axios, plexUrl, plexToken, analysisCache } = {}) {
    this.axios = axios;
    this.plexUrl = plexUrl || process.env.PLEX_URL || "http://localhost:32400";
    this.plexToken = plexToken || process.env.PLEX_TOKEN || "";
    this.analysisCache = analysisCache || null;
    this._musicKey = null;
    this._cache = null; // { key: data }
  }

  get _headers() {
    return { "X-Plex-Token": this.plexToken, Accept: "application/json" };
  }

  async _findMusicSection() {
    if (this._musicKey) return;
    const res = await this.axios.get(`${this.plexUrl}/library/sections`, { headers: this._headers });
    const music = (res.data?.MediaContainer?.Directory || []).find((d) => d.type === "artist");
    if (!music) throw new Error("Nenhuma biblioteca de música encontrada no Plex");
    this._musicKey = music.key;
  }

  /**
   * @param {number|null} userId — accountID Plex (null = todas as contas)
   * @param {number} year — ano da retrospectiva (padrão: ano corrente)
   */
  async getWrapped(userId = null, year = new Date().getFullYear()) {
    const cacheKey = `${year}:${userId ?? "all"}`;
    if (this._cache && this._cache.key === cacheKey && Date.now() - this._cache.at < 5 * 60 * 1000) {
      return this._cache.data;
    }

    await this._findMusicSection();
    const yearStart = Math.floor(new Date(Date.UTC(year, 0, 1)).getTime() / 1000);
    const yearEnd = Math.floor(new Date(Date.UTC(year + 1, 0, 1)).getTime() / 1000);

    const params = { type: 10, sort: "lastViewedAt:desc", limit: 5000 };
    if (userId) params.accountID = userId;
    const res = await this.axios.get(
      `${this.plexUrl}/library/sections/${this._musicKey}/all`,
      { headers: this._headers, params }
    );
    const all = res.data?.MediaContainer?.Metadata || [];

    // Faixas com qualquer reprodução. lastViewedAt dentro do ano = "ouvinte ativo"
    // do ano; viewCount é total acumulado — aproximamos plays do ano com viewCount
    // quando lastViewedAt cai no ano (limitação documentada do Plex).
    const active = all.filter(
      (t) => (t.viewCount || 0) > 0 && (t.lastViewedAt || 0) >= yearStart && (t.lastViewedAt || 0) < yearEnd
    );

    const months = Array.from({ length: 12 }, () => 0); // plays por mês (aprox: lastViewedAt)
    const trackAgg = new Map();
    const artistAgg = new Map(); // artistKey → agregado
    const albumAgg = new Map();  // albumKey → { total, playedTracks, plays }
    const decadeAgg = new Map(); // "1980" → plays*min
    const yearWeightAgg = new Map(); // 1994 → plays*min (pra média ponderada da idade musical)
    let totalMs = 0;
    let totalPlays = 0;

    for (const t of active) {
      const plays = t.viewCount || 0;
      const durationMs = t.duration || 0;
      const artistName = t.grandparentTitle || "?";
      const artistKey = String(t.grandparentRatingKey || artistName);
      const albumKey = String(t.parentRatingKey || `${artistName}:${t.parentTitle}`);
      totalMs += plays * durationMs;
      totalPlays += plays;

      if (t.lastViewedAt) {
        const d = new Date(t.lastViewedAt * 1000);
        if (d.getUTCFullYear() === year) months[d.getUTCMonth()] += plays;
      }

      // Faixa
      if (!trackAgg.has(t.ratingKey)) {
        trackAgg.set(t.ratingKey, {
          ratingKey: t.ratingKey,
          artistKey,
          title: t.title,
          artist: artistName,
          album: t.parentTitle || "",
          playCount: plays,
          durationMs,
          thumb: t.parentThumb || t.thumb || null,
          firstPlayedAt: t.lastViewedAt || 0,
          lastPlayedAt: t.lastViewedAt || 0,
          originalYear: _yearOf(t.originallyAvailableAt || t.airDate),
        });
      }

      // Artista
      if (!artistAgg.has(artistKey)) {
        artistAgg.set(artistKey, {
          artistKey,
          artist: artistName,
          thumb: t.grandparentThumb || t.parentThumb || t.thumb || null,
          playCount: 0,
          totalMs: 0,
          distinctTracks: 0,
          firstPlayedAt: Infinity,
          lastPlayedAt: 0,
          topTrack: null,
          playedTrackKeys: new Set(),
          playedDays: new Set(),   // datas (YYYY-MM-DD) com play — via lastViewedAt
          albumKeys: new Set(),
        });
      }
      const a = artistAgg.get(artistKey);
      a.playCount += plays;
      a.totalMs += plays * durationMs;
      a.firstPlayedAt = Math.min(a.firstPlayedAt, t.lastViewedAt || Infinity);
      a.lastPlayedAt = Math.max(a.lastPlayedAt, t.lastViewedAt || 0);
      if (t.lastViewedAt) a.playedDays.add(new Date(t.lastViewedAt * 1000).toISOString().slice(0, 10));
      a.albumKeys.add(albumKey);
      if (!a.playedTrackKeys.has(t.ratingKey)) {
        a.playedTrackKeys.add(t.ratingKey);
        a.distinctTracks += 1;
        const cand = { ratingKey: t.ratingKey, title: t.title, playCount: plays };
        if (!a.topTrack || cand.playCount > a.topTrack.playCount) a.topTrack = cand;
      }

      // Álbum (para critério 70%)
      if (!albumAgg.has(albumKey)) {
        albumAgg.set(albumKey, {
          albumKey,
          title: t.parentTitle || "?",
          artist: artistName,
          thumb: t.parentThumb || null,
          totalTracks: new Set(),
          playedTracks: new Set(),
          playCount: 0,
        });
      }
      const al = albumAgg.get(albumKey);
      al.totalTracks.add(t.ratingKey);
      al.playedTracks.add(t.ratingKey);
      al.playCount += plays;

      // Década (idade musical)
      const oy = _yearOf(t.originallyAvailableAt || t.airDate) || _yearOf(t.parentTitle);
      if (oy && oy >= 1900) {
        const w = plays * Math.max(durationMs / 60000, 1);
        const dec = Math.floor(oy / 10) * 10;
        decadeAgg.set(dec, (decadeAgg.get(dec) || 0) + w);
        yearWeightAgg.set(oy, (yearWeightAgg.get(oy) || 0) + w);
      }
    }

    // ── Top faixas ──
    const topTracks = [...trackAgg.values()]
      .sort((x, y) => y.playCount - x.playCount)
      .slice(0, 20)
      .map(({ durationMs, ...t }) => ({
        ...t,
        totalMinutes: Math.round((durationMs * t.playCount) / 60000),
      }));

    // ── Cards de artista (listening power + stats colecionáveis) ──
    const artistsArr = [...artistAgg.values()].map((a) => ({
      artistKey: a.artistKey,
      artist: a.artist,
      thumb: a.thumb,
      playCount: a.playCount,
      totalMinutes: Math.round(a.totalMs / 60000),
      distinctTracks: a.distinctTracks,
      firstPlayedAt: a.firstPlayedAt === Infinity ? null : a.firstPlayedAt,
      topTrack: a.topTrack,
      distinctDays: a.playedDays.size,
      distinctAlbums: a.albumKeys.size,
      // "rare find": artista adicionado à biblioteca no ano (dateAdded do
      // artista no Plex — sinal melhor que lastViewedAt, que é a ÚLTIMA play
      // e marcava todo mundo como "descoberto")
      discoveredThisYear: false, // preenchido abaixo com dateAdded do artista
    }));
    const maxPlays = Math.max(...artistsArr.map((x) => x.playCount), 1);
    for (const a of artistsArr) {
      // Listening Power 1–1000: log-scale sobre plays + bônus por diversidade
      const base = Math.log2(1 + a.playCount) / Math.log2(1 + maxPlays); // 0..1
      const diversity = Math.min(a.distinctTracks / 25, 1); // 25+ faixas distintas = fanático
      a.listeningPower = Math.max(1, Math.round((base * 0.75 + diversity * 0.25) * 1000));
      // raridade do card: top 3 = "lendária", top 10 = "épica", descoberta = "rara"
      a.rarity = null; // preenchido após sort
    }
    artistsArr.sort((x, y) => y.playCount - x.playCount);
    artistsArr.forEach((a, i) => {
      a.rank = i + 1;
      a.rarity = i < 3 ? "lendária" : i < 10 ? "épica" : a.discoveredThisYear ? "rara" : "comum";
    });
    const topArtists = artistsArr.slice(0, 10);

    // dateAdded dos artistas (uma chamada extra, type=8) — define "descoberta"
    const addedMap = new Map();
    const genreByArtist = new Map();
    try {
      const artParams = { type: 8, limit: 3000 };
      if (userId) artParams.accountID = userId;
      const artRes = await this.axios.get(
        `${this.plexUrl}/library/sections/${this._musicKey}/all`,
        { headers: this._headers, params: artParams }
      );
      for (const a of artRes.data?.MediaContainer?.Metadata || []) {
        const ts = a.addedAt || 0;
        if (ts) addedMap.set(String(a.ratingKey), ts);
        // gênero (tags do Plex no artista) — pra cards e story de gêneros
        const g = (a.Genre || []).map((x) => x.tag).filter(Boolean);
        if (g.length) genreByArtist.set(String(a.ratingKey), g);
      }
      for (const a of artistsArr) {
        const ts = addedMap.get(a.artistKey) || 0;
        a.addedAt = ts || null;
        a.discoveredThisYear = ts >= yearStart && ts < yearEnd;
      }
    } catch { /* sem dateAdded — descobertas ficam vazias */ }
    const discoveries = artistsArr.filter((a) => a.discoveredThisYear).length;

    // ── Top gêneros — análise da IA (analysisCache: genre/subgenre por faixa),
    // ponderada por plays. Fallback pra tags do Plex quando faixa não analisada.
    // gênero por artista = gênero dominante entre suas faixas (pro card)
    const genreAgg = new Map();      // key → { genre, subgenre|null, plays, minutes, tracks:Set }
    const artistGenreVotes = new Map(); // artistKey → Map(genreLabel → minutes)
    const _norm = (s) => {
      if (!s || s.toLowerCase() === "unknown") return null;
      const t = s.trim();
      if (!t) return null;
      // casing canônico: primeira letra de cada palavra maiúscula (preserva já-camel)
      return t.charAt(0).toUpperCase() + t.slice(1);
    };
    for (const t of trackAgg.values()) {
      const cached = this.analysisCache?.get(String(t.ratingKey))?.analysis ?? null;
      // SÓ análise IA — o fallback pra tag Plex ("Pop/Rock" pra tudo) contaminava
      const g  = _norm(cached?.genre);
      const sg = _norm(cached?.subgenre);
      if (!g && !sg) continue;
      // label: prefere subgênero quando difere do amplo (mais específico)
      if (!g) continue; // gênero amplo é a chave da agregação
      const minutes = (t.durationMs * t.playCount) / 60000;
      const e = genreAgg.get(g) || { genre: g, topSubgenre: null, plays: 0, minutes: 0, tracks: new Set(), subVotes: new Map(), artistVotes: new Map() };
      e.plays += t.playCount;
      e.minutes += minutes;
      e.tracks.add(t.ratingKey);
      if (sg) e.subVotes.set(sg, (e.subVotes.get(sg) || 0) + minutes);
      e.artistVotes.set(t.artistKey, (e.artistVotes.get(t.artistKey) || 0) + t.playCount);
      genreAgg.set(g, e);
      // votos pro artista (gênero amplo, pesado por plays — majoridade mais estável)
      if (!artistGenreVotes.has(t.artistKey)) artistGenreVotes.set(t.artistKey, new Map());
      const vm = artistGenreVotes.get(t.artistKey);
      vm.set(g, (vm.get(g) || 0) + t.playCount);
    }
    for (const a of artistsArr) {
      const vm = artistGenreVotes.get(a.artistKey);
      if (vm?.size) a.genre = [...vm.entries()].sort((x, y) => y[1] - x[1])[0][0];
      else a.genre = genreByArtist.get(a.artistKey)?.[0] ?? null; // fallback Plex tag
    }
    const totalGenreMinutes = [...genreAgg.values()].reduce((s, g) => s + g.minutes, 0) || 1;
    const topGenres = [...genreAgg.values()]
      .sort((x, y) => y.minutes - x.minutes)
      .slice(0, 8)
      .map((g) => {
        const nameOf = new Map(artistsArr.map((a) => [a.artistKey, a.artist]));
        const topArtistEntry = [...g.artistVotes.entries()].sort((x, y) => y[1] - x[1])[0];
        const topSubEntry = [...g.subVotes.entries()].sort((x, y) => y[1] - x[1])[0];
        return {
          genre: g.genre,
          topSubgenre: topSubEntry?.[0] ?? null,
          topSubgenreMinutes: topSubEntry ? Math.round(topSubEntry[1]) : null,
          topArtist: topArtistEntry ? nameOf.get(topArtistEntry[0]) ?? null : null,
          topArtistPlays: topArtistEntry?.[1] ?? null,
          plays: g.plays,
          tracks: g.tracks.size,
          share: Math.round((g.minutes / totalGenreMinutes) * 100),
        };
      });
    const genresExplored = genreAgg.size;
    // subgêneros globais dominantes (top 8, pra story própria)
    const subAgg = new Map();
    for (const g of genreAgg.values()) {
      for (const [sg, min] of g.subVotes.entries()) {
        subAgg.set(sg, (subAgg.get(sg) || 0) + min);
      }
    }
    const topSubgenres = [...subAgg.entries()]
      .sort((x, y) => y[1] - x[1])
      .slice(0, 8)
      .map(([name, min]) => ({ name, minutes: Math.round(min) }));

    // ── Top álbuns (≥70% das faixas ou ≥15 faixas) ──
    const albumsArr = [...albumAgg.values()]
      .filter((al) => {
        const n = al.totalTracks.size;
        return al.playedTracks.size / n >= 0.7 || al.playedTracks.size >= 15;
      })
      .map((al) => ({
        title: al.title,
        artist: al.artist,
        thumb: al.thumb,
        playCount: al.playCount,
        tracksPlayed: al.playedTracks.size,
        tracksTotal: al.totalTracks.size,
      }))
      .sort((x, y) => y.playCount - x.playCount)
      .slice(0, 10);

    // ── Intro track (primeira do ano pela menor lastViewedAt) ──
    const withTs = [...trackAgg.values()].filter((t) => t.firstPlayedAt >= yearStart);
    const intro = withTs.sort((x, y) => x.firstPlayedAt - y.firstPlayedAt)[0] || null;

    // ── Idade musical ──
    let listeningAge = null;
    {
      // coletar também plays+minutes por ANO exato (yearWeightAgg preenchido no loop)
      const sorted = [...decadeAgg.entries()].sort((x, y) => y[1] - x[1]);
      const totalW = sorted.reduce((s, e) => s + e[1], 0);
      if (sorted.length && totalW > 0) {
        const dom = sorted[0];
        const domShare = Math.round((dom[1] / totalW) * 100);
        // ano "real": média ponderada usando yearWeightAgg (peso = plays*minutos)
        let weightedYear = null;
        if (yearWeightAgg.size) {
          const totY = [...yearWeightAgg.values()].reduce((s, v) => s + v, 0);
          weightedYear = Math.round([...yearWeightAgg.entries()].reduce((s, [y, w]) => s + y * w, 0) / totY);
        }
        const eraLabel = _eraPhrase(dom[0], domShare, sorted[1], weightedYear);
        listeningAge = {
          decade: dom[0],
          label: `anos ${String(dom[0]).slice(2)}`,
          share: domShare,
          runnerUp: sorted[1] ? sorted[1][0] : null,
          runnerUpShare: sorted[1] ? Math.round((sorted[1][1] / totalW) * 100) : null,
          weightedYear,
          phrase: eraLabel,
        };
      }
    }

    // ── Sound status (6 status estilo relacionamento) ──
    const soundStatus = _soundStatus({
      totalPlays,
      uniqueTracks: trackAgg.size,
      artistsArr,
      repeatRate: trackAgg.size ? totalPlays / trackAgg.size : 0,
      topArtistShare: artistsArr.length ? artistsArr[0].playCount / Math.max(totalPlays, 1) : 0,
    });

    const data = {
      year,
      summary: {
        totalMinutes: Math.round(totalMs / 60000),
        totalHours: Math.round((totalMs / 3600000) * 10) / 10,
        totalDays: Math.round((totalMs / 86400000) * 100) / 100,
        totalPlays,
        uniqueTracks: trackAgg.size,
        uniqueArtists: artistAgg.size,
        uniqueAlbums: albumAgg.size,
      },
      topTracks,
      topArtists,
      topAlbums: albumsArr,
      topGenres,
      topSubgenres,
      genresExplored,
      genrePhrase: _genrePhrase(topGenres, genresExplored),
      discoveries,
      receipts: { months, monthly: _monthlyBreakdown(trackAgg, artistAgg, year) },
      introTrack: intro
        ? {
            title: intro.title,
            artist: intro.artist,
            album: intro.album,
            thumb: intro.thumb,
            playedAt: intro.firstPlayedAt,
          }
        : null,
      listeningAge,
      soundStatus,
    };

    // ── Time Machine: snapshot do ano anterior (top artists/plays resumido) ──
    try {
      data.timeMachine = await this._previousYearSnapshot(userId, year, artistsArr);
    } catch {
      data.timeMachine = null; // sem dados do ano passado — story é pulado
    }

    this._cache = { key: cacheKey, at: Date.now(), data };
    return data;
  }

  /**
   * Time Machine — resumo do ano anterior p/ comparação.
   * Plex só guarda lastViewedAt (última execução), então a distribuição
   * por ano passado é aproximada: usa viewCount/lastViewedAt do mesmo
   * endpoint sem o filtro de ano e compara quem estava "ativo" então.
   */
  async _previousYearSnapshot(userId, year, currentArtistsArr) {
    const prev = year - 1;
    const prevStart = Math.floor(new Date(Date.UTC(prev, 0, 1)).getTime() / 1000);
    const prevEnd = Math.floor(new Date(Date.UTC(year, 0, 1)).getTime() / 1000);

    const params = { type: 10, sort: "lastViewedAt:desc", limit: 5000 };
    if (userId) params.accountID = userId;
    const res = await this.axios.get(
      `${this.plexUrl}/library/sections/${this._musicKey}/all`,
      { headers: this._headers, params }
    );
    const all = res.data?.MediaContainer?.Metadata || [];
    const activeThen = all.filter(
      (t) => (t.viewCount || 0) > 0 && (t.lastViewedAt || 0) >= prevStart && (t.lastViewedAt || 0) < prevEnd
    );
    if (!activeThen.length) return null;

    const agg = new Map();
    let plays = 0, ms = 0;
    const decadeAgg = new Map();
    for (const t of activeThen) {
      const p = t.viewCount || 0;
      plays += p;
      ms += p * (t.duration || 0);
      const k = String(t.grandparentRatingKey || t.grandparentTitle);
      const e = agg.get(k) || { artist: t.grandparentTitle, playCount: 0 };
      e.playCount += p;
      agg.set(k, e);
      const oy = _yearOf(t.originallyAvailableAt || t.airDate) || _yearOf(t.parentTitle);
      if (oy && oy >= 1900) {
        const dec = Math.floor(oy / 10) * 10;
        decadeAgg.set(dec, (decadeAgg.get(dec) || 0) + p * Math.max((t.duration || 0) / 60000, 1));
      }
    }
    const top = [...agg.values()].sort((a, b) => b.playCount - a.playCount);
    const curTop = currentArtistsArr[0]?.artist;
    const prevTop = top[0]?.artist;
    const age = [...decadeAgg.entries()].sort((a, b) => b[1] - a[1])[0];

    return {
      year: prev,
      summary: {
        totalMinutes: Math.round(ms / 60000),
        totalPlays: plays,
        uniqueArtists: agg.size,
      },
      topArtist: prevTop,
      // "mudou o nº 1": comparação direta entre anos
      topArtistChanged: !!curTop && !!prevTop && curTop !== prevTop,
      ageLabel: age ? `anos ${String(age[0]).slice(2)}` : null,
      top3: top.slice(0, 3).map((t) => t.artist),
    };
  }
}

/** monthly: top 10 faixas e top 10 artistas com plays por mês (receipts). */
function _monthlyBreakdown(trackAgg, artistAgg, year) {
  const tracks = [...trackAgg.values()].slice(0, 50).map((t) => {
    const months = Array(12).fill(0);
    if (t.lastPlayedAt) {
      const d = new Date(t.lastPlayedAt * 1000);
      if (d.getUTCFullYear() === year) months[d.getUTCMonth()] = t.playCount;
    }
    return { title: t.title, artist: t.artist, playCount: t.playCount, months };
  });
  const artists = artistsArrSafe(artistAgg);
  return { tracks: tracks.slice(0, 10), artists };
}

function artistsArrSafe(artistAgg) {
  const arr = [...artistAgg.values()].map((a) => {
    const months = Array(12).fill(0);
    if (a.lastPlayedAt) {
      const d = new Date(a.lastPlayedAt * 1000);
      months[d.getUTCMonth()] = a.playCount;
    }
    return { artist: a.artist, playCount: a.playCount, months };
  });
  return arr.sort((x, y) => y.playCount - x.playCount).slice(0, 10);
}

function _yearOf(iso) {
  if (!iso) return null;
  const m = /^(\d{4})/.exec(String(iso));
  return m ? parseInt(m[1], 10) : null;
}

const SOUND_STATUSES = [
  { key: "married",     label: "Em um casamento",          desc: "Fidelidade total: um artista domina seu ano." },
  { key: "complicated", label: "É complicado",             desc: "Muitos repeats, mas pouca variedade nova." },
  { key: "triangle",    label: "Em um triângulo amoroso",  desc: "Três artistas dividem seu coração." },
  { key: "open",        label: "Em um relacionamento aberto", desc: "Você explora muito além do seu top 1." },
  { key: "distance",    label: "Relacionamento à distância", desc: "Poucos plays, mas intensos quando acontecem." },
  { key: "solo",        label: "Curtindo a própria companhia", desc: "Repeat com você mesmo: suas playlists mandam." },
];

function _soundStatus({ totalPlays, uniqueTracks, artistsArr, repeatRate, topArtistShare }) {
  if (!totalPlays) return null;
  const distinct = artistsArr.length;
  let s;
  if (topArtistShare > 0.35) s = "married";
  else if (repeatRate > 8 && topArtistShare < 0.2) s = "complicated";
  else if (distinct >= 3 && artistsArr[2] && artistsArr[2].playCount > totalPlays * 0.12) s = "triangle";
  else if (repeatRate < 4 && distinct > 25) s = "open";
  else if (totalPlays < 200) s = "distance";
  else s = "solo";
  const def = SOUND_STATUSES.find((x) => x.key === s);
  return { ...def, repeatRate: Math.round(repeatRate * 10) / 10, topArtistShare: Math.round(topArtistShare * 100) };
}

export { SOUND_STATUSES };


/** Frase de era musical — personalidade baseada na década dominante, share e ano médio. */
function _eraPhrase(decade, share, runnerUp, weightedYear) {
  const d = String(decade);
  const ru = runnerUp ? String(runnerUp[0]) : null;
  const deep = share >= 50;
  switch (decade) {
    case 1960: return deep ? "Coração de Vinil — você vive o auge da psicodelia" : "Alma sessentista com pés no presente";
    case 1970: return deep ? "Maré Prog — seu compasso parou nos anos 70" : (ru && ru >= 1990 ? "Ponte entre o riff setentista e o digital" : "Riff setentista mora em você");
    case 1980: return deep ? "Sintetizador é seu idioma nativo" : "Neon nos olhos, choruses no coração";
    case 1990: return deep ? "Flyer de rave e CD arranhado — anos 2000 nunca te pegaram" : "Geração Generator: alternância total";
    case 2000: return deep ? "Você é pós-milenio: iPod na veia, riff no sangue" : (weightedYear && weightedYear < 2000 ? "Viagem no tempo: o passado pesa mais que o presente" : "Do MP3 ao streaming sem perder o chão");
    case 2010: return deep ? "Streaming native — você cresceu junto com o algoritmo" : "Ouvido moderno, sede antiga";
    case 2020: return "Você ouve o presente como ninguém";
    default: return "Seu gosto não cabe numa década";
  }
}


/** Frase de gênero — personalidade baseada no top 3 e na diversidade. */
function _genrePhrase(topGenres, explored) {
  if (!topGenres?.length) return null;
  const g1 = topGenres[0];
  const g2 = topGenres[1];
  const g3 = topGenres[2];
  const diverse = explored >= 15;
  const dominant = g1.share >= 50;
  const name1 = g1.topSubgenre || g1.genre;
  const G = (s) => (s || "").toLowerCase();
  let core;
  if (dominant && G(g1.genre).includes("rock")) core = "Guitarra é seu órgão número cinco";
  else if (dominant && G(g1.genre).includes("metal")) core = "Mosh é seu aerobic: metal o ano inteiro";
  else if (dominant && (G(g1.genre).includes("mpb") || G(g1.genre).includes("samba") || G(g1.genre).includes("brasil"))) core = "Brasilidade no ouvido: seu coração fala português";
  else if (dominant && G(g1.genre).includes("eletronic")) core = "Batida é disciplina: o grid manda no seu ano";
  else if (dominant && G(g1.genre).includes("jazz")) core = "Você ouve nas entrelinhas e nos compassos ímpares";
  else if (dominant && G(g1.genre).includes("hip")) core = "Flow constante: letra por cima de tudo";
  else if (dominant) core = `${name1} é mais que gênero no seu ano — é identidade`;
  else core = `${name1} lidera, mas você não se prende`;
  const parts = [g2, g3].filter(Boolean).map((g) => g.topSubgenre || g.genre);
  if (parts.length && !dominant) {
    return `${core} — ${name1}, ${parts.join(" e ")} dividem seu ano`;
  }
  if (g2 && g1.share - (g2.share || 0) < 15) {
    return `${core} (com ${g2.topSubgenre || g2.genre} colado na cola)`;
  }
  if (diverse) return `${core} · ${explored} gêneros explorados`;
  return core;
}
