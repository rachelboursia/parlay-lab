if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("./sw.js").catch(() => {});
}

// ==========================================
// 1. API KEYS & CACHE SETTINGS
// ==========================================
const ODDS_API_KEY = "980e773318c8335f02f3c8cb25541c1b";
const API_SPORTS_KEY = "a3ffec7259fe36e61f732e2402bd2828"; // Upgraded API-Football Pro (Football + MMA)

const ODDS_CACHE_TTL_MS = 15 * 60 * 1000;   // 15 minutes
const SCORES_CACHE_TTL_MS = 60 * 1000;      // 60 seconds (live in-play scores)
const FORM_CACHE_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours
const MMA_CACHE_TTL_MS = 60 * 60 * 1000;    // 1 hour

const SPORT_KEYS = {
  EPL: "soccer_epl",
  "La Liga": "soccer_spain_la_liga",
  "Serie A": "soccer_italy_serie_a",
  "League 1": "soccer_france_ligue_one",
  "League 2": "soccer_efl_league2",
  UFC: "mma_mixed_martial_arts",
  Boxing: "boxing_boxing"
};

const FOOTBALL_LEAGUE_IDS = {
  EPL: 39,
  "La Liga": 140,
  "Serie A": 135,
  "League 1": 61,
  "League 2": 42
};

function normalizeTeamName(name = "") {
  return name
    .toLowerCase()
    .replace(/fc|afc|&/g, "")
    .replace(/\band\b/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function formatOdds(num) {
  if (num === undefined || num === null || Number.isNaN(num)) return "Pending";
  return num > 0 ? `+${num}` : `${num}`;
}

function impliedProbFromAmerican(odds) {
  const n = parseInt(odds, 10);
  if (!n || Number.isNaN(n)) return null;
  return n > 0 ? 100 / (n + 100) : Math.abs(n) / (Math.abs(n) + 100);
}

function calcWinProbParts(homeOdds, awayOdds, drawOdds = null) {
  const pH = impliedProbFromAmerican(homeOdds);
  const pA = impliedProbFromAmerican(awayOdds);
  const pD = drawOdds ? impliedProbFromAmerican(drawOdds) : 0;
  if (!pH || !pA) return null;

  const total = pH + pA + (pD || 0);
  return {
    home: Math.round((pH / total) * 100),
    draw: drawOdds && pD ? Math.round((pD / total) * 100) : 0,
    away: Math.round((pA / total) * 100)
  };
}

function calcWinProbString(homeOdds, awayOdds, drawOdds = null) {
  const p = calcWinProbParts(homeOdds, awayOdds, drawOdds);
  if (!p) return "Pending";
  return drawOdds && p.draw ? `${p.home}% / ${p.draw}% / ${p.away}%` : `${p.home}% vs ${p.away}%`;
}

function formPoints(formArr = []) {
  return formArr.reduce((sum, r) => sum + (r === "W" ? 3 : r === "D" ? 1 : 0), 0);
}

// ==========================================
// 1B. DATA-DRIVEN SUGGESTION ENGINE
// ==========================================
function buildSoccerSuggestion(match) {
  const o = match.odds[activeBook];
  const probs = calcWinProbParts(o.homeML, o.awayML, o.draw);
  if (!probs) return null;

  const hPts = formPoints(match.homeForm);
  const aPts = formPoints(match.awayForm);
  const formDiff = hPts - aPts;
  const goalsPerGame = parseFloat(match.avgGoals);

  if (probs.home >= 55 || (probs.home >= 45 && formDiff >= 4)) {
    return {
      label: `${match.home} ML`,
      market: "Moneyline",
      odds: o.homeML,
      badge: probs.home >= 65 ? "Strong Lean" : "Suggested Lean",
      reason: `${probs.home}% win prob • L5 form ${hPts}-${aPts} pts`
    };
  }

  if (probs.away >= 55 || (probs.away >= 45 && formDiff <= -4)) {
    return {
      label: `${match.away} ML`,
      market: "Moneyline",
      odds: o.awayML,
      badge: probs.away >= 65 ? "Strong Lean" : "Suggested Lean",
      reason: `${probs.away}% win prob • L5 form ${aPts}-${hPts} pts`
    };
  }

  if (!Number.isNaN(goalsPerGame) && goalsPerGame >= 2.75 && o.o25 !== "Pending") {
    return {
      label: "Over 2.5 Goals",
      market: "Total",
      odds: o.o25,
      badge: "Totals Lean",
      reason: `High-scoring clubs (~${goalsPerGame.toFixed(2)} goals/g)`
    };
  }

  return {
    label: probs.home >= probs.away ? `${match.home} ML` : `${match.away} ML`,
    market: "Moneyline",
    odds: probs.home >= probs.away ? o.homeML : o.awayML,
    badge: "Close Matchup",
    reason: `Tight edge (${probs.home}% / ${probs.draw}% / ${probs.away}%) • L5 ${hPts}-${aPts} pts`
  };
}

function buildFightSuggestion(fight) {
  const o = fight.odds[activeBook];
  const probs = calcWinProbParts(o.aML, o.bML);
  if (!probs) return null;

  const isA = probs.home >= probs.away;
  const pickName = isA ? fight.fighterA : fight.fighterB;
  const pickProb = isA ? probs.home : probs.away;
  const pickOdds = isA ? o.aML : o.bML;

  return {
    label: `${pickName} ML`,
    market: "Moneyline",
    odds: pickOdds,
    badge: pickProb >= 70 ? "Heavy Favorite" : pickProb >= 58 ? "Suggested Lean" : "Toss-Up",
    reason: `${pickProb}% implied Vegas win probability`
  };
}

// ==========================================
// 2. API FETCHERS
// ==========================================
async function fetchLiveOdds(sportKey) {
  const cacheKey = `odds_v4_cache_${sportKey}`;
  const cached = localStorage.getItem(cacheKey);
  if (cached) {
    try {
      const parsed = JSON.parse(cached);
      if (Date.now() - parsed.timestamp < ODDS_CACHE_TTL_MS) return parsed.data;
    } catch (_) {}
  }

  const url =
    `https://api.the-odds-api.com/v4/sports/${sportKey}/odds/` +
    `?apiKey=${ODDS_API_KEY}` +
    `&markets=h2h,totals` +
    `&oddsFormat=american` +
    `&dateFormat=iso` +
    `&bookmakers=caesars,draftkings` +
    `&includeLinks=true`;

  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Odds API error: ${res.status}`);
    const data = await res.json();
    localStorage.setItem(cacheKey, JSON.stringify({ timestamp: Date.now(), data }));
    return data;
  } catch (err) {
    console.error("Live odds error:", err);
    return null;
  }
}

async function fetchLiveScoresMap(sportKey) {
  const cacheKey = `scores_v4_cache_${sportKey}`;
  const cached = localStorage.getItem(cacheKey);
  if (cached) {
    try {
      const parsed = JSON.parse(cached);
      if (Date.now() - parsed.timestamp < SCORES_CACHE_TTL_MS) return parsed.map;
    } catch (_) {}
  }

  const url = `https://api.the-odds-api.com/v4/sports/${sportKey}/scores/?apiKey=${ODDS_API_KEY}&daysFrom=1`;

  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`Scores API error: ${res.status}`);
    const data = await res.json();

    const map = {};
    (data || []).forEach((ev) => {
      if (!ev.scores || ev.scores.length < 2) return;
      const homeScoreObj = ev.scores.find((s) => s.name === ev.home_team);
      const awayScoreObj = ev.scores.find((s) => s.name === ev.away_team);
      if (!homeScoreObj || !awayScoreObj) return;

      const scoreText = `${homeScoreObj.score} - ${awayScoreObj.score}`;
      map[ev.id] = {
        isLive: !ev.completed,
        isCompleted: Boolean(ev.completed),
        badge: ev.completed ? `FINAL • ${scoreText}` : `LIVE • ${scoreText}`
      };
    });

    localStorage.setItem(cacheKey, JSON.stringify({ timestamp: Date.now(), map }));
    return map;
  } catch (err) {
    console.warn("Live scores fetch failed:", err);
    return {};
  }
}

// Fetches Last 5 finished matches across ALL competitions + dates + Avg Corners/G (oldest -> newest)
async function fetchApiFootballStandings(league) {
  const leagueId = FOOTBALL_LEAGUE_IDS[league];
  if (!leagueId || !API_SPORTS_KEY) return {};

  const cacheKey = `af_google_form_corners_v6_${leagueId}`;
  const cached = localStorage.getItem(cacheKey);
  if (cached) {
    try {
      const parsed = JSON.parse(cached);
      if (Date.now() - parsed.timestamp < FORM_CACHE_TTL_MS && Object.keys(parsed.map).length > 0) {
        return parsed.map;
      }
    } catch (_) {}
  }

  const standingsUrl = `https://v3.football.api-sports.io/standings?league=${leagueId}&season=2026`;

  try {
    const res = await fetch(standingsUrl, {
      headers: { "x-apisports-key": API_SPORTS_KEY }
    });
    const json = await res.json();
    if (json.errors && Object.keys(json.errors).length > 0) {
      console.error(`API-Football error (${league}):`, JSON.stringify(json.errors));
      return {};
    }

    const standings = json.response?.[0]?.league?.standings?.[0] || [];
    const entries = await Promise.all(
      standings.map(async (row) => {
        const teamId = row.team?.id;
        const rawName = row.team?.name || "";
        let form = String(row.form || "")
          .toUpperCase()
          .replace(/[^WDL]/g, "")
          .split("")
          .slice(-5);
        let formDetails = [];
        let avgCorners = null;

        if (teamId) {
          try {
            const fixRes = await fetch(
              `https://v3.football.api-sports.io/fixtures?team=${teamId}&last=5&status=FT`,
              { headers: { "x-apisports-key": API_SPORTS_KEY } }
            );
            const fixJson = await fixRes.json();
            const games = fixJson.response || [];
            if (games.length > 0) {
              games.sort((a, b) => a.fixture.timestamp - b.fixture.timestamp);
              const last5 = games.slice(-5);
              form = last5.map((g) => {
                const isHome = g.teams.home.id === teamId;
                const gf = isHome ? g.goals.home : g.goals.away;
                const ga = isHome ? g.goals.away : g.goals.home;
                if (gf > ga) return "W";
                if (gf < ga) return "L";
                return "D";
              });
              formDetails = last5.map((g) => {
                const isHome = g.teams.home.id === teamId;
                const gf = isHome ? g.goals.home : g.goals.away;
                const ga = isHome ? g.goals.away : g.goals.home;
                const resChar = gf > ga ? "W" : gf < ga ? "L" : "D";
                const opp = isHome ? g.teams.away.name : g.teams.home.name;
                const shortDate = new Date(g.fixture.timestamp * 1000).toLocaleDateString("en-US", {
                  month: "short",
                  day: "numeric"
                });
                return {
                  res: resChar,
                  date: shortDate,
                  opp,
                  score: `${gf}-${ga}`,
                  title: `${shortDate}: ${resChar} ${gf}-${ga} vs ${opp}`
                };
              });

              // Fetch Corner Kicks for each of the last 5 matches and average them
              const cornerCounts = await Promise.all(
                last5.map(async (g) => {
                  try {
                    const sRes = await fetch(
                      `https://v3.football.api-sports.io/fixtures/statistics?fixture=${g.fixture.id}&team=${teamId}&type=Corner%20Kicks`,
                      { headers: { "x-apisports-key": API_SPORTS_KEY } }
                    );
                    const sJson = await sRes.json();
                    const stat = sJson.response?.[0]?.statistics?.[0]?.value;
                    return typeof stat === "number" ? stat : parseFloat(stat) || null;
                  } catch (_) {
                    return null;
                  }
                })
              );
              const validCorners = cornerCounts.filter((c) => c !== null);
              if (validCorners.length > 0) {
                avgCorners = validCorners.reduce((a, b) => a + b, 0) / validCorners.length;
              }
            }
          } catch (_) {}
        }

        return [
          normalizeTeamName(rawName),
          {
            form,
            formDetails,
            avgCorners,
            rank: row.rank ?? "N/A",
            points: row.points ?? 0,
            played: row.all?.played ?? 0,
            goalsFor: row.all?.goals?.for ?? 0,
            goalsAgainst: row.all?.goals?.against ?? 0
          }
        ];
      })
    );

    const map = Object.fromEntries(entries.filter(([k]) => Boolean(k)));
    if (Object.keys(map).length > 0) {
      localStorage.setItem(cacheKey, JSON.stringify({ timestamp: Date.now(), map }));
    }
    return map;
  } catch (err) {
    console.error("API-Football fetch error:", err);
    return {};
  }
}

async function fetchApiMmaFightsMap() {
  if (!API_SPORTS_KEY) return {};

  const cacheKey = "af_mma_fights_2026";
  const cached = localStorage.getItem(cacheKey);
  if (cached) {
    try {
      const parsed = JSON.parse(cached);
      if (Date.now() - parsed.timestamp < MMA_CACHE_TTL_MS) return parsed.map;
    } catch (_) {}
  }

  const today = new Date().toISOString().split("T")[0];
  const url = `https://v1.mma.api-sports.io/fights?date=${today}`;

  try {
    const res = await fetch(url, {
      headers: { "x-apisports-key": API_SPORTS_KEY }
    });
    if (!res.ok) throw new Error(`API-MMA HTTP ${res.status}`);
    const json = await res.json();
    if (json.errors && Object.keys(json.errors).length > 0) return {};
    const fights = json.response || [];

    const map = {};
    fights.forEach((f) => {
      const f1 = f.fighters?.first?.name || "";
      const f2 = f.fighters?.second?.name || "";
      if (!f1 || !f2) return;
      const key = `${normalizeTeamName(f1)}__${normalizeTeamName(f2)}`;
      map[key] = {
        status: f.status?.short || "NS",
        statusLong: f.status?.long || "Scheduled",
        category: f.category || "MMA"
      };
    });

    localStorage.setItem(cacheKey, JSON.stringify({ timestamp: Date.now(), map }));
    return map;
  } catch (err) {
    console.warn("API-MMA fetch failed:", err);
    return {};
  }
}

function lookupTeamInfo(standingsMap, teamName) {
  const key = normalizeTeamName(teamName);
  if (standingsMap[key]) return standingsMap[key];
  const foundKey = Object.keys(standingsMap).find((k) => k.includes(key) || key.includes(k));
  return foundKey ? standingsMap[foundKey] : null;
}

function mapOdds(apiEvent, bookKey, isSoccer = true) {
  const book = apiEvent.bookmakers?.find((b) => b.key === bookKey);
  if (!book) {
    return isSoccer
      ? { homeML: "Pending", draw: "Pending", awayML: "Pending", o25: "Pending", link: null }
      : { aML: "Pending", bML: "Pending", link: null };
  }

  const h2h = book.markets?.find((m) => m.key === "h2h")?.outcomes || [];
  const totals = book.markets?.find((m) => m.key === "totals")?.outcomes || [];
  const homeOut = h2h.find((o) => o.name === apiEvent.home_team);
  const awayOut = h2h.find((o) => o.name === apiEvent.away_team);
  const drawOut = h2h.find((o) => o.name === "Draw");
  const overOut = totals.find((o) => o.name === "Over");

  if (isSoccer) {
    return {
      homeML: formatOdds(homeOut?.price),
      draw: formatOdds(drawOut?.price),
      awayML: formatOdds(awayOut?.price),
      o25: formatOdds(overOut?.price),
      link: book.link || null
    };
  }

  return {
    aML: formatOdds(homeOut?.price),
    bML: formatOdds(awayOut?.price),
    link: book.link || null
  };
}

// ==========================================
// 3. NAVIGATION
// ==========================================
const navBtns = document.querySelectorAll(".nav-btn");
const panels = document.querySelectorAll(".tab-panel");

function openTab(targetId) {
  navBtns.forEach((b) => b.classList.toggle("active", b.dataset.target === targetId));
  panels.forEach((p) => p.classList.toggle("active", p.id === targetId));
}

navBtns.forEach((btn) => {
  btn.addEventListener("click", () => {
    openTab(btn.dataset.target);
    if (btn.dataset.target === "tab-fights") loadLiveFights(currentFightSport);
  });
});
document.getElementById("slip-badge").addEventListener("click", () => openTab("tab-parlay"));

// ==========================================
// 4. LEAGUE HEADERS & STATE
// ==========================================
const leagueStats = {
  EPL: { title: "English Premier League (EPL)", note: "England • Live API-Football v3 standings/form + corners + Caesars & DraftKings odds", avgGoals: "2.95", avgCorners: "10.6", homeWin: "46%" },
  "La Liga": { title: "La Liga", note: "Spain • Live API-Football v3 standings/form + corners + Caesars & DraftKings odds", avgGoals: "2.62", avgCorners: "9.4", homeWin: "47%" },
  "Serie A": { title: "Serie A", note: "Italy • Live API-Football v3 standings/form + corners + Caesars & DraftKings odds", avgGoals: "2.58", avgCorners: "9.7", homeWin: "43%" },
  "League 1": { title: "League 1", note: "France • Live API-Football v3 standings/form + corners + Caesars & DraftKings odds", avgGoals: "2.71", avgCorners: "9.9", homeWin: "44%" },
  "League 2": { title: "League 2", note: "England • Live API-Football v3 standings/form + corners + Caesars & DraftKings odds", avgGoals: "2.68", avgCorners: "10.2", homeWin: "42%" }
};

const soccerMatches = [];
const fightsData = [];

let currentLeague = "EPL";
let currentFightSport = "UFC";
let activeBook = localStorage.getItem("activeBook") || "Caesars";
let parlayLegs = JSON.parse(localStorage.getItem("parlayLegs")) || [];
let savedSlips = JSON.parse(localStorage.getItem("savedPracticeSlips")) || [];

function renderFormBadges(formArr, detailsArr = []) {
  if (!formArr || formArr.length === 0) return `<div class="form-badges"><small>Loading</small></div>`;
  return `<div class="form-badges">${formArr
    .map((r, i) => {
      const tip = detailsArr[i]?.title ? `title="${detailsArr[i].title}"` : "";
      return `<span class="form-${r}" ${tip}>${r}</span>`;
    })
    .join("")}</div>`;
}

function renderFormDateStrip(detailsArr = []) {
  if (!detailsArr || detailsArr.length === 0) return "";
  const latest = detailsArr[detailsArr.length - 1];
  return `<div style="font-size:0.7rem;color:#94a3b8;margin-top:-4px;margin-bottom:6px;">Last: ${latest.date} • ${latest.res} ${latest.score} vs ${latest.opp}</div>`;
}

function isLegSelected(event, label) {
  return parlayLegs.some((l) => l.event === event && l.label === label);
}

// ==========================================
// 5. LIVE LOADERS
// ==========================================
async function loadLiveLeague(league) {
  const sportKey = SPORT_KEYS[league];
  if (!sportKey) return;

  const [data, scoresMap, standingsMap] = await Promise.all([
    fetchLiveOdds(sportKey),
    fetchLiveScoresMap(sportKey),
    fetchApiFootballStandings(league)
  ]);

  if (!data || data.length === 0) return;

  const liveMatches = data.map((ev) => {
    const cz = mapOdds(ev, "caesars", true);
    const dk = mapOdds(ev, "draftkings", true);
    const refOdds = cz.homeML !== "Pending" ? cz : dk;
    const vegasProb = calcWinProbString(refOdds.homeML, refOdds.awayML, refOdds.draw);
    const scoreInfo = scoresMap[ev.id] || null;
    const homeInfo = lookupTeamInfo(standingsMap, ev.home_team);
    const awayInfo = lookupTeamInfo(standingsMap, ev.away_team);

    const homeRankText = homeInfo ? `#${homeInfo.rank} • ${homeInfo.points} pts` : "Standings loading";
    const awayRankText = awayInfo ? `#${awayInfo.rank} • ${awayInfo.points} pts` : "Standings loading";
    const hPlayed = Math.max(1, homeInfo?.played || 1);
    const aPlayed = Math.max(1, awayInfo?.played || 1);

    const avgGoals = homeInfo && awayInfo
      ? (((homeInfo.goalsFor || 0) / hPlayed) + ((awayInfo.goalsFor || 0) / aPlayed)).toFixed(2)
      : "Pending";

    const goalsAgainstAvg = homeInfo && awayInfo
      ? (((homeInfo.goalsAgainst || 0) / hPlayed) + ((awayInfo.goalsAgainst || 0) / aPlayed)).toFixed(2)
      : "Pending";

    const avgCorners =
      homeInfo?.avgCorners != null && awayInfo?.avgCorners != null
        ? (homeInfo.avgCorners + awayInfo.avgCorners).toFixed(1)
        : "Pending";

    return {
      league,
      time: new Date(ev.commence_time).toLocaleString("en-US", {
        weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit"
      }),
      scoreInfo,
      home: ev.home_team,
      away: ev.away_team,
      homeLabel: `${ev.home_team} (${homeRankText})`,
      awayLabel: `${ev.away_team} (${awayRankText})`,
      homeForm: homeInfo ? homeInfo.form : [],
      awayForm: awayInfo ? awayInfo.form : [],
      homeDetails: homeInfo ? homeInfo.formDetails : [],
      awayDetails: awayInfo ? awayInfo.formDetails : [],
      winProb: vegasProb,
      avgGoals,
      goalsAgainstAvg,
      avgCorners,
      h2h: scoreInfo?.isLive
        ? "In-play odds & live score updating every 60s"
        : "Hover any W/D/L badge for exact match date & opponent",
      odds: { Caesars: cz, DraftKings: dk }
    };
  });

  liveMatches.sort((a, b) => (b.scoreInfo?.isLive ? 1 : 0) - (a.scoreInfo?.isLive ? 1 : 0));

  for (let i = soccerMatches.length - 1; i >= 0; i--) {
    if (soccerMatches[i].league === league) soccerMatches.splice(i, 1);
  }
  soccerMatches.push(...liveMatches);
  renderSoccer(league);
}

async function loadLiveFights(sport) {
  const sportKey = SPORT_KEYS[sport];
  if (!sportKey) return;

  const [data, scoresMap, mmaMap] = await Promise.all([
    fetchLiveOdds(sportKey),
    fetchLiveScoresMap(sportKey),
    sport === "UFC" ? fetchApiMmaFightsMap() : Promise.resolve({})
  ]);

  if (!data || data.length === 0) return;

  const liveFights = data.map((ev) => {
    const cz = mapOdds(ev, "caesars", false);
    const dk = mapOdds(ev, "draftkings", false);
    const refOdds = cz.aML !== "Pending" ? cz : dk;
    const vegasProb = calcWinProbString(refOdds.aML, refOdds.bML);

    const mmaKey1 = `${normalizeTeamName(ev.home_team)}__${normalizeTeamName(ev.away_team)}`;
    const mmaKey2 = `${normalizeTeamName(ev.away_team)}__${normalizeTeamName(ev.home_team)}`;
    const mmaInfo = mmaMap[mmaKey1] || mmaMap[mmaKey2] || null;

    return {
      sport,
      date: new Date(ev.commence_time).toLocaleString("en-US", {
        weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit"
      }),
      scoreInfo: scoresMap[ev.id] || null,
      matchup: `${ev.home_team} vs ${ev.away_team}`,
      fighterA: ev.home_team,
      fighterB: ev.away_team,
      record: mmaInfo ? mmaInfo.status : "Scheduled",
      age: mmaInfo ? mmaInfo.category : "Main Card",
      style: mmaInfo ? mmaInfo.statusLong : "Live matchup",
      extraLabel: "Vegas Win %",
      extraValue: vegasProb,
      odds: { Caesars: cz, DraftKings: dk }
    };
  });

  for (let i = fightsData.length - 1; i >= 0; i--) {
    if (fightsData[i].sport === sport) fightsData.splice(i, 1);
  }
  fightsData.push(...liveFights);
  renderFights(sport);
}

// ==========================================
// 6. RENDER FUNCTIONS
// ==========================================
function renderSoccer(league) {
  currentLeague = league;
  const info = leagueStats[league];
  document.getElementById("league-header").innerHTML = `
    <h2>${info.title}</h2>
    <p>${info.note}</p>
    <div class="stat-grid">
      <div><small>League Avg Goals</small><strong>${info.avgGoals}</strong></div>
      <div><small>Avg Corners</small><strong>${info.avgCorners}</strong></div>
      <div><small>Home Win %</small><strong>${info.homeWin}</strong></div>
    </div>
  `;

  const matches = soccerMatches.filter((m) => m.league === league);
  if (matches.length === 0) {
    document.getElementById("soccer-list").innerHTML = `
      <div class="card"><p class="empty-note">Fetching live ${league} standings, dates, corners, form & odds...</p></div>
    `;
    return;
  }

  document.getElementById("soccer-list").innerHTML = matches
    .map((m) => {
      const eventName = `${m.home} vs ${m.away}`;
      const safeEvent = eventName.replace(/'/g, "\\'");
      const safeHome = m.home.replace(/'/g, "\\'");
      const safeAway = m.away.replace(/'/g, "\\'");
      const o = m.odds[activeBook];
      const suggestion = buildSoccerSuggestion(m);
      const bookLink = o.link
        ? `<a href="${o.link}" target="_blank" rel="noopener" style="color:#34d399;text-decoration:none;font-size:0.75rem;">Open on ${activeBook} ↗</a>`
        : "";

      const rightHeader = m.scoreInfo
        ? `<span style="background:${m.scoreInfo.isLive ? "rgba(239,68,68,0.2)" : "rgba(148,163,184,0.16)"};color:${m.scoreInfo.isLive ? "#fca5a5" : "#e2e8f0"};border:1px solid ${m.scoreInfo.isLive ? "rgba(239,68,68,0.45)" : "rgba(148,163,184,0.3)"};padding:2px 8px;border-radius:999px;font-weight:800;">${m.scoreInfo.badge}</span>`
        : `<span>${m.time}</span>`;

      const suggestionHtml = suggestion
        ? `
          <div class="suggestion-box">
            <div class="suggestion-text">
              <small>${suggestion.badge}</small>
              <strong>${suggestion.label} (${suggestion.odds})</strong>
              <span>${suggestion.reason}</span>
            </div>
            <button class="btn-add-pick" onclick="toggleLeg('${safeEvent}', '${suggestion.market}', '${suggestion.label.replace(/'/g, "\\'")}', '${suggestion.odds}')">
              ${isLegSelected(eventName, suggestion.label) ? "Added ✓" : "+ Add"}
            </button>
          </div>
        `
        : "";

      return `
        <div class="card" style="${m.scoreInfo?.isLive ? "border-color: rgba(239, 68, 68, 0.5);" : ""}">
          <div class="match-header">
            <span>${m.league}</span>
            ${rightHeader}
          </div>
          <div class="match-teams">${eventName}</div>
          <div class="form-row"><span>${m.homeLabel}</span>${renderFormBadges(m.homeForm, m.homeDetails)}</div>
          ${renderFormDateStrip(m.homeDetails)}
          <div class="form-row"><span>${m.awayLabel}</span>${renderFormBadges(m.awayForm, m.awayDetails)}</div>
          ${renderFormDateStrip(m.awayDetails)}
          <div class="stat-grid">
            <div><small>Vegas Win %</small><strong>${m.winProb}</strong></div>
            <div><small>Avg Goals/G</small><strong>${m.avgGoals}</strong></div>
            <div><small>Avg Corners/G</small><strong>${m.avgCorners}</strong></div>
          </div>
          ${suggestionHtml}
          <div class="h2h-line" style="display:flex;justify-content:space-between;align-items:center;">
            <span>${m.h2h}</span>
            ${bookLink}
          </div>

          <div class="markets-label">${activeBook} ${m.scoreInfo?.isLive ? "Live In-Play" : ""} Moneyline (Tap to add)</div>
          <div class="odds-grid">
            <button class="odds-btn ${isLegSelected(eventName, `${m.home} ML`) ? "selected" : ""}" onclick="toggleLeg('${safeEvent}', 'Moneyline', '${safeHome} ML', '${o.homeML}')">
              <span>${m.home}</span><strong>${o.homeML}</strong>
            </button>
            <button class="odds-btn ${isLegSelected(eventName, 'Draw') ? "selected" : ""}" onclick="toggleLeg('${safeEvent}', 'Moneyline', 'Draw', '${o.draw}')">
              <span>Draw</span><strong>${o.draw}</strong>
            </button>
            <button class="odds-btn ${isLegSelected(eventName, `${m.away} ML`) ? "selected" : ""}" onclick="toggleLeg('${safeEvent}', 'Moneyline', '${safeAway} ML', '${o.awayML}')">
              <span>${m.away}</span><strong>${o.awayML}</strong>
            </button>
          </div>

          <div class="markets-label">Totals</div>
          <div class="odds-grid two-col" style="grid-template-columns:1fr;">
            <button class="odds-btn ${isLegSelected(eventName, 'Over 2.5 Goals') ? "selected" : ""}" onclick="toggleLeg('${safeEvent}', 'Total', 'Over 2.5 Goals', '${o.o25}')">
              <span>Over 2.5 Goals</span><strong>${o.o25}</strong>
            </button>
          </div>
        </div>
      `;
    })
    .join("");
}

function renderFights(sport) {
  currentFightSport = sport;
  const list = fightsData.filter((f) => f.sport === sport);
  if (list.length === 0) {
    document.getElementById("fights-list").innerHTML = `
      <div class="card"><p class="empty-note">Fetching live ${sport} fights...</p></div>
    `;
    return;
  }

  document.getElementById("fights-list").innerHTML = list
    .map((f) => {
      const o = f.odds[activeBook];
      const safeMatch = f.matchup.replace(/'/g, "\\'");
      const safeA = f.fighterA.replace(/'/g, "\\'");
      const safeB = f.fighterB.replace(/'/g, "\\'");
      const suggestion = buildFightSuggestion(f);
      const rightHeader = f.scoreInfo
        ? `<span style="background:rgba(239,68,68,0.2);color:#fca5a5;border:1px solid rgba(239,68,68,0.45);padding:2px 8px;border-radius:999px;font-weight:800;">${f.scoreInfo.badge}</span>`
        : `<span>${f.date}</span>`;

      const suggestionHtml = suggestion
        ? `
          <div class="suggestion-box">
            <div class="suggestion-text">
              <small>${suggestion.badge}</small>
              <strong>${suggestion.label} (${suggestion.odds})</strong>
              <span>${suggestion.reason}</span>
            </div>
            <button class="btn-add-pick" onclick="toggleLeg('${safeMatch}', '${suggestion.market}', '${suggestion.label.replace(/'/g, "\\'")}', '${suggestion.odds}')">
              ${isLegSelected(f.matchup, suggestion.label) ? "Added ✓" : "+ Add"}
            </button>
          </div>
        `
        : "";

      return `
        <div class="card">
          <div class="match-header">
            <span>${f.sport}</span>
            ${rightHeader}
          </div>
          <div class="match-teams">${f.matchup}</div>
          <div class="stat-grid">
            <div><small>Status</small><strong>${f.record}</strong></div>
            <div><small>Division</small><strong>${f.age}</strong></div>
            <div><small>${f.extraLabel}</small><strong>${f.extraValue}</strong></div>
          </div>
          ${suggestionHtml}
          <div class="h2h-line"><strong>Card Status:</strong> ${f.style}</div>

          <div class="markets-label">${activeBook} Lines (Tap to add)</div>
          <div class="odds-grid two-col">
            <button class="odds-btn ${isLegSelected(f.matchup, `${f.fighterA} ML`) ? "selected" : ""}" onclick="toggleLeg('${safeMatch}', 'Moneyline', '${safeA} ML', '${o.aML}')">
              <span>${f.fighterA} ML</span><strong>${o.aML}</strong>
            </button>
            <button class="odds-btn ${isLegSelected(f.matchup, `${f.fighterB} ML`) ? "selected" : ""}" onclick="toggleLeg('${safeMatch}', 'Moneyline', '${safeB} ML', '${o.bML}')">
              <span>${f.fighterB} ML</span><strong>${o.bML}</strong>
            </button>
          </div>
        </div>
      `;
    })
    .join("");
}

function americanToDecimal(odds) {
  const n = parseInt(odds, 10);
  if (!n || n === 0) return 1;
  return n > 0 ? 1 + n / 100 : 1 + 100 / Math.abs(n);
}

function decimalToAmerican(dec) {
  if (dec <= 1) return "+0";
  if (dec >= 2) return `+${Math.round((dec - 1) * 100)}`;
  return `${Math.round(-100 / (dec - 1))}`;
}

function renderParlay() {
  const list = document.getElementById("parlay-list");
  const wager = parseFloat(document.getElementById("parlay-wager").value) || 0;
  const conflictEl = document.getElementById("conflict-alert");
  const clearBtn = document.getElementById("clear-slip-btn");
  const saveBtn = document.getElementById("save-slip-btn");

  document.getElementById("slip-count").textContent = parlayLegs.length;
  clearBtn.classList.toggle("hidden", parlayLegs.length === 0);
  if (saveBtn) saveBtn.classList.toggle("hidden", parlayLegs.length === 0);

  let combinedDecimal = 1;
  const eventCounts = {};
  list.innerHTML = "";

  parlayLegs.forEach((leg, i) => {
    combinedDecimal *= americanToDecimal(leg.odds);
    eventCounts[leg.event] = (eventCounts[leg.event] || 0) + 1;

    const li = document.createElement("li");
    li.className = "slip-item";
    li.innerHTML = `
      <div>
        <strong>${leg.label}</strong>
        <div class="slip-meta">${leg.event} • ${leg.market} • ${leg.book} (${leg.odds})</div>
      </div>
      <button onclick="removeParlayLeg(${i})">Remove</button>
    `;
    list.appendChild(li);
  });

  const sgpEvents = Object.keys(eventCounts).filter((e) => eventCounts[e] > 1);
  if (sgpEvents.length > 0) {
    conflictEl.textContent = `Same-Game Parlay (SGP) detected on: ${sgpEvents.join(", ")}. Actual ${activeBook} SGP odds may adjust for correlation.`;
    conflictEl.classList.remove("hidden");
  } else {
    conflictEl.classList.add("hidden");
  }

  document.getElementById("combined-odds").textContent =
    parlayLegs.length === 0 ? "+0" : decimalToAmerican(combinedDecimal);
  document.getElementById("combined-payout").textContent =
    parlayLegs.length === 0 ? "$0.00" : `$${(wager * combinedDecimal).toFixed(2)}`;
  document.getElementById("combined-prob").textContent =
    parlayLegs.length === 0 ? "0.0%" : `${((1 / combinedDecimal) * 100).toFixed(1)}%`;

  localStorage.setItem("parlayLegs", JSON.stringify(parlayLegs));
}

function renderSavedSlips() {
  const container = document.getElementById("saved-slips-list");
  if (!container) return;
  document.getElementById("saved-count").textContent = savedSlips.length;

  if (savedSlips.length === 0) {
    container.innerHTML = `<p class="empty-note">No practice slips saved yet. Build a slip above and tap "Save Practice Slip" to store it here.</p>`;
    return;
  }

  container.innerHTML = savedSlips
    .map(
      (slip, i) => `
      <div class="saved-slip-card">
        <div class="saved-slip-top">
          <strong>${slip.name}</strong>
          <span class="count-pill">${slip.combinedOdds}</span>
        </div>
        <div class="saved-slip-meta">
          ${slip.book} • Wager $${Number(slip.wager).toFixed(2)} • Est. Payout $${Number(slip.payout).toFixed(2)} • ${slip.date}
        </div>
        <ul class="saved-legs">
          ${slip.legs.map((l) => `<li>• ${l.label} (${l.event} • ${l.odds})</li>`).join("")}
        </ul>
        <div class="saved-slip-btns">
          <button class="btn-load" onclick="loadSavedSlip(${i})">Load into Builder</button>
          <button class="btn-delete-saved" onclick="deleteSavedSlip(${i})">Delete</button>
        </div>
      </div>
    `
    )
    .join("");
}

window.toggleLeg = function (event, market, label, odds) {
  if (odds === "Pending" || odds === "—") return;
  const idx = parlayLegs.findIndex((l) => l.event === event && l.label === label);
  if (idx >= 0) {
    parlayLegs.splice(idx, 1);
  } else {
    parlayLegs.push({ event, market, label, odds, book: activeBook });
  }
  renderParlay();
  renderSoccer(currentLeague);
  renderFights(currentFightSport);
};

window.removeParlayLeg = function (index) {
  parlayLegs.splice(index, 1);
  renderParlay();
  renderSoccer(currentLeague);
  renderFights(currentFightSport);
};

window.loadSavedSlip = function (index) {
  const slip = savedSlips[index];
  if (!slip) return;
  parlayLegs = JSON.parse(JSON.stringify(slip.legs));
  activeBook = slip.book;
  document.getElementById("parlay-wager").value = slip.wager;
  document.querySelectorAll(".book-btn").forEach((b) => {
    b.classList.toggle("active", b.dataset.book === activeBook);
  });
  localStorage.setItem("activeBook", activeBook);
  renderParlay();
  renderSoccer(currentLeague);
  renderFights(currentFightSport);
  window.scrollTo({ top: 0, behavior: "smooth" });
};

window.deleteSavedSlip = function (index) {
  savedSlips.splice(index, 1);
  localStorage.setItem("savedPracticeSlips", JSON.stringify(savedSlips));
  renderSavedSlips();
};

// ==========================================
// 7. EVENT LISTENERS
// ==========================================
document.querySelectorAll("#league-filters .pill").forEach((pill) => {
  pill.addEventListener("click", () => {
    document.querySelectorAll("#league-filters .pill").forEach((p) => p.classList.remove("active"));
    pill.classList.add("active");
    renderSoccer(pill.dataset.league);
    loadLiveLeague(pill.dataset.league);
  });
});

document.querySelectorAll(".seg-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".seg-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    renderFights(btn.dataset.sport);
    loadLiveFights(btn.dataset.sport);
  });
});

document.querySelectorAll(".book-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".book-btn").forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    activeBook = btn.dataset.book;
    localStorage.setItem("activeBook", activeBook);
    renderSoccer(currentLeague);
    renderFights(currentFightSport);
    renderParlay();
  });
});

document.getElementById("add-leg-btn").addEventListener("click", () => {
  const event = document.getElementById("leg-event").value.trim() || "Custom Bet";
  const market = document.getElementById("leg-market").value;
  const label = document.getElementById("leg-label").value.trim();
  const odds = document.getElementById("leg-odds").value.trim();
  if (!label || !odds) return;
  parlayLegs.push({ event, market, label, odds, book: activeBook });
  document.getElementById("leg-event").value = "";
  document.getElementById("leg-label").value = "";
  document.getElementById("leg-odds").value = "";
  renderParlay();
});

const saveSlipBtn = document.getElementById("save-slip-btn");
if (saveSlipBtn) {
  saveSlipBtn.addEventListener("click", () => {
    if (parlayLegs.length === 0) return;

    const nameInput = document.getElementById("slip-name");
    const wager = parseFloat(document.getElementById("parlay-wager").value) || 0;
    let combinedDecimal = 1;
    parlayLegs.forEach((leg) => {
      combinedDecimal *= americanToDecimal(leg.odds);
    });

    const slipName = nameInput.value.trim() || `Practice Slip #${savedSlips.length + 1}`;
    savedSlips.unshift({
      name: slipName,
      book: activeBook,
      wager,
      combinedOdds: decimalToAmerican(combinedDecimal),
      payout: (wager * combinedDecimal).toFixed(2),
      date: new Date().toLocaleDateString("en-US", { month: "short", day: "numeric" }),
      legs: JSON.parse(JSON.stringify(parlayLegs))
    });

    localStorage.setItem("savedPracticeSlips", JSON.stringify(savedSlips));
    nameInput.value = "";
    renderSavedSlips();
  });
}

document.getElementById("clear-slip-btn").addEventListener("click", () => {
  parlayLegs = [];
  renderParlay();
  renderSoccer(currentLeague);
  renderFights(currentFightSport);
});

document.getElementById("parlay-wager").addEventListener("input", renderParlay);

// Initial Render & Live Fetch
document.querySelectorAll(".book-btn").forEach((b) => {
  b.classList.toggle("active", b.dataset.book === activeBook);
});
renderSoccer("EPL");
loadLiveLeague("EPL");
renderFights("UFC");
renderParlay();
renderSavedSlips();