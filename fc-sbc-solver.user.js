// ==UserScript==
// @name         FC SBC Solver (local)
// @namespace    leo.fc.sbc
// @version      1.0.1
// @description  Solveur de DCE local et gratuit pour la Web App EA FC Ultimate Team. Lit ton club, peut placer l'équipe, ne valide jamais.
// @match        https://www.ea.com/*ea-sports-fc/ultimate-team/web-app/*
// @match        https://www.ea.com/ea-sports-fc/ultimate-team/web-app/*
// @grant        none
// @updateURL    https://raw.githubusercontent.com/leom33610/fc-sbc-solver/main/fc-sbc-solver.user.js
// @downloadURL  https://raw.githubusercontent.com/leom33610/fc-sbc-solver/main/fc-sbc-solver.user.js
// @sandbox      raw
// @inject-into  page
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  /* ------------------------------------------------------------------ */
  /*  Utilitaires                                                        */
  /* ------------------------------------------------------------------ */
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const jitter = (a, b) => a + Math.random() * (b - a);

  // Les services EA renvoient des EAObservable : on les transforme en Promise.
  function obs(o) {
    return new Promise((resolve, reject) => {
      if (!o || typeof o.observe !== 'function') return reject(new Error('Observable invalide'));
      const owner = {};
      o.observe(owner, function (sender, res) {
        try {
          sender.unobserve(owner);
        } catch (e) {
          /* ignore */
        }
        resolve(res);
      });
    });
  }

  // Certaines propriétés EA sont des méthodes, d'autres des getters : on gère les deux.
  const call = (o, n) => {
    try {
      const v = o[n];
      return typeof v === 'function' ? v.call(o) : v;
    } catch (e) {
      return undefined;
    }
  };

  const payload = (r) => (r && (r.response || r.data)) || {};

  function itemName(it) {
    try {
      const sd = it.getStaticData && it.getStaticData();
      if (sd) return sd.name || sd.knownAs || [sd.firstName, sd.lastName].filter(Boolean).join(' ') || '#' + it.definitionId;
    } catch (e) {
      /* ignore */
    }
    return '#' + it.definitionId;
  }

  function posName(typeId) {
    try {
      return (window.PlayerPosition && PlayerPosition[typeId]) || String(typeId);
    } catch (e) {
      return String(typeId);
    }
  }

  const linkedClub = (teamId) => {
    try {
      return repositories.TeamConfig.getLinkedTeam(teamId);
    } catch (e) {
      return teamId;
    }
  };
  const baseId = (it) => (it.databaseId != null ? it.databaseId : it.definitionId);

  /* ------------------------------------------------------------------ */
  /*  État                                                               */
  /* ------------------------------------------------------------------ */
  const state = {
    club: [], // UTItemEntity[]
    storageIds: new Set(),
    excluded: new Set(), // ids exclus manuellement
    loadedAt: null,
    sets: [],
    opts: { useTradables: true, useSpecials: false, useFavorites: false, useMarket: true },
    prices: null, // { ts, byRating: { 75: 400, … } } — prix plancher du marché par note
  };

  /* ------------------------------------------------------------------ */
  /*  Chargement du club (lecture seule, avec pauses entre les pages)    */
  /* ------------------------------------------------------------------ */
  async function fetchPile(searchFn, label, onProgress) {
    const all = [];
    const count = 91;
    let offset = 0;
    for (let page = 0; page < 40; page++) {
      const c = new UTSearchCriteriaDTO();
      c.type = SearchType.PLAYER;
      c.count = count;
      c.offset = offset;
      const r = await obs(searchFn(c));
      if (!r || r.success === false) throw new Error(label + ' : la requête a échoué (statut ' + (r && r.status) + ')');
      const d = payload(r);
      const items = d.items || [];
      const before = new Set(all.map((i) => i.id));
      const fresh = items.filter((i) => !before.has(i.id));
      all.push(...fresh);
      onProgress && onProgress(label + ' : ' + all.length + ' joueurs…');
      // La Web App renvoie le cumul déjà en cache : on avance de `count` en `count`
      // jusqu'à ce que le serveur indique que tout a été récupéré.
      if (items.length === 0 || fresh.length === 0 || d.retrievedAll === true) break;
      offset += count;
      await sleep(jitter(900, 1600)); // rythme humain, pour ne pas spammer les serveurs EA
    }
    return all;
  }

  async function loadClub(onProgress) {
    const club = await fetchPile((c) => services.Club.search(c), 'Club', onProgress);
    let storage = [];
    try {
      if (services.Item.searchStorageItems) {
        await sleep(jitter(800, 1300));
        storage = await fetchPile((c) => services.Item.searchStorageItems(c), 'Stockage DCE', onProgress);
      }
    } catch (e) {
      console.warn('[SBC Solver] stockage non lu :', e);
    }
    const seen = new Set();
    state.club = [];
    state.storageIds = new Set(storage.map((i) => i.id));
    for (const it of club.concat(storage)) {
      if (!it || seen.has(it.id)) continue;
      seen.add(it.id);
      if (call(it, 'isPlayer') === false) continue;
      state.club.push(it);
    }
    state.loadedAt = new Date();
    return state.club.length;
  }

  function activeSquadIds() {
    const ids = new Set();
    try {
      const sq = repositories.Squad.getSquadById(services.Squad.getActiveSquadId());
      const players = (sq && (sq.getPlayers ? sq.getPlayers() : sq._players)) || [];
      players.forEach((s) => {
        const it = s.item || (s.getItem && s.getItem());
        if (it && it.id) ids.add(it.id);
      });
    } catch (e) {
      /* pas de cache : tant pis */
    }
    return ids;
  }

  /* ------------------------------------------------------------------ */
  /*  Coût d'un joueur (ce qu'on « sacrifie »)                           */
  /* ------------------------------------------------------------------ */
  /* ------------------------------------------------------------------ */
  /*  Prix du marché : prix plancher par note (relevé une fois par jour)  */
  /* ------------------------------------------------------------------ */
  const PRICE_KEY = 'lsbc_prices_v2'; // v2 : les relevés v1 étaient faux (cache de la Web App)
  const PRICE_TTL = 12 * 3600 * 1000; // 12 h
  const MARKET_MIN = 75,
    MARKET_MAX = 88;
  // Estimations de départ (affinées par la recherche sur le marché)
  const GUESS = {
    75: 900,
    76: 900,
    77: 950,
    78: 950,
    79: 1000,
    80: 1000,
    81: 1100,
    82: 1100,
    83: 1200,
    84: 1400,
    85: 3000,
    86: 6000,
    87: 10000,
    88: 16000,
  };

  function roundPrice(p) {
    const step = p < 1000 ? 50 : p < 10000 ? 100 : p < 50000 ? 250 : p < 100000 ? 500 : 1000;
    return Math.max(200, Math.round(p / step) * step);
  }

  try {
    const saved = JSON.parse(localStorage.getItem(PRICE_KEY) || 'null');
    if (saved && Date.now() - saved.ts < PRICE_TTL) state.prices = saved;
  } catch (e) {
    /* stockage indisponible */
  }

  function buyNow(it) {
    try {
      const a = it.getAuctionData ? it.getAuctionData() : it._auction;
      return (a && (a.buyNowPrice || a.buyNow)) || 0;
    } catch (e) {
      return 0;
    }
  }

  // Le marché de la Web App n'a pas de filtre par note : on cherche par prix max,
  // et on vide le cache avant chaque recherche (sinon la Web App renvoie la page précédente).
  /* --- Compteur de recherches EA (fenêtre glissante d'une heure) et arrêts de sécurité --- */
  const REQ_KEY = 'lsbc_market_requests_v1';
  const REQ_LIMIT_KEY = 'lsbc_market_limit_v1';
  function reqLog() {
    try {
      const now = Date.now();
      return (JSON.parse(localStorage.getItem(REQ_KEY) || '[]') || []).filter((t) => now - t < 3600000);
    } catch (e) {
      return [];
    }
  }
  function reqLimit() {
    try {
      return Number(localStorage.getItem(REQ_LIMIT_KEY)) || 150;
    } catch (e) {
      return 150;
    }
  }
  function noteRequest() {
    const log = reqLog();
    log.push(Date.now());
    try {
      localStorage.setItem(REQ_KEY, JSON.stringify(log));
    } catch (e) {
      /* ignore */
    }
    window.dispatchEvent(new Event('lsbc-requests'));
  }
  // Codes EA qui imposent d'arrêter tout de suite.
  const STOP_CODES = {
    401: 'session expirée : recharge la Web App',
    429: 'trop de requêtes : EA limite le rythme, fais une pause de 15-30 min',
    458: 'captcha demandé : résous-le dans la Web App avant de continuer',
    461: 'accès refusé par EA',
    494: "marché des transferts bloqué par EA (soft ban) : arrête les recherches pour aujourd'hui",
    512: 'trop de requêtes : EA limite le rythme, fais une pause de 15-30 min',
    521: 'trop de requêtes : EA limite le rythme, fais une pause de 15-30 min',
    20000: 'compte banni',
  };
  class MarketStop extends Error {}

  async function marketSearch(maxBuy) {
    if (reqLog().length >= reqLimit())
      throw new MarketStop('limite de ' + reqLimit() + ' recherches par heure atteinte : pause automatique pour protéger ton compte.');
    try {
      services.Item.clearTransferMarketCache();
    } catch (e) {
      /* ignore */
    }
    const c = new UTSearchCriteriaDTO();
    c.type = SearchType.PLAYER;
    c.maxBuy = maxBuy;
    noteRequest();
    const r = await obs(services.Item.searchTransferMarket(c, 1));
    if (r && r.success === false) {
      const code = (r.error && r.error.code) || r.status;
      if (STOP_CODES[code]) throw new MarketStop(STOP_CODES[code] + ' (code ' + code + ').');
      throw new Error('le marché a refusé la recherche (code ' + code + '). Attends quelques minutes avant de réessayer.');
    }
    return payload(r).items || [];
  }

  // Tranches de prix explorées (chaque recherche renvoie 21 annonces de toutes notes).
  const BRACKETS = [700, 1000, 1500, 2200, 3200, 5000, 8000, 13000, 20000, 32000];

  async function sampleMarket(onProgress, label, maxBudget) {
    const listings = [];
    // Avec un budget, on ne fouille que les tranches utiles (moins de recherches, plus rapide).
    let brackets = BRACKETS;
    if (maxBudget) {
      brackets = BRACKETS.filter((b) => b < maxBudget);
      brackets.push(roundPrice(maxBudget));
    }
    for (let i = 0; i < brackets.length; i++) {
      onProgress && onProgress((label || 'Marché') + ' : tranche ' + (i + 1) + '/' + brackets.length + '…');
      const items = await marketSearch(brackets[i]);
      items.forEach((it) => {
        const bn = buyNow(it);
        if (bn && it.rating >= MARKET_MIN - 3) listings.push({ it, rating: it.rating, bn, left: secondsLeft(it) });
      });
      if (i < brackets.length - 1) await sleep(jitter(2500, 4000));
    }
    return listings;
  }

  function secondsLeft(it) {
    try {
      const a = it.getAuctionData ? it.getAuctionData() : it._auction;
      if (a && a.getSecondsRemaining) return a.getSecondsRemaining();
      return (a && a.expires) || 0;
    } catch (e) {
      return 0;
    }
  }

  // Revente estimée : prix plancher de la note, moins la taxe EA de 5 %.
  const resale = (r) => Math.floor(priceFor(r) * 0.95);

  // Cherche des cartes affichées sous le prix plancher de leur note (achat-revente de fourrage).
  async function findDeals(ratings, marginPct, onProgress, budget) {
    const bmin = (budget && budget.min) || 0;
    const bmax = (budget && budget.max) || 0;
    const all = await sampleMarket(onProgress, "Recherche d'affaires", bmax);
    // On rafraîchit les prix plancher là où on a vu des annonces (les autres notes gardent l'ancien relevé).
    const fresh = floorsFrom(all);
    const byRating = Object.assign({}, (state.prices && state.prices.byRating) || {});
    const seen = new Set(all.map((l) => l.rating));
    Object.keys(fresh).forEach((r) => {
      if (seen.has(Number(r)) || !byRating[r]) byRating[r] = fresh[r];
    });
    const listings = all.filter((l) => l.bn >= bmin && (!bmax || l.bn <= bmax));
    state.prices = { ts: Date.now(), byRating, n: all.length };
    try {
      localStorage.setItem(PRICE_KEY, JSON.stringify(state.prices));
    } catch (e) {
      /* ignore */
    }
    const want = new Set(ratings);
    const mine = listings.filter((l) => want.has(l.rating)).map((l) => ({ ...l, profit: resale(l.rating) - l.bn }));
    const deals = mine
      .filter((l) => l.profit > 0 && l.bn <= priceFor(l.rating) * (1 - marginPct / 100))
      .sort((a, b) => b.profit - a.profit);
    // Les annonces les plus proches du plancher, pour avoir toujours quelque chose à regarder.
    const ratio = (a, b) => a.bn / priceFor(a.rating) - b.bn / priceFor(b.rating);
    // On ne garde que les annonces proches de l'équilibre (perte de 15 % max) : le reste n'a aucun intérêt.
    const closeEnough = (l) => l.profit >= -0.15 * l.bn;
    let near = mine
      .filter((l) => !deals.includes(l) && closeEnough(l))
      .sort(ratio)
      .slice(0, 10);
    let nearAll = false;
    if (!near.length && !deals.length) {
      // Aucune annonce de la note choisie dans l'échantillon : on montre les meilleures toutes notes confondues.
      near = listings
        .filter((l) => l.rating >= MARKET_MIN && l.rating <= MARKET_MAX)
        .map((l) => ({ ...l, profit: resale(l.rating) - l.bn }))
        .filter(closeEnough)
        .sort(ratio)
        .slice(0, 10);
      nearAll = true;
    }
    return { deals, near, nearAll };
  }

  // Ouvre la recherche du marché de la Web App sur ce joueur, au prix d'achat immédiat max de l'annonce.
  // Le conteneur de navigation affiché : onglet courant de la barre d'onglets de la Web App.
  function findGameNav() {
    try {
      const nav = getAppMain().getRootViewController().getPresentedViewController().getCurrentViewController();
      return nav && typeof nav.pushViewController === 'function' ? nav : null;
    } catch (e) {
      return null;
    }
  }

  function openInMarket(l) {
    const nav = findGameNav();
    if (!nav)
      return setStatus("Impossible d'ouvrir le marché ici. Cherche « " + itemName(l.it) + ' » (' + l.rating + '), prix max ' + l.bn + '.');
    try {
      services.Item.clearTransferMarketCache();
      const c = new UTSearchCriteriaDTO();
      c.type = SearchType.PLAYER;
      c.defId = [l.it.definitionId];
      c.maskedDefId = l.it.databaseId || l.it.definitionId;
      c.maxBuy = l.bn;
      const ctrl = new UTMarketSearchResultsSplitViewController();
      ctrl.initWithSearchCriteria(c);
      nav.pushViewController(ctrl);
      setCollapsed(true);
      setStatus('Marché ouvert sur ' + itemName(l.it) + ' (max ' + l.bn.toLocaleString('fr-FR') + "). Achète si l'annonce est encore là.");
    } catch (e) {
      console.error(e);
      setStatus('Erreur : ' + e.message + '. Cherche « ' + itemName(l.it) + ' » manuellement, prix max ' + l.bn + '.');
    }
  }

  // Ce que vaut ton club à la revente (cartes échangeables, hors équipe active et favoris).
  function clubValue() {
    const active = activeSquadIds();
    const rows = state.club
      .filter((it) => it.tradable && !active.has(it.id) && !it.isFavorite && it.rating >= 75)
      .map((it) => ({ it, value: resale(it.rating), special: !!call(it, 'isSpecial') }))
      .sort((a, b) => b.value - a.value);
    return { rows, total: rows.reduce((a, r) => a + r.value, 0) };
  }

  // Prix plancher par note = 20e centile des annonces observées (robuste aux erreurs de mise en vente).
  function floorsFrom(listings) {
    const by = {};
    listings.forEach((l) => (by[l.rating] = by[l.rating] || []).push(l.bn));
    const byRating = {};
    for (let r = MARKET_MIN; r <= MARKET_MAX; r++) {
      const arr = (by[r] || []).sort((a, b) => a - b);
      byRating[r] = arr.length ? arr[Math.min(arr.length - 1, Math.floor(arr.length * 0.2))] : null;
    }
    // Notes sans annonce : on prend la note voisine la plus proche (au moins aussi cher qu'en dessous).
    for (let r = MARKET_MIN; r <= MARKET_MAX; r++) {
      if (byRating[r]) continue;
      let lo = r - 1;
      while (lo >= MARKET_MIN && !byRating[lo]) lo--;
      let hi = r + 1;
      while (hi <= MARKET_MAX && !byRating[hi]) hi++;
      byRating[r] = hi <= MARKET_MAX ? byRating[hi] : lo >= MARKET_MIN ? Math.round(byRating[lo] * 1.5) : null;
    }
    return byRating;
  }

  async function scanMarket(onProgress) {
    const listings = await sampleMarket(onProgress, 'Prix du marché');
    const byRating = floorsFrom(listings);
    state.prices = { ts: Date.now(), byRating, n: listings.length };
    try {
      localStorage.setItem(PRICE_KEY, JSON.stringify(state.prices));
    } catch (e) {
      /* ignore */
    }
    return byRating;
  }

  // Prix (en pièces) d'une carte or quelconque de cette note, réel si relevé sinon estimé.
  function priceFor(r) {
    if (r < MARKET_MIN) return r >= 65 ? 300 : 200;
    const p = state.prices && state.prices.byRating && state.prices.byRating[Math.min(r, MARKET_MAX)];
    if (p) return r > MARKET_MAX ? p * Math.pow(1.45, r - MARKET_MAX) : p;
    return GUESS[Math.min(r, MARKET_MAX)] * (r > MARKET_MAX ? Math.pow(1.45, r - MARKET_MAX) : 1);
  }
  const UNIT = () => priceFor(75); // les coûts sont exprimés en « prix d'un 75 »

  // Les achats ne sont proposés que si la DCE ne dépend pas du collectif ni de championnats/nations/clubs précis.
  function marketAllowed(ch) {
    const k = K();
    const ok = new Set([
      k.TEAM_RATING,
      k.TEAM_STAR_RATING,
      k.PLAYER_QUALITY,
      k.PLAYER_LEVEL,
      k.PLAYER_MIN_OVR,
      k.PLAYER_MAX_OVR,
      k.PLAYER_EXACT_OVR,
      k.PLAYER_RARITY,
      k.PLAYER_RARITY_GROUP,
      k.PLAYER_TRADABILITY,
    ]);
    return (ch.eligibilityRequirements || []).every((q) => {
      try {
        return !q.isCombinedRequirement && q.keys().every((x) => ok.has(parseInt(x, 10)));
      } catch (e) {
        return false;
      }
    });
  }

  // Carte « virtuelle » : n'importe quel joueur or de cette note acheté au prix plancher.
  function marketItem(r, n) {
    const tier = r <= 64 ? 1 : r <= 74 ? 2 : 3;
    const uid = -(r * 100 + n + 1);
    return {
      __market: true,
      id: 'mkt-' + r + '-' + n,
      databaseId: 'mkt-' + r + '-' + n,
      definitionId: uid,
      rating: r,
      rareflag: 0,
      tradable: true,
      owners: 0,
      teamId: uid,
      leagueId: uid,
      nationId: uid,
      possiblePositions: [],
      isValid: () => true,
      isCustomBrick: () => false,
      isManager: () => false,
      isSuperChem: () => false,
      isLegend: () => false,
      isLeagueHeroItem: () => false,
      isSpecial: () => false,
      getBaseRarity: () => 0,
      getTier: () => tier,
      belongsToGroup: () => false,
      getStaticData: () => ({ name: 'Joueur or ' + r + ' (marché)' }),
    };
  }

  function itemCost(it) {
    const r = it.rating;
    let c;
    if (state.prices) {
      // Prix réels connus : une carte échangeable vaut son prix de revente, une non échangeable ~30 %.
      c = priceFor(r) / UNIT();
      if (!it.tradable) c *= 0.3;
    } else {
      c = r < 75 ? 0.3 + (r - 45) * 0.02 : Math.pow(1.4, r - 75); // approx. de la courbe des prix
      if (it.tradable) c *= 1.35; // on préfère brûler les non-échangeables
    }
    let special = false;
    special = call(it, 'isSpecial');
    if (special === undefined) special = it.rareflag > 1;
    if (special) c *= 4;
    if (call(it, 'isLegend')) c *= 40;
    if (call(it, 'isLeagueHeroItem')) c *= 20;
    if (state.storageIds.has(it.id)) c *= 0.5; // le stockage DCE d'abord
    if (call(it, 'isDuplicate')) c *= 0.6;
    return c;
  }

  function buildPool() {
    const active = activeSquadIds();
    return state.club
      .filter((it) => {
        if (state.excluded.has(it.id)) return false;
        if (active.has(it.id)) return false;
        try {
          if (call(it, 'isManager')) return false;
          if (it.loans > 0 || call(it, 'isLimitedUse')) return false;
          if (call(it, 'isEvolutionInProgress')) return false;
          if (call(it, 'isActiveInAcademy')) return false;
          if (!state.opts.useFavorites && it.isFavorite) return false;
          if (!state.opts.useTradables && it.tradable) return false;
          let special = call(it, 'isSpecial');
          if (special === undefined) special = it.rareflag > 1;
          if (!state.opts.useSpecials && special && !state.storageIds.has(it.id)) it.__specialLocked = true;
          else it.__specialLocked = false;
        } catch (e) {
          return false;
        }
        return true;
      })
      .map((it) => ({ it, cost: itemCost(it) }));
  }

  function marketPool() {
    const out = [];
    for (let r = MARKET_MIN; r <= MARKET_MAX + 2; r++) {
      const cost = (priceFor(r) * 1.05) / UNIT(); // +5 % : la taxe/le temps d'achat
      for (let n = 0; n < 11; n++) out.push({ it: marketItem(r, n), cost });
    }
    return out;
  }

  /* ------------------------------------------------------------------ */
  /*  Évaluation d'une équipe                                            */
  /* ------------------------------------------------------------------ */
  const K = () => SBCEligibilityKey;
  const SC = () => SBCEligibilityScope;

  function compare(r, n, scope) {
    if (scope === SC().LOWER) return r <= n ? 0 : r - n;
    if (scope === SC().EXACT) return Math.abs(r - n);
    return r >= n ? 0 : n - r; // GREATER (par défaut)
  }

  function teamRating(items) {
    let floatCalc = false;
    try {
      floatCalc = services.Configuration.checkFeatureEnabled(UTServerSettingsRepository.KEY.SQUAD_RATING_FLOAT_CALCULATION_ENABLED);
    } catch (e) {
      /* ignore */
    }
    const a = 11;
    const valid = items.filter((it) => it && it.isValid && it.isValid());
    let n = valid.reduce((s, it) => s + it.rating, 0);
    if (floatCalc) {
      const avg = Math.min(n / a, 99);
      let o = n;
      valid.forEach((it) => {
        if (it.rating > avg) o += it.rating - avg;
      });
      n = Math.round(o);
    } else {
      const r = Math.min(Math.floor(n / a), 99);
      valid.forEach((it) => {
        if (it.rating > r) n += it.rating - r;
      });
    }
    return Math.min(Math.max(Math.floor(n / a), 0), 99);
  }

  function matchKey(key, vals, it, slotChem) {
    const k = K();
    const v = vals[0];
    switch (key) {
      case k.NATION_ID:
        return vals.includes(it.nationId);
      case k.LEAGUE_ID:
        return vals.includes(it.leagueId);
      case k.CLUB_ID:
        return vals.map(linkedClub).includes(linkedClub(it.teamId));
      case k.PLAYER_MIN_OVR:
        return it.rating >= v;
      case k.PLAYER_MAX_OVR:
        return it.rating <= v;
      case k.PLAYER_EXACT_OVR:
        return it.rating === v;
      case k.PLAYER_TRADABILITY:
        return !!it.tradable === (v === 0);
      case k.ALL_PLAYERS_CHEMISTRY_POINTS:
        return slotChem >= v;
      case k.PLAYER_RARITY:
        return vals.includes(it.rareflag);
      case k.PLAYER_RARITY_GROUP:
        return vals.some((g) => it.belongsToGroup && it.belongsToGroup(g));
      case k.PLAYER_LEVEL:
        return vals.includes(it.getTier());
      default:
        return false;
    }
  }

  // Renvoie l'écart (0 = exigence remplie) pour une exigence.
  function reqShortfall(req, ctx) {
    const k = K();
    if (req.isAttributeRequirement) return { short: 0, unsupported: true };
    const keys = req.keys().map((x) => parseInt(x, 10));
    const scope = req.scope;
    const players = ctx.nb; // [{it, idx, chem}]

    if (req.isCombinedRequirement) {
      const r = players.filter((p) => keys.every((key) => matchKey(key, req.getValue(key), p.it, p.chem))).length;
      return { short: compare(r, req.count, scope) };
    }
    if (keys.length !== 1) return { short: 0, unsupported: true };
    const key = keys[0];
    const vals = req.getValue(key) || [];
    const v = vals[0];
    const countBy = (fn) => players.filter((p) => fn(p.it, p)).length;
    const groups = (fn) => {
      const m = new Map();
      players.forEach((p) => {
        const g = fn(p.it);
        m.set(g, (m.get(g) || 0) + 1);
      });
      return m;
    };

    switch (key) {
      case k.TEAM_RATING:
        return { short: compare(ctx.rating, v, scope), w: 4 };
      case k.CHEMISTRY_POINTS:
        return { short: compare(ctx.chem, v, scope), w: 1.5 };
      case k.ALL_PLAYERS_CHEMISTRY_POINTS: {
        const sbcSlots = ctx.sbcSlots;
        const r = sbcSlots.filter((s) => s.chem >= v).length;
        return { short: compare(r, sbcSlots.length, SC().GREATER), w: 1.5 };
      }
      case k.PLAYER_QUALITY: {
        // GREATER : tous >= v ; LOWER : tous <= v ; EXACT : tous == v
        const bad = countBy((it) => {
          const t = it.getTier();
          return scope === SC().GREATER ? t < v : scope === SC().LOWER ? t > v : t !== v;
        });
        return { short: bad };
      }
      case k.PLAYER_LEVEL:
        return {
          short: compare(
            countBy((it) => vals.includes(it.getTier())),
            req.count,
            scope,
          ),
        };
      case k.SAME_NATION_COUNT:
        return { short: compare(Math.max(0, ...groups((it) => it.nationId).values()), v, scope) };
      case k.SAME_LEAGUE_COUNT:
        return { short: compare(Math.max(0, ...groups((it) => it.leagueId).values()), v, scope) };
      case k.SAME_CLUB_COUNT:
        return { short: compare(Math.max(0, ...groups((it) => linkedClub(it.teamId)).values()), v, scope) };
      case k.NATION_COUNT:
        return { short: compare(groups((it) => it.nationId).size, v, scope) };
      case k.LEAGUE_COUNT:
        return { short: compare(groups((it) => it.leagueId).size, v, scope) };
      case k.CLUB_COUNT:
        return { short: compare(groups((it) => linkedClub(it.teamId)).size, v, scope) };
      case k.NATION_ID:
      case k.LEAGUE_ID:
      case k.CLUB_ID:
      case k.PLAYER_RARITY:
      case k.PLAYER_RARITY_GROUP:
      case k.PLAYER_MIN_OVR:
      case k.PLAYER_MAX_OVR:
      case k.PLAYER_EXACT_OVR:
      case k.PLAYER_TRADABILITY:
        return {
          short: compare(
            countBy((it) => matchKey(key, vals, it)),
            req.count,
            scope,
          ),
        };
      case k.LEGEND_COUNT:
        return {
          short: compare(
            countBy((it) => call(it, 'isLegend')),
            v,
            scope,
          ),
        };
      case k.FIRST_OWNER_PLAYERS_COUNT:
        return {
          short: compare(
            countBy((it) => it.owners === 1),
            v,
            scope,
          ),
        };
      case k.STATUS_IN_EVOLUTIONS: {
        const want = Boolean(v);
        return {
          short: compare(
            countBy((it) => !!call(it, 'isEvolutionInProgress') === want),
            req.count,
            scope,
          ),
        };
      }
      default:
        return { short: 0, unsupported: true };
    }
  }

  function makeEvaluator(ch, squad) {
    const formation = squad._formation || (squad.getFormation && squad.getFormation());
    const slotsAll = squad._players || [];
    let bricks = [];
    try {
      bricks = squad.getAllBrickIndices();
    } catch (e) {
      bricks = (squad.simpleBrickIndices || []).concat(squad.customBrickIndices || []);
    }
    const simpleBricks = squad.simpleBrickIndices || [];
    const fill = [];
    for (let i = 0; i < 11; i++) if (!bricks.includes(i)) fill.push(i);
    const posType = (i) => {
      try {
        const p = formation.getPosition(i);
        return p ? p.typeId : -1;
      } catch (e) {
        return -1;
      }
    };
    const fixedItems = [];
    for (let i = 0; i < 11; i++) fixedItems[i] = slotsAll[i] ? slotsAll[i].item : null;
    let manager = null;
    try {
      manager = squad.getManager().item;
    } catch (e) {
      /* ignore */
    }
    const calc = squad.chemCalculator;
    const reqs = ch.eligibilityRequirements || [];
    // Le calcul du collectif est coûteux : on ne le fait que si la DCE en demande.
    const needChem = reqs.some((q) => {
      try {
        return q.keys().some((x) => [K().CHEMISTRY_POINTS, K().ALL_PLAYERS_CHEMISTRY_POINTS].includes(parseInt(x, 10)));
      } catch (e) {
        return true;
      }
    });
    const isOr = ch.eligibilityOperation === SBCEligibilityOperation.OR;

    function evaluate(chosen) {
      // chosen: tableau aligné sur fill → {it, cost}
      const items = fixedItems.slice();
      fill.forEach((slot, j) => {
        items[slot] = chosen[j].it;
      });
      let chemVO = null,
        chem = 0;
      if (needChem)
        try {
          chemVO = calc.calculate(formation, items, manager ? [manager] : []);
          chem = chemVO.chemistry;
        } catch (e) {
          /* ignore */
        }
      const slotChem = (i) => {
        try {
          return chemVO.getSlotChemistry(i).points;
        } catch (e) {
          return 0;
        }
      };
      const nb = fill.map((slot, j) => ({ it: chosen[j].it, idx: slot, chem: slotChem(slot) }));
      const sbcSlots = [];
      for (let i = 0; i < 11; i++) if (!simpleBricks.includes(i)) sbcSlots.push({ idx: i, chem: slotChem(i) });
      const ctx = { nb, rating: teamRating(items), chem, sbcSlots };
      const details = reqs.map((req) => Object.assign({ req }, reqShortfall(req, ctx)));
      let penalty = 0;
      if (isOr) penalty = Math.min(...details.map((d) => d.short * (d.w || 1)));
      else penalty = details.reduce((s, d) => s + d.short * (d.w || 1), 0);
      const cost = chosen.reduce((s, c) => s + c.cost * (c.it.__specialLocked ? 25 : 1), 0);
      return { cost, penalty, score: cost + penalty * 300, ctx, details, slotChem };
    }
    // Pour l'affichage final, on calcule quand même le collectif une fois.
    function slotChemFor(chosen) {
      const items = fixedItems.slice();
      fill.forEach((slot, j) => {
        items[slot] = chosen[j].it;
      });
      try {
        const vo = calc.calculate(formation, items, manager ? [manager] : []);
        return {
          total: vo.chemistry,
          slot: (i) => {
            try {
              return vo.getSlotChemistry(i).points;
            } catch (e) {
              return 0;
            }
          },
        };
      } catch (e) {
        return { total: 0, slot: () => 0 };
      }
    }
    return { evaluate, fill, posType, formation, reqs, needChem, slotChemFor };
  }

  /* ------------------------------------------------------------------ */
  /*  Solveur : glouton + recuit simulé                                  */
  /* ------------------------------------------------------------------ */
  function guidedFilter(detail, ev, cur) {
    const k = K();
    const req = detail.req;
    let keys = [];
    try {
      keys = req.keys().map((x) => parseInt(x, 10));
    } catch (e) {
      return null;
    }
    const key = keys[0];
    const vals = (req.getValue && req.getValue(key)) || [];
    const v = vals[0];
    const inSquad = (fn) => new Set(cur.map((c) => fn(c.it)));
    const mostCommon = (fn) => {
      const m = new Map();
      cur.forEach((c) => {
        const g = fn(c.it);
        m.set(g, (m.get(g) || 0) + 1);
      });
      let best = null,
        bc = -1;
      m.forEach((n, g) => {
        if (n > bc) {
          bc = n;
          best = g;
        }
      });
      return best;
    };
    if (req.isCombinedRequirement)
      return (it) => keys.every((kk) => kk === k.ALL_PLAYERS_CHEMISTRY_POINTS || matchKey(kk, req.getValue(kk), it, 3));
    switch (key) {
      case k.TEAM_RATING: {
        const minR = Math.min(...cur.map((c) => c.it.rating));
        return (it) => it.rating > minR && it.rating <= minR + 6;
      }
      case k.CHEMISTRY_POINTS:
      case k.ALL_PLAYERS_CHEMISTRY_POINTS: {
        const L = mostCommon((it) => it.leagueId),
          N = mostCommon((it) => it.nationId),
          C = mostCommon((it) => linkedClub(it.teamId));
        return (it) => it.leagueId === L || it.nationId === N || linkedClub(it.teamId) === C;
      }
      case k.PLAYER_QUALITY:
        return req.scope === SC().LOWER
          ? (it) => it.getTier() <= v
          : req.scope === SC().EXACT
            ? (it) => it.getTier() === v
            : (it) => it.getTier() >= v;
      // « Max X du même … » (LOWER) : on remplace des joueurs du groupe majoritaire par d'autres.
      // « Min X du même … » (GREATER) : on ajoute des joueurs du groupe majoritaire.
      case k.SAME_NATION_COUNT: {
        const g = mostCommon((it) => it.nationId);
        return req.scope === SC().LOWER ? (it) => it.nationId !== g : (it) => it.nationId === g;
      }
      case k.SAME_LEAGUE_COUNT: {
        const g = mostCommon((it) => it.leagueId);
        return req.scope === SC().LOWER ? (it) => it.leagueId !== g : (it) => it.leagueId === g;
      }
      case k.SAME_CLUB_COUNT: {
        const g = mostCommon((it) => linkedClub(it.teamId));
        return req.scope === SC().LOWER ? (it) => linkedClub(it.teamId) !== g : (it) => linkedClub(it.teamId) === g;
      }
      case k.NATION_COUNT: {
        const s = inSquad((it) => it.nationId);
        return req.scope === SC().LOWER ? (it) => s.has(it.nationId) : (it) => !s.has(it.nationId);
      }
      case k.LEAGUE_COUNT: {
        const s = inSquad((it) => it.leagueId);
        return req.scope === SC().LOWER ? (it) => s.has(it.leagueId) : (it) => !s.has(it.leagueId);
      }
      case k.CLUB_COUNT: {
        const s = inSquad((it) => linkedClub(it.teamId));
        return req.scope === SC().LOWER ? (it) => s.has(linkedClub(it.teamId)) : (it) => !s.has(linkedClub(it.teamId));
      }
      case k.LEGEND_COUNT:
        return (it) => call(it, 'isLegend');
      case k.FIRST_OWNER_PLAYERS_COUNT:
        return (it) => it.owners === 1;
      default:
        if (req.scope === SC().LOWER) return (it) => !matchKey(key, vals, it);
        return (it) => matchKey(key, vals, it);
    }
  }

  // Pour une DCE dont les seules exigences sont la note d'équipe (et éventuellement « Min. Or/Argent »),
  // seule la liste des notes compte : on énumère les combinaisons de notes avec élagage par le coût.
  function exactRatingSolve(ch, ev, pool, n) {
    const k = K();
    let target = null,
      minR = 0;
    for (const q of ch.eligibilityRequirements || []) {
      let keys;
      try {
        keys = q.keys().map((x) => parseInt(x, 10));
      } catch (e) {
        return null;
      }
      if (q.isCombinedRequirement || keys.length !== 1) return null;
      const v = (q.getValue(keys[0]) || [])[0];
      if (keys[0] === k.TEAM_RATING && q.scope !== SC().LOWER && q.scope !== SC().EXACT) target = v;
      else if (keys[0] === k.PLAYER_QUALITY && q.scope === SC().GREATER) minR = v >= 3 ? 75 : v === 2 ? 65 : 0;
      else return null;
    }
    if (target == null || ch.eligibilityOperation === SBCEligibilityOperation.OR) return null;

    // Par note : les cartes disponibles, de la moins chère à la plus chère (une seule version par joueur).
    const byR = new Map();
    const seenBase = new Set();
    for (const p of pool) {
      const r = p.it.rating;
      if (r < minR || r < target - 12 || r > target + 7) continue;
      const b = baseId(p.it);
      if (seenBase.has(b)) continue;
      seenBase.add(b);
      if (!byR.has(r)) byR.set(r, []);
      byR.get(r).push(p);
    }
    byR.forEach((list) => list.sort((a, b) => a.cost - b.cost));
    // Attention : la formule de note d'EA n'est pas monotone (un joueur plus faible peut faire monter la note),
    // donc pas d'élagage par la note, seulement par le coût. On part des notes les moins chères.
    const ratings = [...byR.keys()].sort((a, b) => a - b);
    if (!ratings.length) return null;
    const fixed = []; // emplacements bloqués déjà remplis : aucune note fixe ici (fill couvre les emplacements libres)
    // Borne inférieure de coût : les `left` cartes les moins chères parmi les notes restantes.
    const suffix = ratings.map((_, i) => {
      const costs = [];
      for (let j = i; j < ratings.length; j++) byR.get(ratings[j]).forEach((p) => costs.push(p.cost));
      costs.sort((a, b) => a - b);
      const pre = [0];
      for (let j = 0; j < Math.min(costs.length, n); j++) pre.push(pre[j] + costs[j]);
      return pre;
    });

    let best = null,
      bestCost = Infinity,
      nodes = 0;
    const counts = new Array(ratings.length).fill(0);
    const ratingOf = (cnts) => {
      const list = [];
      cnts.forEach((c, i) => {
        for (let j = 0; j < c; j++) list.push({ rating: ratings[i], isValid: () => true });
      });
      return teamRating(list.concat(fixed));
    };
    function dfs(i, left, cost) {
      if (++nodes > 2000000) return;
      if (i < ratings.length) {
        const pre = suffix[i];
        if (left >= pre.length) return; // pas assez de cartes restantes
        if (cost + pre[left] >= bestCost) return;
      } else if (left > 0) return;
      if (left === 0) {
        if (ratingOf(counts) >= target) {
          bestCost = cost;
          best = counts.slice();
        }
        return;
      }
      if (i >= ratings.length) return;
      const list = byR.get(ratings[i]);
      const max = Math.min(left, list.length);
      let c = 0;
      for (let take = max; take >= 0; take--) {
        c = 0;
        for (let j = 0; j < take; j++) c += list[j].cost;
        counts[i] = take;
        dfs(i + 1, left - take, cost + c);
      }
      counts[i] = 0;
    }
    dfs(0, n, 0);
    if (!best) return null;
    const out = [];
    best.forEach((c, i) => {
      for (let j = 0; j < c; j++) out.push(byR.get(ratings[i])[j]);
    });
    return out;
  }

  async function solve(ch, squad, onProgress) {
    const ev = makeEvaluator(ch, squad);
    const useMarket = state.opts.useMarket && marketAllowed(ch);
    const pool = buildPool()
      .concat(useMarket ? marketPool() : [])
      .sort((a, b) => a.cost - b.cost);
    const n = ev.fill.length;
    if (pool.length < n) throw new Error('Pas assez de joueurs utilisables dans le club (' + pool.length + ').');

    // Départ glouton : les moins chers, en respectant les postes si possible.
    const used = new Set();
    const chosen = [];
    ev.fill.forEach((slot) => {
      const pt = ev.posType(slot);
      let pick = pool.find((p) => !used.has(baseId(p.it)) && p.it.possiblePositions && p.it.possiblePositions.includes(pt));
      if (!pick) pick = pool.find((p) => !used.has(baseId(p.it)));
      used.add(baseId(pick.it));
      chosen.push(pick);
    });

    // DCE « note d'équipe seulement » : calcul exact de la combinaison de notes la moins chère.
    const exact = exactRatingSolve(ch, ev, pool, n);
    if (exact) {
      const e = ev.evaluate(exact);
      if (e.penalty === 0) {
        if (!ev.needChem) {
          const c = ev.slotChemFor(exact);
          e.ctx.chem = c.total;
          e.slotChem = c.slot;
        }
        return { ev, best: exact, bestE: e, ms: 0, poolSize: pool.length, useMarket, exact: true };
      }
    }

    const start = chosen.slice(),
      startE = ev.evaluate(start);
    let gBest = start,
      gBestE = startE;
    const better = (a, b) => a.penalty < b.penalty || (a.penalty === b.penalty && a.cost < b.cost);
    const ATTEMPTS = 4;
    const t0 = performance.now();
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      let best = start.slice(),
        bestE = startE;
      const RUNS = 3;
      const ITER = 22000;
      const T0 = 60,
        T1 = 0.05;
      let cur, curE;

      for (let run = 0; run < RUNS; run++) {
        // chaque passe repart de la meilleure solution trouvée, avec une température qui remonte
        cur = best.slice();
        curE = bestE;
        for (let iter = 0; iter < ITER; iter++) {
          const T = T0 * Math.pow(T1 / T0, iter / ITER);
          const next = cur.slice();
          const r = Math.random();
          if (r < 0.15 && n > 1) {
            // échange de deux postes (utile pour le collectif)
            const a = Math.floor(Math.random() * n),
              b = Math.floor(Math.random() * n);
            [next[a], next[b]] = [next[b], next[a]];
          } else {
            const unmet = curE.details.filter((d) => d.short > 0 && !d.unsupported);
            let cand = null,
              slotJ = Math.floor(Math.random() * n);
            if (unmet.length && r < 0.65) {
              const d = unmet[Math.floor(Math.random() * unmet.length)];
              const f = guidedFilter(d, ev, cur);
              if (f) {
                const opts = pool.filter((p) => f(p.it));
                if (opts.length) {
                  // biais vers les moins chers
                  cand = opts[Math.floor(Math.pow(Math.random(), 2.5) * opts.length)];
                  const bad = cur.map((c, j) => (f(c.it) ? -1 : j)).filter((j) => j >= 0);
                  if (bad.length) slotJ = bad[Math.floor(Math.random() * bad.length)];
                }
              }
            }
            if (!cand && !unmet.length && Math.random() < 0.5) {
              // Équipe déjà valide : on cherche un remplaçant moins cher de note égale ou supérieure.
              const cur0 = cur[slotJ];
              const cheaper = pool.filter((p) => p.it.rating >= cur0.it.rating && p.cost < cur0.cost);
              if (cheaper.length) cand = cheaper[Math.floor(Math.pow(Math.random(), 2) * cheaper.length)];
            }
            if (!cand) cand = pool[Math.floor(Math.pow(Math.random(), 3) * pool.length)];
            const inUse = new Set(cur.map((c, j) => (j === slotJ ? null : baseId(c.it))));
            if (inUse.has(baseId(cand.it))) continue;
            // place-le à un poste où il a du collectif si possible
            const pt = ev.posType(ev.fill[slotJ]);
            if (cand.it.possiblePositions && !cand.it.possiblePositions.includes(pt) && Math.random() < 0.5) {
              const alt = ev.fill.findIndex(
                (s, j) => cand.it.possiblePositions.includes(ev.posType(s)) && !(cur[j].it.possiblePositions || []).includes(ev.posType(s)),
              );
              if (alt >= 0 && alt !== slotJ) {
                next[alt] = cand;
                next[slotJ] = cur[alt];
              } else next[slotJ] = cand;
            } else next[slotJ] = cand;
          }
          const e = ev.evaluate(next);
          const delta = e.score - curE.score;
          if (delta <= 0 || Math.random() < Math.exp(-delta / T)) {
            cur = next;
            curE = e;
            if (e.penalty < bestE.penalty || (e.penalty === bestE.penalty && e.cost < bestE.cost)) {
              best = next;
              bestE = e;
            }
          }
          if (iter % 1500 === 0) {
            onProgress &&
              onProgress('Recherche (essai ' + (attempt + 1) + ')… ' + Math.round(((run * ITER + iter) / (RUNS * ITER)) * 100) + ' %');
            await sleep(0);
          }
        }
      }
      if (better(bestE, gBestE)) {
        gBest = best;
        gBestE = bestE;
      }
      // On s'arrête dès qu'on a une solution valide confirmée par 2 essais (le 2e cherche moins cher).
      // Sans collectif à calculer, les essais sont rapides : on les fait tous pour garder le moins cher.
      if (gBestE.penalty === 0 && attempt >= 1 && ev.needChem) break;
    }
    if (!ev.needChem) {
      const c = ev.slotChemFor(gBest);
      gBestE.ctx.chem = c.total;
      gBestE.slotChem = c.slot;
    }
    return { ev, best: gBest, bestE: gBestE, ms: Math.round(performance.now() - t0), poolSize: pool.length, useMarket };
  }

  /* ------------------------------------------------------------------ */
  /*  Interface                                                          */
  /* ------------------------------------------------------------------ */
  const css = `
  #lsbc-btn{position:fixed;right:18px;bottom:18px;z-index:99999;background:#18e0a1;color:#0b1220;border:0;border-radius:24px;padding:10px 16px;font:600 14px system-ui,sans-serif;cursor:pointer;box-shadow:0 4px 14px rgba(0,0,0,.4)}
  #lsbc-panel{position:fixed;right:18px;bottom:70px;width:400px;z-index:99999;background:#0f1726;color:#e6edf7;border:1px solid #2a3a55;border-radius:12px;font:13px/1.4 system-ui,sans-serif;box-shadow:0 10px 30px rgba(0,0,0,.5);display:none;opacity:.97}
  #lsbc-head{display:flex;align-items:center;gap:6px;padding:8px 10px 8px 14px;cursor:move;user-select:none;border-bottom:1px solid #22314d}
  #lsbc-head b{flex:1;font-size:14px}
  #lsbc-head button{margin:0;padding:2px 9px;font-size:14px;line-height:1.2}
  #lsbc-body{padding:8px 14px 14px;max-height:60vh;overflow:auto}
  #lsbc-panel.collapsed #lsbc-body{display:none}
  #lsbc-panel.collapsed #lsbc-head{border-bottom:0}
  #lsbc-mini{display:none;flex:2;color:#8a9bb8;font-size:11px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  #lsbc-panel.collapsed #lsbc-mini{display:block}
  #lsbc-panel.collapsed #lsbc-head b{flex:0 0 auto}
  #lsbc-panel h3{margin:0 0 8px;font-size:15px}
  #lsbc-panel button{background:#22314d;color:#e6edf7;border:1px solid #34486c;border-radius:6px;padding:5px 9px;cursor:pointer;font-size:12px;margin:2px}
  #lsbc-panel button.pri{background:#18e0a1;color:#0b1220;border-color:#18e0a1;font-weight:600}
  #lsbc-panel select{width:100%;background:#16213a;color:#e6edf7;border:1px solid #34486c;border-radius:6px;padding:5px;margin:4px 0}
  #lsbc-panel table{width:100%;border-collapse:collapse;margin-top:8px}
  #lsbc-panel td,#lsbc-panel th{padding:3px 4px;border-bottom:1px solid #22314d;text-align:left;font-size:12px}
  #lsbc-panel .ok{color:#18e0a1}#lsbc-panel .ko{color:#ff6b6b}#lsbc-panel .mut{color:#8a9bb8}
  #lsbc-panel label{display:block;margin:2px 0}
  #lsbc-status{margin:6px 0;color:#8a9bb8;min-height:18px}
  #lsbc-tabs{display:flex;gap:4px;margin-bottom:6px}
  #lsbc-tabs button.on{background:#18e0a1;color:#0b1220;border-color:#18e0a1;font-weight:600}
  #lsbc-panel input[type=number]{width:60px;background:#16213a;color:#e6edf7;border:1px solid #34486c;border-radius:6px;padding:3px}`;

  function el(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    Object.entries(attrs || {}).forEach(([k, v]) => {
      if (k === 'on') Object.entries(v).forEach(([ev, fn]) => e.addEventListener(ev, fn));
      else if (k === 'html') e.innerHTML = v;
      else e.setAttribute(k, v);
    });
    kids.flat().forEach((k) => e.append(k instanceof Node ? k : document.createTextNode(String(k))));
    return e;
  }

  const priceInfo = document.createElement('span');
  priceInfo.className = 'mut';
  function refreshPriceInfo() {
    setTimeout(() => {
      try {
        priceInfoMirror.textContent = priceInfo.textContent;
      } catch (e) {
        /* pas encore créé */
      }
    }, 0);
    if (!state.prices) {
      priceInfo.textContent = ' (prix estimés)';
      return;
    }
    const h = Math.round((Date.now() - state.prices.ts) / 3600000);
    const b = state.prices.byRating || {};
    priceInfo.textContent =
      ' relevés il y a ' + h + ' h · 82 : ' + (b[82] || '?') + ' · 84 : ' + (b[84] || '?') + ' · 86 : ' + (b[86] || '?');
  }
  refreshPriceInfo();

  async function onScanMarket() {
    if (!confirmScan()) return;
    try {
      await scanMarket(setStatus);
      refreshPriceInfo();
      setStatus('Prix du marché relevés (notes ' + MARKET_MIN + ' à ' + MARKET_MAX + ').');
    } catch (e) {
      console.error(e);
      setStatus('Erreur : ' + e.message);
      refreshPriceInfo();
    }
  }
  function confirmScan() {
    // Pas de boîte de dialogue : un second clic dans les 5 s confirme.
    const now = Date.now();
    if (onScanMarket._armed && now - onScanMarket._armed < 5000) {
      onScanMarket._armed = 0;
      return true;
    }
    onScanMarket._armed = now;
    setStatus('10 recherches espacées sur le marché (~40 s). Reclique sur « Relever les prix » pour confirmer.');
    return false;
  }

  let panel,
    statusEl,
    setSel,
    chSel,
    resultEl,
    current = { ch: null, squad: null };
  const setStatus = (t) => {
    if (statusEl) statusEl.textContent = t;
    const mini = document.getElementById('lsbc-mini');
    if (mini) {
      mini.textContent = t;
      mini.title = t;
    }
  };

  function buildUI() {
    if (document.getElementById('lsbc-btn')) return;
    document.head.append(el('style', {}, css));
    const btn = el(
      'button',
      {
        id: 'lsbc-btn',
        on: {
          click: () => {
            panel.style.display = panel.style.display === 'block' ? 'none' : 'block';
          },
        },
      },
      '🧩 Solveur DCE',
    );
    statusEl = el('div', { id: 'lsbc-status' });
    setSel = el('select', { on: { change: onSetChange } }, el('option', { value: '' }, '— choisis une DCE —'));
    chSel = el('select', {}, el('option', { value: '' }, '— défi —'));
    resultEl = el('div');
    const opt = (key, label) => {
      const cb = el('input', { type: 'checkbox' });
      cb.checked = state.opts[key];
      cb.addEventListener('change', () => {
        state.opts[key] = cb.checked;
      });
      return el('label', {}, cb, ' ', label);
    };
    panel = el(
      'div',
      { id: 'lsbc-panel' },
      el(
        'div',
        {},
        el('button', { class: 'pri', on: { click: onLoadClub } }, '1. Charger mon club'),
        el('button', { on: { click: onLoadSets } }, '2. Charger les DCE'),
      ),
      statusEl,
      setSel,
      chSel,
      el(
        'div',
        {},
        opt('useTradables', 'Autoriser les joueurs échangeables'),
        opt('useSpecials', 'Autoriser les cartes spéciales'),
        opt('useFavorites', 'Autoriser les favoris'),
        opt('useMarket', 'Proposer des achats sur le marché (DCE de note uniquement)'),
      ),
      el('div', {}, el('button', { on: { click: onScanMarket } }, '💰 Relever les prix du marché'), priceInfo),
      el(
        'div',
        {},
        el('button', { class: 'pri', on: { click: onSolve } }, '3. Résoudre'),
        el(
          'button',
          {
            on: {
              click: () => {
                state.excluded.clear();
                setStatus('Exclusions réinitialisées.');
              },
            },
          },
          'Réinitialiser les exclusions',
        ),
      ),
      resultEl,
      el(
        'div',
        { class: 'mut', style: 'margin-top:8px' },
        "Le script ne valide jamais une DCE : « Placer » remplit et enregistre l'équipe, la validation reste à toi.",
      ),
    );
    // En-tête : déplaçable, avec boutons réduire / fermer
    const body = el('div', { id: 'lsbc-body' });
    const dceTab = el('div', {});
    [...panel.childNodes].forEach((n) => dceTab.append(n));
    const tradeTab = buildTradeTab();
    tradeTab.style.display = 'none';
    const tabBtns = [];
    const showTab = (i) => {
      [dceTab, tradeTab].forEach((t, j) => (t.style.display = j === i ? '' : 'none'));
      tabBtns.forEach((b, j) => b.classList.toggle('on', j === i));
      // le statut est partagé : on le déplace dans l'onglet visible
      (i === 0 ? dceTab : tradeTab).prepend(statusEl);
    };
    tabBtns.push(
      el('button', { on: { click: () => showTab(0) } }, '🧩 DCE'),
      el('button', { on: { click: () => showTab(1) } }, '💹 Achat-revente'),
    );
    body.append(el('div', { id: 'lsbc-tabs' }, tabBtns), dceTab, tradeTab);
    showTab(0);
    const minBtn = el(
      'button',
      { title: 'Réduire / agrandir', on: { click: () => setCollapsed(!panel.classList.contains('collapsed')) } },
      '–',
    );
    const head = el(
      'div',
      { id: 'lsbc-head' },
      el('b', {}, '🧩 Solveur DCE'),
      el('span', { id: 'lsbc-mini' }),
      minBtn,
      el('button', { title: 'Fermer (le bouton vert le rouvre)', on: { click: () => (panel.style.display = 'none') } }, '✕'),
    );
    panel.append(head, body);
    document.body.append(btn, panel);
    restoreUI();
    makeDraggable(head);
  }

  /* --- Réduction, déplacement, mémorisation de la position --- */
  const UI_KEY = 'lsbc_ui_v1';
  function saveUI() {
    try {
      localStorage.setItem(
        UI_KEY,
        JSON.stringify({ collapsed: panel.classList.contains('collapsed'), left: panel.style.left, top: panel.style.top }),
      );
    } catch (e) {
      /* ignore */
    }
  }
  function restoreUI() {
    try {
      const ui = JSON.parse(localStorage.getItem(UI_KEY) || 'null');
      if (!ui) return;
      if (ui.collapsed) panel.classList.add('collapsed');
      if (ui.left && ui.top) placeAt(parseInt(ui.left, 10), parseInt(ui.top, 10));
    } catch (e) {
      /* ignore */
    }
  }
  function setCollapsed(c) {
    panel.classList.toggle('collapsed', c);
    panel.querySelector('#lsbc-head button').textContent = c ? '▢' : '–';
    saveUI();
  }
  function placeAt(x, y) {
    const w = panel.offsetWidth || 400;
    x = Math.max(0, Math.min(window.innerWidth - Math.min(w, 120), x));
    y = Math.max(0, Math.min(window.innerHeight - 40, y));
    panel.style.left = x + 'px';
    panel.style.top = y + 'px';
    panel.style.right = 'auto';
    panel.style.bottom = 'auto';
  }
  function makeDraggable(handle) {
    let dx = 0,
      dy = 0,
      dragging = false;
    handle.addEventListener('mousedown', (e) => {
      if (e.target.tagName === 'BUTTON') return;
      const r = panel.getBoundingClientRect();
      dx = e.clientX - r.left;
      dy = e.clientY - r.top;
      dragging = true;
      e.preventDefault();
    });
    window.addEventListener('mousemove', (e) => {
      if (dragging) placeAt(e.clientX - dx, e.clientY - dy);
    });
    window.addEventListener('mouseup', () => {
      if (dragging) {
        dragging = false;
        saveUI();
      }
    });
  }

  /* --- Onglet Achat-revente --- */
  function buildTradeTab() {
    const out = el('div');
    const ratingSel = el('select', {}, el('option', { value: 'all' }, 'Toutes les notes 75-88 (10 recherches, ~40 s)'));
    for (let r = MARKET_MIN; r <= MARKET_MAX; r++) ratingSel.append(el('option', { value: r }, 'Note ' + r));
    ratingSel.value = 'all';
    const margin = el('input', { type: 'number', min: '0', max: '60', value: '10' });
    const budMin = el('input', { type: 'number', min: '0', step: '100', value: '0', style: 'width:70px' });
    const budMax = el('input', { type: 'number', min: '0', step: '500', value: '10000', style: 'width:80px' });
    const list = el('div');
    const clubBox = el('div');

    async function onDeals() {
      if (!state.prices)
        return setStatus("Relève d'abord les prix du marché (onglet DCE ou bouton ci-dessous) : ils servent de référence.");
      const ratings =
        ratingSel.value === 'all' ? [...Array(MARKET_MAX - MARKET_MIN + 1)].map((_, i) => MARKET_MIN + i) : [Number(ratingSel.value)];
      try {
        const { deals, near, nearAll } = await findDeals(ratings, Number(margin.value) || 0, setStatus, {
          min: Number(budMin.value) || 0,
          max: Number(budMax.value) || 0,
        });
        list.innerHTML = '';
        const fmt = (n) => n.toLocaleString('fr-FR');
        const mins = (s) => (s > 3600 ? Math.round(s / 3600) + ' h' : Math.max(1, Math.round(s / 60)) + ' min');
        const table = (rows) =>
          el(
            'table',
            {},
            el(
              'tr',
              {},
              el('th', {}, 'Joueur'),
              el('th', {}, 'Note'),
              el('th', {}, 'Achat'),
              el('th', {}, 'Plancher'),
              el('th', {}, 'Gain'),
              el('th', {}, '%'),
              el('th', {}, 'Reste'),
              el('th', {}, ''),
            ),
            rows.map((d) =>
              el(
                'tr',
                {},
                el('td', {}, itemName(d.it)),
                el('td', {}, d.rating),
                el('td', {}, fmt(d.bn)),
                el('td', { class: 'mut' }, fmt(Math.round(priceFor(d.rating)))),
                el('td', { class: d.profit > 0 ? 'ok' : 'ko' }, (d.profit > 0 ? '+' : '') + fmt(d.profit)),
                el('td', { class: d.profit > 0 ? 'ok' : 'mut' }, Math.round((d.profit / d.bn) * 100) + ' %'),
                el('td', { class: 'mut' }, d.left ? mins(d.left) : '?'),
                el(
                  'td',
                  {},
                  el('button', { class: 'pri', title: 'Ouvrir ce joueur dans le marché', on: { click: () => openInMarket(d) } }, '🔎'),
                ),
              ),
            ),
          );
        if (deals.length) {
          setStatus(deals.length + ' affaire(s) trouvée(s). Clique sur 🔎 pour ouvrir le joueur dans le marché, puis achète-le toi-même.');
          list.append(el('div', { style: 'margin-top:6px' }, el('b', {}, '✅ Affaires')), table(deals.slice(0, 20)));
        } else {
          setStatus("Pas d'affaire sous ta décote pour le moment. Voici les annonces les moins chères par rapport au plancher.");
        }
        if (near.length)
          list.append(
            el(
              'div',
              { style: 'margin-top:6px' },
              el(
                'b',
                {},
                (nearAll ? 'Toutes notes — ' : '') + 'Pas des affaires : annonces les plus proches du plancher (à perte, pour info)',
              ),
            ),
            table(near),
          );
        list.append(
          el(
            'div',
            { class: 'mut', style: 'margin-top:4px' },
            "Gain = plancher − 5 % de taxe − prix d'achat. Les annonces partent vite : clique sur 🔎 tout de suite.",
          ),
        );
      } catch (e) {
        console.error(e);
        setStatus('Erreur : ' + e.message);
      }
    }

    function onClubValue() {
      if (!state.club.length) return setStatus("Charge d'abord ton club (onglet DCE).");
      const { rows, total } = clubValue();
      const fmt = (n) => n.toLocaleString('fr-FR');
      clubBox.innerHTML = '';
      clubBox.append(
        el(
          'div',
          { style: 'margin-top:6px' },
          el('b', {}, 'Valeur de revente de ton club : ~' + fmt(total) + ' pièces'),
          state.prices ? '' : el('span', { class: 'mut' }, ' (prix estimés)'),
        ),
        el(
          'div',
          { class: 'mut' },
          rows.length + ' cartes échangeables (hors équipe active et favoris), au prix plancher de leur note − 5 %.',
        ),
        el(
          'table',
          {},
          el('tr', {}, el('th', {}, 'Joueur'), el('th', {}, 'Note'), el('th', {}, 'Valeur')),
          rows
            .slice(0, 20)
            .map((r) =>
              el('tr', {}, el('td', {}, itemName(r.it), r.special ? ' ✨' : ''), el('td', {}, r.it.rating), el('td', {}, fmt(r.value))),
            ),
        ),
        el(
          'div',
          { class: 'mut' },
          '✨ Les cartes spéciales valent souvent bien plus que le plancher de leur note : vérifie leur prix avant de vendre.',
        ),
      );
    }

    /* --- Filtres enregistrés --- */
    const FILTER_KEY = 'lsbc_trade_filters_v1';
    const loadFilters = () => {
      try {
        return JSON.parse(localStorage.getItem(FILTER_KEY) || '{}') || {};
      } catch (e) {
        return {};
      }
    };
    const filterSel = el('select', { style: 'width:auto;max-width:160px' });
    function refreshFilters() {
      const f = loadFilters();
      filterSel.innerHTML = '';
      filterSel.append(el('option', { value: '' }, '— filtres —'));
      Object.keys(f).forEach((n) => filterSel.append(el('option', { value: n }, n)));
    }
    refreshFilters();
    filterSel.addEventListener('change', () => {
      const f = loadFilters()[filterSel.value];
      if (!f) return;
      ratingSel.value = f.rating;
      budMin.value = f.min;
      budMax.value = f.max;
      margin.value = f.margin;
      setStatus('Filtre « ' + filterSel.value + ' » chargé.');
    });
    function saveFilter() {
      const name =
        (budMin.value || 0) +
        '-' +
        (budMax.value || 0) +
        ' · ' +
        (ratingSel.value === 'all' ? 'toutes' : 'note ' + ratingSel.value) +
        ' · ' +
        margin.value +
        '%';
      const f = loadFilters();
      f[name] = { rating: ratingSel.value, min: budMin.value, max: budMax.value, margin: margin.value };
      try {
        localStorage.setItem(FILTER_KEY, JSON.stringify(f));
      } catch (e) {
        /* ignore */
      }
      refreshFilters();
      filterSel.value = name;
      setStatus('Filtre enregistré : ' + name);
    }
    function deleteFilter() {
      const f = loadFilters();
      if (!filterSel.value || !f[filterSel.value]) return;
      delete f[filterSel.value];
      try {
        localStorage.setItem(FILTER_KEY, JSON.stringify(f));
      } catch (e) {
        /* ignore */
      }
      refreshFilters();
    }

    /* --- Compteur de recherches --- */
    const reqInfo = el('span', { class: 'mut' });
    const limitInput = el('input', { type: 'number', min: '30', max: '600', step: '10', value: String(reqLimit()), style: 'width:60px' });
    limitInput.addEventListener('change', () => {
      try {
        localStorage.setItem(REQ_LIMIT_KEY, String(Math.max(30, Number(limitInput.value) || 150)));
      } catch (e) {
        /* ignore */
      }
      refreshReq();
    });
    function refreshReq() {
      const n = reqLog().length;
      reqInfo.textContent = 'Recherches EA sur 1 h : ' + n + ' / ';
      reqInfo.className = n >= reqLimit() * 0.8 ? 'ko' : 'mut';
    }
    refreshReq();
    window.addEventListener('lsbc-requests', refreshReq);
    setInterval(refreshReq, 30000);

    /* --- Mode veille : une recherche toutes les 20-45 s, alerte quand une affaire apparaît --- */
    const paceSel = el(
      'select',
      { style: 'width:auto' },
      el('option', { value: 'prudent' }, 'Prudent (30-45 s)'),
      el('option', { value: 'normal' }, 'Normal (20-30 s)'),
    );
    const durInput = el('input', { type: 'number', min: '5', max: '120', step: '5', value: '30', style: 'width:55px' });
    const watchBox = el('div');
    const watchBtn = el('button', { class: 'pri' }, '👀 Démarrer la veille');
    const watch = { on: false, seen: new Set(), found: [], timer: null, until: 0, n: 0 };

    function beep() {
      try {
        const ctx = new (window.AudioContext || window.webkitAudioContext)();
        [0, 0.18].forEach((t) => {
          const o = ctx.createOscillator();
          const g = ctx.createGain();
          o.frequency.value = 880;
          g.gain.setValueAtTime(0.2, ctx.currentTime + t);
          g.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + t + 0.15);
          o.connect(g).connect(ctx.destination);
          o.start(ctx.currentTime + t);
          o.stop(ctx.currentTime + t + 0.16);
        });
      } catch (e) {
        /* pas de son */
      }
    }
    function notify(d) {
      try {
        if (window.Notification && Notification.permission === 'granted')
          new Notification('Affaire : ' + itemName(d.it) + ' (' + d.rating + ')', {
            body: 'Achat ' + d.bn.toLocaleString('fr-FR') + ' · gain ~+' + d.profit.toLocaleString('fr-FR'),
          });
      } catch (e) {
        /* ignore */
      }
    }
    function renderWatch() {
      watchBox.innerHTML = '';
      const left = Math.max(0, Math.round((watch.until - Date.now()) / 60000));
      watchBox.append(
        el(
          'div',
          { class: 'mut' },
          watch.on ? 'Veille active · ' + watch.n + ' recherche(s) · encore ~' + left + ' min' : 'Veille arrêtée.',
        ),
      );
      if (watch.found.length) watchBox.append(dealTable(watch.found.slice(0, 15)));
    }
    function stopWatch(msg) {
      watch.on = false;
      clearTimeout(watch.timer);
      watchBtn.textContent = '👀 Démarrer la veille';
      if (msg) setStatus(msg);
      renderWatch();
    }
    async function watchTick() {
      if (!watch.on) return;
      if (Date.now() > watch.until) return stopWatch('Veille terminée (durée atteinte).');
      const bmin = Number(budMin.value) || 0;
      const bmax = Number(budMax.value) || 0;
      const brackets = bmax ? BRACKETS.filter((b) => b < bmax).concat([roundPrice(bmax)]) : BRACKETS;
      const mb = brackets[watch.n % brackets.length];
      const ratings = ratingSel.value === 'all' ? null : Number(ratingSel.value);
      const m = Number(margin.value) || 0;
      try {
        const items = await marketSearch(mb);
        watch.n++;
        let fresh = 0;
        items.forEach((it) => {
          const bn = buyNow(it);
          const r = it.rating;
          if (!bn || r < MARKET_MIN || r > MARKET_MAX || (ratings && r !== ratings)) return;
          if (bn < bmin || (bmax && bn > bmax)) return;
          const profit = resale(r) - bn;
          let tid = '';
          try {
            tid = String((it.getAuctionData() || {}).tradeId || it.id);
          } catch (e) {
            tid = String(it.id);
          }
          if (profit <= 0 || bn > priceFor(r) * (1 - m / 100) || watch.seen.has(tid)) return;
          watch.seen.add(tid);
          const d = { it, rating: r, bn, profit, left: secondsLeft(it) };
          watch.found.unshift(d);
          fresh++;
          notify(d);
        });
        if (fresh) {
          beep();
          setStatus('🔔 ' + fresh + ' nouvelle(s) affaire(s) ! Clique sur 🔎 vite.');
        }
        renderWatch();
      } catch (e) {
        console.error(e);
        return stopWatch('Veille arrêtée : ' + e.message);
      }
      const [a, b] = paceSel.value === 'normal' ? [20000, 30000] : [30000, 45000];
      watch.timer = setTimeout(watchTick, jitter(a, b));
    }
    watchBtn.addEventListener('click', async () => {
      if (watch.on) return stopWatch('Veille arrêtée.');
      try {
        if (window.Notification && Notification.permission === 'default') Notification.requestPermission();
      } catch (e) {
        /* ignore */
      }
      if (!state.prices) {
        setStatus("Relève d'abord les prix (ou lance une recherche d'affaires) : la veille s'en sert comme référence.");
        return;
      }
      watch.on = true;
      watch.n = 0;
      watch.until = Date.now() + (Number(durInput.value) || 30) * 60000;
      watchBtn.textContent = '⏹ Arrêter la veille';
      setStatus('Veille démarrée. Garde cet onglet ouvert ; une alerte sonne à chaque affaire.');
      renderWatch();
      watchTick();
    });

    /* --- Remettre en vente les invendus (même action que le bouton de la Web App) --- */
    async function onRelist() {
      try {
        setStatus('Remise en vente des invendus…');
        const r = await obs(services.Item.relistExpiredAuctions());
        setStatus(
          r && r.success === false
            ? 'EA a refusé la remise en vente (code ' + ((r.error && r.error.code) || r.status) + ').'
            : '✅ Invendus remis en vente à leur dernier prix.',
        );
      } catch (e) {
        console.error(e);
        setStatus('Erreur : ' + e.message);
      }
    }

    // Tableau d'annonces réutilisable (veille)
    function dealTable(rows) {
      const fmt = (n) => n.toLocaleString('fr-FR');
      const mins = (s) => (s > 3600 ? Math.round(s / 3600) + ' h' : Math.max(1, Math.round(s / 60)) + ' min');
      return el(
        'table',
        {},
        el(
          'tr',
          {},
          el('th', {}, 'Joueur'),
          el('th', {}, 'Note'),
          el('th', {}, 'Achat'),
          el('th', {}, 'Gain'),
          el('th', {}, '%'),
          el('th', {}, 'Reste'),
          el('th', {}, ''),
        ),
        rows.map((d) =>
          el(
            'tr',
            {},
            el('td', {}, itemName(d.it)),
            el('td', {}, d.rating),
            el('td', {}, fmt(d.bn)),
            el('td', { class: 'ok' }, '+' + fmt(d.profit)),
            el('td', { class: 'ok' }, Math.round((d.profit / d.bn) * 100) + ' %'),
            el('td', { class: 'mut' }, d.left ? mins(d.left) : '?'),
            el(
              'td',
              {},
              el('button', { class: 'pri', title: 'Ouvrir ce joueur dans le marché', on: { click: () => openInMarket(d) } }, '🔎'),
            ),
          ),
        ),
      );
    }

    out.append(
      el(
        'div',
        {},
        el('button', { on: { click: onScanMarket } }, '💰 Relever les prix du marché'),
        priceInfo.cloneNode ? priceInfo2() : '',
      ),
      el('div', { style: 'margin-top:6px' }, el('b', {}, 'Cartes sous le prix plancher')),
      el(
        'div',
        {},
        filterSel,
        ' ',
        el('button', { on: { click: saveFilter } }, '💾 Enregistrer'),
        el('button', { on: { click: deleteFilter } }, '🗑'),
      ),
      ratingSel,
      el('div', {}, 'Budget : ', budMin, ' à ', budMax, ' crédits'),
      el(
        'div',
        {},
        'Décote minimale : ',
        margin,
        ' %  ',
        el('button', { class: 'pri', on: { click: onDeals } }, '🔎 Chercher des affaires'),
      ),
      list,
      el('div', { style: 'margin-top:10px' }, el('b', {}, '👀 Mode veille')),
      el('div', {}, paceSel, ' pendant ', durInput, ' min ', watchBtn),
      watchBox,
      el('div', { style: 'margin-top:6px' }, reqInfo, limitInput, el('span', { class: 'mut' }, ' max (pause auto au-delà)')),
      el(
        'div',
        { style: 'margin-top:10px' },
        el('b', {}, 'Mon club'),
        ' ',
        el('button', { on: { click: onClubValue } }, 'Ce que vaut mon club'),
        el('button', { on: { click: onRelist } }, '♻️ Remettre en vente les invendus'),
      ),
      clubBox,
      el(
        'div',
        { class: 'mut', style: 'margin-top:8px' },
        "Le script n'achète jamais à ta place. Il s'arrête tout seul en cas de captcha, de marché bloqué ou de limite de recherches atteinte.",
      ),
    );
    return out;
  }
  // Deuxième affichage des prix relevés (dans l'onglet Achat-revente)
  const priceInfoMirror = document.createElement('span');
  priceInfoMirror.className = 'mut';
  function priceInfo2() {
    return priceInfoMirror;
  }

  async function onLoadClub() {
    try {
      setStatus('Chargement du club…');
      const n = await loadClub(setStatus);
      setStatus(n + ' joueurs chargés (' + state.storageIds.size + ' en stockage DCE).');
    } catch (e) {
      console.error(e);
      setStatus('Erreur : ' + e.message);
    }
  }

  async function onLoadSets() {
    try {
      setStatus('Chargement des DCE…');
      const r = await obs(services.SBC.requestSets());
      const d = r.data || payload(r);
      state.sets = (d.sets || []).filter((s) => !call(s, 'hasExpired') && (!call(s, 'isComplete') || call(s, 'isRepeatable')));
      state.sets.sort((a, b) => String(a.name).localeCompare(String(b.name)));
      setSel.innerHTML = '';
      setSel.append(el('option', { value: '' }, '— choisis une DCE (' + state.sets.length + ') —'));
      state.sets.forEach((s) => setSel.append(el('option', { value: s.id }, s.name)));
      setStatus(state.sets.length + ' DCE disponibles.');
    } catch (e) {
      console.error(e);
      setStatus('Erreur : ' + e.message);
    }
  }

  async function onSetChange() {
    chSel.innerHTML = '';
    const set = state.sets.find((s) => String(s.id) === setSel.value);
    if (!set) return;
    try {
      setStatus('Chargement des défis…');
      const r = await obs(services.SBC.requestChallengesForSet(set));
      const chs = ((r.data && r.data.challenges) || []).filter((c) => !call(c, 'isCompleted') || call(set, 'isRepeatable'));
      chs.forEach((c) => chSel.append(el('option', { value: c.id }, c.name)));
      set.__chs = chs;
      setStatus(chs.length + ' défi(s).');
    } catch (e) {
      console.error(e);
      setStatus('Erreur : ' + e.message);
    }
  }

  // Retrouve la formation d'un défi à partir de son nom (ex. « f41212 »).
  function findFormation(name) {
    try {
      const f = repositories.Squad.getFormation(name);
      if (f && f.getPosition) return f;
    } catch (e) {
      /* ignore */
    }
    try {
      let all = repositories.Squad.getFormations();
      all = all && all.values ? all.values() : all || [];
      return all.find((f) => f && (f.name === name || f.id === name)) || null;
    } catch (e) {
      return null;
    }
  }

  // Ouvre le défi via la Web App ; si EA refuse, reconstruit l'équipe localement à partir de la formation.
  async function openChallenge(ch) {
    if (ch.squad) return ch.squad;
    let why = '';
    try {
      const r = await obs(services.SBC.loadChallenge(ch));
      const sq = (r && r.data && r.data.squad) || ch.squad;
      if (sq) return sq;
      why = 'statut ' + (r && r.status) + (r && r.error && r.error.code ? ', code ' + r.error.code : '');
    } catch (e) {
      why = e.message;
    }
    console.warn('[SBC Solver] loadChallenge a échoué :', why);
    const formation = findFormation(ch.formation);
    if (!formation) throw new Error("EA refuse d'ouvrir ce défi (" + why + ') et sa formation « ' + ch.formation + ' » est introuvable.');
    return {
      __local: true,
      __why: why,
      _formation: formation,
      _players: [],
      simpleBrickIndices: [],
      customBrickIndices: [],
      getAllBrickIndices: () => [],
      getManager: () => ({ item: null }),
      chemCalculator: new UTSquadChemCalculatorUtils(services.Chemistry, repositories.TeamConfig),
    };
  }

  /* ------------------------------------------------------------------ */
  /*  Renforts (DCE « simplifiées » / one-click) : des cartes à points     */
  /* ------------------------------------------------------------------ */
  // EA calcule lui-même les points (sbsScore) de chaque carte éligible quand on cherche
  // dans le club avec l'identifiant du défi : on récupère cette liste, puis on choisit
  // la combinaison la moins coûteuse qui atteint le total demandé (sac à dos exact).
  async function fetchEligible(ch, onProgress) {
    const tabs = [OneClickSBCWorkAreaTab.CLUB, OneClickSBCWorkAreaTab.STORAGE];
    const all = new Map();
    for (const tab of tabs) {
      let pst;
      try {
        pst = UTOneClickSBCWorkAreaViewModel.prototype._tabPileSearchType.call({ _activeTab: tab });
      } catch (e) {
        continue;
      }
      let offset = 0;
      for (let page = 0; page < 30; page++) {
        const c = new UTSearchCriteriaDTO();
        c.sbcChallengeId = ch.id;
        c.pileSearchType = pst;
        c.count = 61;
        c.offset = offset;
        const r = await obs(services.Club.search(c));
        if (!r || r.success === false) break;
        const d = payload(r);
        const items = d.items || [];
        let fresh = 0;
        items.forEach((it) => {
          if (!all.has(it.id)) {
            fresh++;
            all.set(it.id, { it, tab });
          }
        });
        onProgress && onProgress('Cartes éligibles : ' + all.size + '…');
        if (!items.length || !fresh || d.retrievedAll === true) break;
        offset += items.length;
        await sleep(jitter(900, 1500));
      }
      await sleep(jitter(700, 1200));
    }
    return [...all.values()];
  }

  function oneClickLimit() {
    try {
      return services.Configuration.getFeatureSetting(UTServerSettingsRepository.KEY.ONE_CLICK_SBC_SUBMIT_LIMIT) || 30;
    } catch (e) {
      return 30;
    }
  }

  // Sac à dos 0/1 : coût minimal pour atteindre au moins `need` points, au plus `limit` cartes.
  function knapsack(cands, need, limit) {
    const n = cands.length;
    const W = need;
    const dp = new Float64Array(W + 1).fill(Infinity);
    const cnt = new Uint16Array(W + 1);
    dp[0] = 0;
    // prev[i*(W+1)+t] = état d'où vient t quand la carte i l'a amélioré (-1 sinon)
    const prev = new Int32Array(n * (W + 1)).fill(-1);
    for (let i = 0; i < n; i++) {
      const w = Math.max(1, Math.round(cands[i].score));
      const c = cands[i].cost;
      const base = i * (W + 1);
      for (let s = W; s >= 0; s--) {
        if (dp[s] === Infinity || cnt[s] + 1 > limit) continue;
        const t = Math.min(W, s + w);
        if (t === s) continue;
        const nc = dp[s] + c;
        if (nc < dp[t] - 1e-9) {
          dp[t] = nc;
          cnt[t] = cnt[s] + 1;
          prev[base + t] = s;
        }
      }
    }
    if (dp[W] === Infinity) return null;
    // La dernière carte qui a amélioré un état est celle à retenir ; on redescend les cartes.
    const chosen = [];
    let s = W;
    for (let i = n - 1; i >= 0 && s > 0; i--) {
      const p = prev[i * (W + 1) + s];
      if (p >= 0) {
        chosen.push(cands[i]);
        s = p;
      }
    }
    return s === 0 ? chosen : null;
  }

  // Sans limite de cartes d'abord ; si la limite est dépassée, on ajoute une pénalité par carte
  // (ajustée par dichotomie) pour favoriser les cartes à beaucoup de points.
  function pickForScore(cands, need, limit) {
    const realCost = (sel) => sel.reduce((a, c) => a + c.cost, 0);
    const ok = (sel) =>
      sel && sel.length <= limit && sel.reduce((a, c) => a + c.score, 0) >= need && new Set(sel.map((c) => c.it.id)).size === sel.length;
    let best = null;
    const consider = (sel) => {
      if (ok(sel) && (!best || realCost(sel) < realCost(best))) best = sel;
    };
    const free = knapsack(cands, need, 65535);
    if (ok(free)) return free;
    consider(knapsack(cands, need, limit));
    let lo = 0,
      hi = Math.max(...cands.map((c) => c.cost)) * 4 + 1;
    for (let it = 0; it < 22; it++) {
      const lam = (lo + hi) / 2;
      const sel = knapsack(
        cands.map((c) => ({ ...c, cost: c.cost + lam, orig: c })),
        need,
        65535,
      );
      const real = sel && sel.map((c) => c.orig);
      if (real && real.length <= limit) {
        consider(real);
        hi = lam;
      } else lo = lam;
    }
    if (best) return best;
    const sorted = cands.slice().sort((a, b) => b.score - a.score);
    const out = sorted.slice(0, limit);
    return ok(out) ? out : null;
  }

  async function solveOneClickUI(ch) {
    try {
      const need = Math.max(0, (ch.scoreRequirement || 0) - (ch.submittedScore || 0));
      if (!need) return setStatus('Ce renfort est déjà complété.');
      setStatus('Recherche des cartes éligibles…');
      const active = activeSquadIds();
      const elig = await fetchEligible(ch, setStatus);
      const cands = elig
        .filter(({ it }) => it.sbsScore > 0 && !state.excluded.has(it.id) && !active.has(it.id))
        .filter(({ it }) => state.opts.useFavorites || !it.isFavorite)
        .filter(({ it }) => state.opts.useTradables || !it.tradable)
        .map(({ it, tab }) => {
          let special = call(it, 'isSpecial');
          if (special === undefined) special = it.rareflag > 1;
          const locked = !state.opts.useSpecials && special && tab !== OneClickSBCWorkAreaTab.STORAGE;
          return { it, tab, score: it.sbsScore, cost: itemCost(it) * (locked ? 25 : 1) };
        });
      const limit = oneClickLimit();
      const total = cands.reduce((a, c) => a + c.score, 0);
      if (total < need)
        return setStatus(
          'Pas assez de points : ' + Math.round(total) + ' disponibles pour ' + need + ' demandés (cartes spéciales/favoris exclus ?).',
        );
      const sel = pickForScore(cands, need, limit);
      if (!sel) return setStatus("Impossible d'atteindre " + need + ' points avec ' + limit + ' cartes maximum.');
      current = { ch, squad: null, oneClick: sel };
      renderOneClick(ch, sel, need, limit, cands.length);
    } catch (e) {
      console.error(e);
      setStatus('Erreur : ' + e.message);
    }
  }

  function renderOneClick(ch, sel, need, limit, poolSize) {
    const pts = sel.reduce((a, c) => a + c.score, 0);
    setStatus('✅ ' + sel.length + ' cartes, ' + Math.round(pts) + ' / ' + need + ' points (parmi ' + poolSize + ' cartes éligibles).');
    const rows = sel
      .slice()
      .sort((a, b) => b.score - a.score)
      .map((c) => {
        const tags = [];
        if (c.tab === OneClickSBCWorkAreaTab.STORAGE) tags.push('📦');
        if (c.it.tradable) tags.push('💰');
        if (call(c.it, 'isSpecial')) tags.push('✨');
        return el(
          'tr',
          {},
          el('td', {}, itemName(c.it), ' ', el('span', { class: 'mut' }, tags.join(''))),
          el('td', {}, c.it.rating),
          el('td', {}, Math.round(c.score) + ' pts'),
          el(
            'td',
            {},
            el(
              'button',
              {
                title: 'Ne plus utiliser cette carte',
                on: {
                  click: () => {
                    state.excluded.add(c.it.id);
                    onSolve();
                  },
                },
              },
              '✕',
            ),
          ),
        );
      });
    resultEl.innerHTML = '';
    resultEl.append(
      el(
        'div',
        { style: 'margin-top:8px' },
        el('b', {}, 'Renfort : ' + Math.round(pts) + ' / ' + need + ' points · ' + sel.length + ' / ' + limit + ' cartes'),
      ),
      el('table', {}, el('tr', {}, el('th', {}, 'Carte'), el('th', {}, 'Note'), el('th', {}, 'Points'), el('th', {}, '')), rows),
      el(
        'div',
        { style: 'margin-top:6px' },
        el('button', { class: 'pri', on: { click: () => selectInWorkArea(ch, sel) } }, '📥 Cocher dans le renfort'),
        el('button', { on: { click: onSolve } }, 'Recalculer'),
      ),
      el(
        'div',
        { class: 'mut', style: 'margin-top:6px' },
        "Ouvre d'abord ce renfort dans la Web App (écran de sélection des cartes), puis clique sur « Cocher ». Tu valides toi-même.",
      ),
    );
  }

  // On garde une référence vers l'écran de sélection ouvert par la Web App.
  try {
    const W = UTOneClickSBCWorkAreaViewModel.prototype;
    if (!W.__lsbcPatched) {
      const orig = W.loadInitialPage;
      W.loadInitialPage = function () {
        window.__lsbcVM = this;
        return orig.apply(this, arguments);
      };
      W.__lsbcPatched = true;
    }
  } catch (e) {
    /* pas de renforts dans cette version */
  }

  function selectInWorkArea(ch, sel) {
    const vm = window.__lsbcVM;
    if (!vm || !vm._challenge || vm._challenge.id !== ch.id)
      return setStatus(
        "Ouvre ce renfort dans la Web App (écran de sélection), puis reclique. S'il était déjà ouvert, ferme-le et rouvre-le.",
      );
    try {
      if (vm.clearSelection) vm.clearSelection();
      let n = 0;
      sel.forEach((c) => {
        vm._itemScoreMap.set(c.it.id, c.score);
        vm._itemEntityMap.set(c.it.id, c.it);
        vm._itemTabMap.set(c.it.id, c.tab);
        if (vm.selectItem(c.it)) n++;
      });
      try {
        vm._emitCurrentPage();
      } catch (e) {
        /* l'affichage se mettra à jour au prochain changement de page */
      }
      setCollapsed(true);
      setStatus(
        '✅ ' +
          n +
          ' cartes cochées (' +
          Math.round(vm.getSelectedScore ? vm.getSelectedScore() : 0) +
          ' pts). Vérifie puis valide toi-même.',
      );
    } catch (e) {
      console.error(e);
      setStatus('Erreur : ' + e.message);
    }
  }

  async function onSolve() {
    if (!state.club.length) return setStatus("Charge d'abord ton club.");
    const set = state.sets.find((s) => String(s.id) === setSel.value);
    const ch = set && (set.__chs || []).find((c) => String(c.id) === chSel.value);
    if (!ch) return setStatus('Choisis une DCE et un défi.');
    if (call(ch, 'isOneClickChallenge')) return solveOneClickUI(ch);
    try {
      setStatus('Ouverture du défi…');
      const squad = await openChallenge(ch);
      current = { ch, squad };
      const res = await solve(ch, squad, setStatus);
      render(res);
    } catch (e) {
      console.error(e);
      setStatus('Erreur : ' + e.message);
    }
  }

  function buySummary(best) {
    const buys = best.filter((c) => c.it.__market).map((c) => c.it.rating);
    if (!buys.length) return el('div', { class: 'mut' }, 'Aucun achat nécessaire.');
    const total = buys.reduce((sum, r) => sum + roundPrice(priceFor(r)), 0);
    const byR = {};
    buys.forEach((r) => (byR[r] = (byR[r] || 0) + 1));
    const list = Object.keys(byR)
      .sort()
      .map((r) => byR[r] + '× ' + r)
      .join(', ');
    return el(
      'div',
      {},
      '🛒 À acheter : ' +
        list +
        ' — environ ' +
        total.toLocaleString('fr-FR') +
        ' pièces' +
        (state.prices ? '' : ' (prix estimés, relève les prix pour être précis)'),
    );
  }

  function render({ ev, best, bestE, ms, poolSize }) {
    const ok = bestE.penalty === 0;
    setStatus(
      (ok ? '✅ Solution trouvée' : '⚠️ Meilleure tentative (exigences non remplies)') +
        ' en ' +
        ms +
        ' ms, parmi ' +
        poolSize +
        ' joueurs.' +
        (current.squad && current.squad.__local ? ' (Défi reconstruit localement : vérifie le nombre de joueurs demandés.)' : ''),
    );
    const rows = ev.fill.map((slot, j) => {
      const it = best[j].it;
      const tags = [];
      if (it.__market) tags.push('🛒 ~' + roundPrice(priceFor(it.rating)).toLocaleString('fr-FR'));
      if (state.storageIds.has(it.id)) tags.push('📦');
      if (it.tradable && !it.__market) tags.push('💰');
      if (call(it, 'isSpecial')) tags.push('✨');
      const chem = bestE.slotChem(slot);
      return el(
        'tr',
        {},
        el('td', {}, posName(ev.posType(slot))),
        el('td', {}, itemName(it), ' ', el('span', { class: 'mut' }, tags.join(''))),
        el('td', {}, it.rating),
        el('td', {}, chem + '/3'),
        el(
          'td',
          {},
          el(
            'button',
            {
              title: 'Ne plus utiliser ce joueur',
              on: {
                click: () => {
                  state.excluded.add(it.id);
                  onSolve();
                },
              },
            },
            '✕',
          ),
        ),
      );
    });
    const reqLines = bestE.details.map((d) => {
      let txt = '';
      try {
        txt = d.req.buildString ? d.req.buildString() : '';
      } catch (e) {
        /* ignore */
      }
      if (!txt) txt = 'Exigence ' + (d.req.keys ? d.req.keys().join(',') : '');
      const cls = d.unsupported ? 'mut' : d.short === 0 ? 'ok' : 'ko';
      const mark = d.unsupported ? '? ' : d.short === 0 ? '✓ ' : '✗ ';
      return el('div', { class: cls }, mark + txt);
    });
    resultEl.innerHTML = '';
    resultEl.append(
      el('div', { style: 'margin-top:8px' }, el('b', {}, 'Note : ' + bestE.ctx.rating + '   Collectif : ' + bestE.ctx.chem)),
      buySummary(best),
      el('div', {}, reqLines),
      el(
        'table',
        {},
        el('tr', {}, el('th', {}, 'Poste'), el('th', {}, 'Joueur'), el('th', {}, 'Note'), el('th', {}, 'Coll.'), el('th', {}, '')),
        rows,
      ),
      el(
        'div',
        { class: 'mut', style: 'margin-top:6px' },
        '📦 stockage DCE · 💰 échangeable · ✨ carte spéciale · ✕ exclure et recalculer',
      ),
      el(
        'div',
        { style: 'margin-top:6px' },
        el(
          'button',
          {
            class: 'pri',
            on: { click: () => placeInSquad(ev, best) },
          },
          '📥 Placer dans la DCE',
        ),
        el('button', { on: { click: onSolve } }, 'Autre solution'),
      ),
    );
  }

  // Place les joueurs dans l'équipe du défi et l'enregistre. Ne valide JAMAIS : c'est toi qui cliques sur « Valider ».
  async function placeInSquad(ev, best) {
    const { ch, squad } = current;
    if (!ch || !squad) return setStatus("Résous d'abord un défi.");
    if (squad.__local)
      return setStatus(
        "Placement impossible : EA a refusé d'ouvrir ce défi (" +
          (squad.__why || 'raison inconnue') +
          '). Ouvre-le une fois dans la Web App (menu SBC), puis relance « Résoudre ».',
      );
    try {
      setStatus("Placement dans l'équipe…");
      const items = new Array(23).fill(null);
      let toBuy = 0;
      ev.fill.forEach((slot, j) => {
        const it = best[j].it;
        if (it.__market) toBuy++;
        else items[slot] = it;
      });
      ev.fill.forEach((slot) => {
        try {
          squad.removeItemFromSlot(slot);
        } catch (e) {
          /* emplacement déjà vide */
        }
      });
      squad.setPlayers(items, true);
      const r = await obs(services.SBC.saveChallenge(ch));
      if (r && r.success === false) {
        const code = (r.error && r.error.code) || r.status;
        throw new Error("EA a refusé l'enregistrement de l'équipe (code " + code + ').');
      }
      setCollapsed(true);
      setStatus(
        '✅ Équipe placée et enregistrée. Ouvre la DCE dans la Web App, vérifie, puis clique toi-même sur Valider.' +
          (toBuy ? ' Il reste ' + toBuy + ' place(s) vide(s) pour tes achats 🛒.' : ''),
      );
    } catch (e) {
      console.error(e);
      setStatus('Erreur : ' + e.message);
    }
  }

  /* ------------------------------------------------------------------ */
  /*  Démarrage : on attend que la Web App soit prête et connectée       */
  /* ------------------------------------------------------------------ */
  const boot = setInterval(() => {
    try {
      if (window.services && services.SBC && services.Club && window.UTSquadChemCalculatorUtils && document.body) {
        buildUI();
        clearInterval(boot);
      }
    } catch (e) {
      /* on réessaie */
    }
  }, 1500);

  // Exposé pour le débogage dans la console
  window.__lsbc = {
    version: '1.0.0',
    state,
    knapsack,
    pickForScore,
    placeInSquad,
    setCurrent: (c) => (current = c),
    loadClub,
    solve,
    makeEvaluator,
    teamRating,
  };
})();
