require('dotenv').config();

const express = require('express');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { execFile } = require('child_process');
const http = require('http');
const { Server } = require('socket.io');
const QRCode = require('qrcode');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const PORT = process.env.PORT || 3000;

// Adapters that are never the network players are on (VMs, WSL, Docker,
// the loopback adapter the hotspot script shares, Bluetooth).
const IGNORED_ADAPTER =
  /vethernet|virtualbox|vmware|hyper-v|wsl|docker|loopback|bluetooth/i;

// Every IPv4 address players could reach this machine at, best guess first:
// the Windows Mobile Hotspot's gateway (always 192.168.137.1) when the
// hotspot is on, then other private LAN addresses. Link-local (169.254.*)
// and virtual adapters are left out.
function lanAddressCandidates() {
  const found = [];
  for (const [adapter, addrs] of Object.entries(os.networkInterfaces())) {
    if (IGNORED_ADAPTER.test(adapter)) continue;
    for (const a of addrs || []) {
      if (a.family !== 'IPv4' && a.family !== 4) continue;
      if (a.internal || a.address.startsWith('169.254.')) continue;
      const isPrivate = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(
        a.address
      );
      if (!isPrivate) continue;
      found.push({ adapter, address: a.address });
    }
  }
  const rank = (c) => (c.address.startsWith('192.168.137.') ? 0 : 1);
  return found.sort((a, b) => rank(a) - rank(b));
}

// The address players' phones reach the server at — LAN_IP from .env if set
// (to force one), otherwise detected fresh each time, so it's right on any
// computer and even if the hotspot is switched on after the server starts.
function lanIp() {
  if (process.env.LAN_IP) return process.env.LAN_IP;
  const [best] = lanAddressCandidates();
  return best ? best.address : 'localhost';
}

function joinUrl() {
  return `http://${lanIp()}:${PORT}/`;
}

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
// <%- icon('close') %> in any template: an inline SVG icon (public/icons.js).
app.locals.icon = require('./public/icons').icon;

const GAMES_FILE = path.join(__dirname, 'data', 'games.json');
const TEAMS_FILE = path.join(__dirname, 'data', 'teams.json');
const SETTINGS_FILE = path.join(__dirname, 'data', 'settings.json');

// data/ is gitignored and starts out empty on a fresh checkout: a missing
// file just means nothing saved yet, and both it and data/ itself get
// created on the first save. A file that exists but can't be read or
// parsed still stops the server — starting from {} would overwrite it on
// the next save and lose whatever it held.
function loadJsonFile(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf-8');
  } catch (err) {
    if (err.code === 'ENOENT') return {};
    throw err;
  }
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(
      `Nepavyko perskaityti ${path.relative(__dirname, file)}: ${err.message}`
    );
  }
}

function saveJsonFile(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

let games = loadJsonFile(GAMES_FILE);

function saveGames() {
  saveJsonFile(GAMES_FILE, games);
}

// New games being written: the editor saves one here as it's filled in —
// as-is, nothing checked — so leaving the page (or the server stopping)
// loses nothing. Kept apart from games.json, so a half-made game can never
// be picked for a room. Keyed by the id reserved for the game (its media
// folder too); saving it as a game takes that id and deletes the draft.
const DRAFTS_FILE = path.join(__dirname, 'data', 'drafts.json');
let drafts = loadJsonFile(DRAFTS_FILE);

function saveDrafts() {
  saveJsonFile(DRAFTS_FILE, drafts);
}

// Games saved before stages had ids get them once, on startup.
function ensureStageIds() {
  let changed = false;
  Object.values(games).forEach((game) => {
    const used = {};
    (game.stages || []).forEach((stage) => {
      const id = pickId(stage.id, used);
      if (id !== stage.id) {
        stage.id = id;
        changed = true;
      }
    });
  });
  if (changed) saveGames();
}

function loadTeams() {
  return loadJsonFile(TEAMS_FILE);
}

function saveTeams(teams) {
  saveJsonFile(TEAMS_FILE, teams);
}

// The season a new room is created under is a standing setting rather than
// something typed in every time — set once from the dashboard, it applies
// to every game hosted until changed again.
function loadSettings() {
  return loadJsonFile(SETTINGS_FILE);
}

function saveSettings(settings) {
  saveJsonFile(SETTINGS_FILE, settings);
}

// A question's kind: 'choice' (options, one correct), 'text' (one option
// or several — answers players type in, all of them right for the point;
// ordered: in that order; pointEach: instead a point for each right one),
// 'yesno' (fixed Taip / Ne, answer
// 'yes' or 'no'), 'chain' (several clues, each with its own typed answer,
// in order), or 'hints' (several hints, shown one at a time, and one typed
// answer — see hintPoints). Games saved before there was a type field are
// told apart by their option count, as they always were. Mirrors
// game-shared.js.
const QUESTION_TYPES = ['choice', 'text', 'yesno', 'chain', 'hints'];
function questionType(q) {
  if (QUESTION_TYPES.includes(q.type)) return q.type;
  return Array.isArray(q.options) && q.options.length === 1 ? 'text' : 'choice';
}

// What a question is called wherever it's listed — a chain (or a hints
// question) needs no text of its own, its clues being the question. A
// picture or song question with no text stays blank: the picture or the
// song is the question.
function questionTitle(q) {
  if (q.question) return q.question;
  if (q.type === 'chain') return 'Grandinėlė';
  if (q.type === 'hints') return 'Užuominos';
  return '';
}

// A yes/no question's two answers, always in this order — never shuffled.
const YES_NO_OPTIONS = [
  { id: 'yes', text: 'Taip' },
  { id: 'no', text: 'Ne' }
];

// Turns an editor form submission ({ name, stages: [{ id?, name, questions:
// [{ id?, type, question, img, audio, audioStart, audioEnd, bonus?: {
// question, answer }, and by type: options: [{ id?, text, img }]
// (choice/text, with ordered?: true on a text one whose answers go in
// order, pointEach?: true on one worth a point per right answer), answer: 'yes'|'no' (yesno), hints: [string], hintImgs?:
// [string] (each hint's picture, '' for a text one) and answer: string,
// with no audio and its img always hidden (hints) or links: [{ clue, img?, answer }]
// (chain), and note?: string (the host's own, never shown in the game) }] }] })
// into the games.json shape. The first option in the array
// is always taken as the correct answer (see the editor's createOptionRow).
//
// Ids are only ever created here, on the server — never by the GitHub Pages
// editor, whose files carry none. An id the submission already has (the
// editor sends back the ones of the game being edited, or of an imported
// file) is kept as long as it's well-formed and not already used within
// this game; anything else — a new stage/question/option, a duplicate, an
// id-less import — gets a fresh one, unique within the game. So editing
// never reshuffles ids, and a team's history (keyed by stage id) keeps
// pointing at the same stage even after it's renamed or moved.
// A list of rules as typed: blank lines dropped, anything else ignored.
function normalizeRules(rules) {
  return (Array.isArray(rules) ? rules : [])
    .map((r) => (typeof r === 'string' ? r.trim() : ''))
    .filter(Boolean);
}

// The rules every new game starts with ("Bendros taisyklės" on the games
// page), kept in settings.json. A game gets a copy when it's created —
// changing them later doesn't touch games already made.
function loadDefaultRules() {
  return normalizeRules(loadSettings().defaultRules);
}

// A timer's length in whole seconds (1 s to an hour), or null for none.
// Mirrors game-shared.js.
function timerSeconds(value) {
  const seconds = Math.round(Number(value));
  return Number.isFinite(seconds) && seconds > 0
    ? Math.min(seconds, 3600)
    : null;
}

function normalizeGamePayload(body) {
  const name = (body.name || '').trim();
  if (!name) return { error: 'Įvesk žaidimo pavadinimą' };
  if (!Array.isArray(body.stages) || body.stages.length === 0) {
    return { error: 'Pridėk bent vieną etapą' };
  }

  const stages = [];
  const usedStageIds = {};
  const usedQuestionIds = {};
  const usedOptionIds = {};

  for (const stage of body.stages) {
    const stageName = ((stage && stage.name) || '').trim();
    if (!stageName)
      return { error: 'Kiekvienas etapas turi turėti pavadinimą' };
    if (
      !stage ||
      !Array.isArray(stage.questions) ||
      stage.questions.length === 0
    ) {
      return { error: `Etapas "${stageName}" turi turėti bent vieną klausimą` };
    }
    const stageId = pickId(stage.id, usedStageIds);

    const questions = [];
    for (const q of stage.questions) {
      if (!q) return { error: 'Kiekvienas klausimas turi turėti tekstą' };
      const type = questionType(q);
      const questionText = (q.question || '').trim();
      // A chain's clues (or the hints) are its question, and a picture or a
      // song can be one too (the stage name says what to answer) — then the
      // text is optional.
      const hasMedia = !!((q.img || '').trim() || (q.audio || '').trim());
      if (!questionText && type !== 'chain' && type !== 'hints' && !hasMedia)
        return {
          error:
            'Kiekvienas klausimas turi turėti tekstą, nuotrauką arba garso įrašą'
        };
      const label =
        questionText ||
        (type === 'chain'
          ? 'Grandinėlė'
          : type === 'hints'
            ? 'Užuominos'
            : `${stageName} nr. ${questions.length + 1}`);
      const chainLabel = questionText
        ? `Grandinėlė "${questionText}"`
        : 'Grandinėlė';
      const question = {
        id: pickId(q.id, usedQuestionIds),
        type,
        question: questionText
      };

      let optionImgs = [];
      if (type === 'choice' || type === 'text') {
        const raw = Array.isArray(q.options) ? q.options : [];
        if (type === 'choice' && raw.length < 2)
          return {
            error: `Klausimas "${label}" turi turėti bent 2 atsakymo variantus`
          };
        if (type === 'text' && raw.length < 1)
          return {
            error: `Klausimas "${label}" turi turėti įrašytą teisingą atsakymą`
          };
        const authored = raw.map((o) => ({
          id: o && o.id,
          text: ((o && o.text) || '').trim(),
          img: type === 'choice' ? ((o && o.img) || '').trim() : ''
        }));
        // A picture option has no text at all — the view screen and the
        // answers show it by its letter (A, B, C…), and any text it kept
        // (e.g. "Italija") would give the answer away, even as an alt. A
        // typed-answer question's options are the answers to type, though,
        // so those always have text (and no picture).
        if (type === 'choice') {
          authored.forEach((o) => {
            if (o.img) o.text = '';
          });
        }
        if (type === 'text' && authored.some((o) => !o.text)) {
          return {
            error:
              authored.length > 1
                ? `Klausimas "${label}" turi tuščią atsakymą`
                : `Klausimas "${label}" turi turėti įrašytą teisingą atsakymą`
          };
        }
        if (authored.some((o) => !o.text && !o.img)) {
          return {
            error: `Klausimas "${label}" turi tuščią atsakymo variantą`
          };
        }
        optionImgs = authored.map((o) => o.img);
        authored.forEach((o) => {
          o.id = pickId(o.id, usedOptionIds);
        });
        question.answer = authored[0].id;

        // A choice question's options are stored in shuffled order so the
        // file itself doesn't give away the answer by position (display
        // order is reshuffled per room anyway, in createHistoryEntry). Fresh
        // ids are random, so they don't either. A typed-answer question's
        // answers keep their order — it can be the one they go in.
        question.options = (
          type === 'choice' ? shuffle(authored) : authored
        ).map((o) => {
          const option = { id: o.id, text: o.text };
          if (o.img) option.img = o.img;
          return option;
        });
        if (type === 'text' && authored.length > 1 && q.ordered)
          question.ordered = true;
        if (type === 'text' && authored.length > 1 && q.pointEach)
          question.pointEach = true;
      } else if (type === 'yesno') {
        if (q.answer !== 'yes' && q.answer !== 'no')
          return {
            error: `Klausimas "${label}": pažymėk teisingą atsakymą – Taip arba Ne`
          };
        question.answer = q.answer;
      } else if (type === 'hints') {
        // A hint can be a picture instead of text — shown by its number on
        // the view screen, so like a picture clue it keeps no text.
        const imgs = Array.isArray(q.hintImgs) ? q.hintImgs : [];
        const trim = (v) => (typeof v === 'string' ? v.trim() : '');
        const hintImgs = (Array.isArray(q.hints) ? q.hints : []).map((h, i) =>
          trim(imgs[i])
        );
        const hints = hintImgs.map((img, i) => (img ? '' : trim(q.hints[i])));
        if (hints.length < 2)
          return { error: `Klausimas "${label}" turi turėti bent 2 užuominas` };
        if (hints.some((h, i) => !h && !hintImgs[i]))
          return {
            error: `Klausimas "${label}": kiekviena užuomina turi turėti tekstą arba nuotrauką`
          };
        const answer = typeof q.answer === 'string' ? q.answer.trim() : '';
        if (!answer)
          return {
            error: `Klausimas "${label}" turi turėti įrašytą teisingą atsakymą`
          };
        optionImgs = hintImgs;
        question.hints = hints;
        if (hintImgs.some(Boolean)) question.hintImgs = hintImgs;
        question.answer = answer;
      } else {
        // A clue can be a picture instead of text — shown by its number
        // (1, 2, 3…) on the view screen, so like a picture option it keeps
        // no text.
        const links = (Array.isArray(q.links) ? q.links : []).map((l) => {
          const img = ((l && l.img) || '').trim();
          const link = {
            clue: img ? '' : ((l && l.clue) || '').trim(),
            answer: ((l && l.answer) || '').trim()
          };
          if (img) link.img = img;
          return link;
        });
        if (links.length < 2)
          return { error: `${chainLabel} turi turėti bent 2 užuominas` };
        if (links.some((l) => (!l.clue && !l.img) || !l.answer))
          return {
            error: `${chainLabel}: kiekviena užuomina turi turėti tekstą arba nuotrauką ir atsakymą`
          };
        optionImgs = links.map((l) => l.img);
        question.links = links;
      }

      // "media:..." points at a file kept in the GitHub Pages editor's
      // browser — it only works once imported from that editor's .zip export
      // (the file is uploaded then), never as-is.
      const mediaValues =
        type === 'hints' ? [q.img, ...optionImgs] : [q.img, q.audio, ...optionImgs];
      if (
        mediaValues.some((v) => typeof v === 'string' && v.startsWith('media:'))
      )
        return {
          error: `Klausimas "${label}" nurodo failą, kurio nėra — importuok žaidimą iš .zip failo`
        };

      const img = (q.img || '').trim();
      if (img) question.img = img;
      // Kept off the view screen with the question, until the host puts it
      // up full screen (e.g. to show what the answer looks like, while going
      // through the answers) — see createHistoryEntry. A hints question's
      // always is: what's on screen with it are its hints. Or instead shown
      // on its own first, before the question (see pictureOnly in
      // createHistoryEntry), then hidden the same way — never a hints
      // question's.
      const imgFirst = !!(img && q.imgFirst && type !== 'hints');
      if (imgFirst) question.imgFirst = true;
      if (img && ((q.imgHidden && !imgFirst) || type === 'hints'))
        question.imgHidden = true;
      // Timers, in seconds (see startStepTimer): the picture shown first
      // hiding itself, and the question — a hints question's each hint —
      // moving on.
      const imgFirstTimer = imgFirst ? timerSeconds(q.imgFirstTimer) : null;
      if (imgFirstTimer) question.imgFirstTimer = imgFirstTimer;
      const timer = timerSeconds(q.timer);
      if (timer) question.timer = timer;
      // A hints question has no music.
      const audio = type === 'hints' ? '' : (q.audio || '').trim();
      if (audio) {
        question.audio = audio;
        const audioStart = Number(q.audioStart);
        const audioEnd = Number(q.audioEnd);
        if (Number.isFinite(audioStart) && audioStart > 0)
          question.audioStart = audioStart;
        if (Number.isFinite(audioEnd) && audioEnd > 0)
          question.audioEnd = audioEnd;
        if (
          question.audioEnd != null &&
          question.audioEnd <= (question.audioStart || 0)
        ) {
          return {
            error: `Klausimas "${label}" turi "iki" laiką didesnį už "nuo" laiką`
          };
        }
      }

      // The optional extra answer (e.g. the artist, after the song): typed
      // in, worth a point only when the main answer is right. Its question
      // is optional; with neither filled in, there's none.
      const bonusQuestion = ((q.bonus && q.bonus.question) || '').trim();
      const bonusAnswer = ((q.bonus && q.bonus.answer) || '').trim();
      if (bonusQuestion && !bonusAnswer)
        return { error: `Klausimas "${label}": įrašyk papildomą atsakymą` };
      if (bonusAnswer)
        question.bonus = { question: bonusQuestion, answer: bonusAnswer };
      // The host's own note: never shown in the game, only in the editor
      // and on the printed questions (/host/games/:gameId/print).
      const note = typeof q.note === 'string' ? q.note.trim() : '';
      if (note) question.note = note;
      questions.push(question);
    }

    // Optional, shown under the stage's name on its intro slide.
    const stageTopic =
      typeof stage.topic === 'string' ? stage.topic.trim() : '';
    const stageDescription =
      typeof stage.description === 'string' ? stage.description.trim() : '';
    stages.push({
      id: stageId,
      name: stageName,
      ...(stageTopic ? { topic: stageTopic } : {}),
      ...(stageDescription ? { description: stageDescription } : {}),
      questions
    });
  }

  // The game's rules, one per line, shown on their own slide right after
  // the game's name — optional; blank lines are dropped.
  const game = { name };
  // One picture behind the whole game on the view screen — optional.
  const background =
    typeof body.background === 'string' ? body.background.trim() : '';
  if (background.startsWith('media:'))
    return {
      error:
        'Fono nuotrauka nurodo failą, kurio nėra — importuok žaidimą iš .zip failo'
    };
  if (background) game.background = background;
  const rules = normalizeRules(body.rules);
  if (rules.length) game.rules = rules;
  game.stages = stages;
  return { game };
}

// Keeps a requested id if it's well-formed and not yet used (within the
// same game — see normalizeGamePayload); otherwise makes a fresh one that
// isn't. Either way the id is marked used.
function pickId(requested, used) {
  const id =
    typeof requested === 'string' &&
    /^[a-z0-9_]{1,24}$/.test(requested) &&
    !used[requested]
      ? requested
      : generateId(used);
  used[id] = true;
  return id;
}

// Any id a game can have — generated ones, and older/hand-made ones alike.
const GAME_ID_PATTERN = /^[a-z0-9_]{1,24}$/;

const ID_CHARS = 'abcdefghjkmnpqrstuvwxyz23456789'; // be dviprasmiškų simbolių: i, l, o, 0, 1

function generateId(existingMap) {
  let id;
  do {
    id = '';
    for (let i = 0; i < 6; i++) {
      id += ID_CHARS[Math.floor(Math.random() * ID_CHARS.length)];
    }
  } while (existingMap[id]);
  return id;
}

ensureStageIds();

// Set HOST_CODE in a .env file (see .env.example) to pick your own fixed
// code; otherwise a fresh one is generated every time the server starts and
// printed below, in the listen() callback — anyone running the host control
// panel has to read it off this machine's own terminal, so a stranger on the
// same hotspot can't just guess their way into /host.
const HOST_CODE =
  process.env.HOST_CODE ||
  Array.from(
    { length: 8 },
    () => ID_CHARS[Math.floor(Math.random() * ID_CHARS.length)]
  ).join('');
const HOST_COOKIE = 'host_auth';

function isHostAuthed(req) {
  const header = req.headers.cookie;
  if (!header) return false;
  return header.split(';').some((part) => {
    const [key, ...rest] = part.trim().split('=');
    return (
      key === HOST_COOKIE && decodeURIComponent(rest.join('=')) === HOST_CODE
    );
  });
}

function shuffle(arr) {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

// roomId -> { name, gameId, stageIndex, questionIndex, questionHistory, phase, scores, leaderboard, stageReview }
// phase: 'game-intro' | 'game-rules' | 'stage-intro' | 'question' | 'stage-answers' | 'stage-results' | 'finished'
// game-intro is a one-time title slide with just the game's name, shown only
// once at the very start of a room, before the first stage-intro. game-rules
// comes right after it — only for a game that has rules.
// stage-intro is a title slide ("Etapas 2 / 3: Muzikinis") shown before that
// stage's first question — both after game-intro and after each stage-results
// screen, before questionIndex/questionHistory reset into a fresh stage.
// questionHistory[i] holds { options, answer, img, audio, audioStart, audioEnd, selections,
// finalized, awardedPoints } for each question shown so far in the current stage, so the host
// can step back to an earlier question — with its exact shuffle and picks intact — and forward
// again without double-scoring (see navigateTo/finalizeEntry/unfinalizeEntry).
const rooms = {};

function generateRoomId() {
  let id;
  do {
    id = String(Math.floor(100000 + Math.random() * 900000));
  } while (rooms[id]);
  return id;
}

function currentStage(room) {
  return games[room.gameId].stages[room.stageIndex];
}

function publicQuestion(room, index = room.questionIndex) {
  const entry = room.questionHistory[index];
  const q = currentStage(room).questions[index];
  return {
    question: questionTitle(q),
    type: entry.type,
    options: entry.options,
    textAnswer: entry.textAnswer,
    answerCount: entry.answerCount,
    ordered: entry.ordered,
    pointEach: entry.pointEach,
    clues: entry.clues,
    clueImgs: entry.clueImgs,
    ...hintsProgress(entry),
    linkCount: entry.clues ? entry.clues.length : 0,
    hasBonus: entry.bonusAnswer != null,
    bonusQuestion: entry.bonusQuestion,
    // While only a picture shown first is up, that picture (the view screen
    // shows nothing else then); after, it's hidden.
    pictureOnly: entry.pictureOnly,
    img: entry.pictureOnly ? resolveMediaSrc(q.img) : entry.img,
    audio: entry.audio,
    audioStart: entry.audioStart,
    audioEnd: entry.audioEnd
  };
}

// How a picked option reads in the host's review: its text, or for a
// picture option the letter it had on the view screen.
function optionLabel(entry, optionId) {
  const i = entry.options.findIndex((o) => o.id === optionId);
  if (i < 0) return '';
  return entry.options[i].img
    ? String.fromCharCode(65 + i)
    : entry.options[i].text;
}

// Host-only: for each question in the stage with something typed in — a
// typed answer, a chain, or an extra answer (keyed by its index) — what
// every team answered and whether it currently counts, so the host can
// accept a misspelling or reject a lucky match. Every team that joined the
// room is listed, even with nothing typed: a team answering on paper still
// gets marked right by hand here (typing on a phone is the hard part;
// tapping an option isn't, so a choice question's own answer isn't
// markable — only its extra answer, if it has one). Teams the host added
// to play on paper aren't: their points come in per stage, as a total.
function answersForReview(room) {
  const teams = loadTeams();
  const out = {};
  room.questionHistory.forEach((entry, index) => {
    if (!entry) return;
    const mainEditable = isTypedType(entry.type);
    const hasBonus = entry.bonusAnswer != null;
    if (!mainEditable && !hasBonus) return;
    const teamIds = new Set([
      ...room.joinedTeams,
      ...Object.keys(entry.selections),
      ...Object.keys(entry.bonusSelections)
    ]);
    room.offlineTeams.forEach((teamId) => teamIds.delete(teamId));
    const rows = Array.from(teamIds)
      .map((teamId) => {
        const selected = entry.selections[teamId];
        const bonusTyped = entry.bonusSelections[teamId];
        const row = {
          teamId,
          teamName: teams[teamId] ? teams[teamId].name : teamId,
          mainCorrect: isMainCorrect(entry, teamId),
          bonusTyped: typeof bonusTyped === 'string' ? bonusTyped.trim() : '',
          bonusCorrect: isBonusCorrect(entry, teamId)
        };
        if (entry.type === 'text' && entry.answerCount > 1) {
          row.links = mySelectionFor(entry, teamId).map((s) => s.trim());
          row.ordered = entry.ordered;
          // A point for each right answer: each one marked on its own.
          if (entry.pointEach) {
            row.linkCorrect = mainMarks(entry, teamId);
            row.points = mainPoints(entry, teamId);
          }
        } else if (entry.type === 'chain') {
          row.links = entry.clues.map((_, i) =>
            Array.isArray(selected) && typeof selected[i] === 'string'
              ? selected[i].trim()
              : ''
          );
        } else if (entry.type === 'text' || entry.type === 'hints') {
          row.typed = typeof selected === 'string' ? selected.trim() : '';
          if (entry.type === 'hints' && teamId in entry.locks)
            row.lockedPoints = entry.locks[teamId];
        } else {
          row.typed = optionLabel(entry, selected);
        }
        return row;
      })
      .sort((a, b) => a.teamName.localeCompare(b.teamName, 'lt'));
    out[index] = {
      type: entry.type,
      answerCount: entry.answerCount || 0,
      ordered: !!entry.ordered,
      pointEach: !!entry.pointEach,
      mainEditable,
      hasBonus,
      bonusQuestion: entry.bonusQuestion,
      rows
    };
  });
  return out;
}

// What the stage-answers screen shows as a question's correct answer: the
// option (a picture one by the letter it had on the view screen in this
// room — its shuffled order, kept in the history entry — the same A, B, C…
// players picked by, not the picture's file or text), Taip/Ne, or for a
// chain each clue's answer in order (the clues come along in `chain`).
function correctAnswerFor(q, entry) {
  const type = questionType(q);
  if (type === 'chain')
    return {
      correctAnswer: q.links.map((l) => l.answer).join(' → '),
      correctAnswerImg: null
    };
  if (type === 'yesno')
    return {
      correctAnswer: q.answer === 'yes' ? 'Taip' : 'Ne',
      correctAnswerImg: null
    };
  if (type === 'hints')
    return { correctAnswer: q.answer, correctAnswerImg: null };
  if (type === 'text')
    return {
      correctAnswer: q.options
        .map((o) => o.text)
        .join(q.ordered ? ' → ' : ', '),
      correctAnswerImg: null
    };
  const correctOption = q.options.find((o) => o.id === q.answer);
  const shownIndex = entry
    ? entry.options.findIndex((o) => o.id === q.answer)
    : -1;
  return {
    correctAnswer:
      correctOption.img && shownIndex >= 0
        ? String.fromCharCode(65 + shownIndex)
        : correctOption.text || '—',
    correctAnswerImg: resolveMediaSrc(correctOption.img)
  };
}

// A chain's clues for the host's fullscreen grid when any of them is a
// picture — every clue a cell (a picture, or its text), each with the number
// it has on the view screen (1, 2, 3…) — or null when none is a picture.
function chainClueImages(links) {
  if (!links || !links.some((l) => l.img)) return null;
  return links.map((l, i) =>
    l.img
      ? { src: resolveMediaSrc(l.img), label: String(i + 1) }
      : { text: l.clue, label: String(i + 1) }
  );
}

// A hints question's picture hints for the host's fullscreen grid — the
// first `shown` of its hints only (all by default), each with its number
// as on the view screen — or null when none of them is a picture.
function hintImageCells(hintImgs, shown) {
  const cells = (hintImgs || [])
    .slice(0, shown)
    .map((img, i) => img && { src: resolveMediaSrc(img), label: String(i + 1) })
    .filter(Boolean);
  return cells.length ? cells : null;
}

function buildStageReview(room) {
  const stage = currentStage(room);
  return {
    stageName: stage.name,
    questions: stage.questions.map((q, i) => {
      const { correctAnswer, correctAnswerImg } = correctAnswerFor(
        q,
        room.questionHistory[i]
      );
      return {
        number: i + 1,
        question: questionTitle(q),
        correctAnswer,
        chain: q.links
          ? q.links.map((l) => ({
              clue: l.clue,
              img: resolveMediaSrc(l.img),
              answer: l.answer
            }))
          : null,
        clueImages: chainClueImages(q.links),
        hints: q.hints || null,
        hintImgs: q.hintImgs ? q.hintImgs.map(resolveMediaSrc) : null,
        hintImages: hintImageCells(q.hintImgs),
        bonus: q.bonus
          ? { question: q.bonus.question, answer: q.bonus.answer }
          : null,
        img: resolveMediaSrc(q.img),
        correctAnswerImg,
        audio: resolveMediaSrc(q.audio),
        audioStart: q.audioStart || null,
        audioEnd: q.audioEnd || null
      };
    })
  };
}

// Defaults to the running game totals; pass a stage's own scores to rank
// just what was earned in that stage.
function buildLeaderboard(room, scores = room.scores) {
  const teams = loadTeams();
  return Object.entries(scores)
    .map(([teamId, score]) => ({
      teamId,
      name: teams[teamId] ? teams[teamId].name : teamId,
      score
    }))
    .sort((a, b) => b.score - a.score);
}

// A number of points for the logs, with its sign: +2, 0, -1.
function signed(n) {
  return n > 0 ? `+${n}` : String(n);
}

// Adds a just-finished stage's scores onto each team's record, nested by
// season -> game -> stage id, so standings persist and can be broken down
// later. Keyed by stage id (not name) so two stages sharing a name never
// merge; the name is looked up from games.json when displayed (see
// stageDisplayName), and also kept with the team (rememberHistoryNames), so
// it still reads once the game or stage is deleted. Purely backend
// bookkeeping — never shown to clients. Returns the teams that had nothing
// recorded for this stage before (see unrecordStageScores).
function recordStageScores(room, stage, stageScores) {
  const label = `"${stage.name}" (${stage.id})`;
  const created = [];
  if (!room.seasonId) {
    console.log(`[history] ${label}: room has no season, not recorded`);
    return created;
  }
  const teams = loadTeams();
  const entries = Object.entries(stageScores);
  if (entries.length === 0)
    console.log(`[history] ${label}: no teams joined`);
  entries.forEach(([teamId, score]) => {
    // Zero is still recorded (a team that played but scored nothing this
    // stage should still show up in its own history) — only an unknown
    // team (deleted mid-game) or a missing/NaN score is skipped.
    if (!teams[teamId] || typeof score !== 'number' || Number.isNaN(score)) {
      console.log(`[history] ${label}: skipped team ${teamId}`);
      return;
    }
    console.log(`[history] ${label}: ${teams[teamId].name} ${signed(score)}`);
    teams[teamId].seasons = teams[teamId].seasons || {};
    teams[teamId].seasons[room.seasonId] =
      teams[teamId].seasons[room.seasonId] || {};
    teams[teamId].seasons[room.seasonId][room.gameId] =
      teams[teamId].seasons[room.seasonId][room.gameId] || {};
    const gameStages = teams[teamId].seasons[room.seasonId][room.gameId];
    if (!(stage.id in gameStages)) created.push(teamId);
    gameStages[stage.id] = (gameStages[stage.id] || 0) + score;
    rememberHistoryNames(teams[teamId]);
    // Every stage played in the game moves it on, so it ends up holding the
    // time of the last one. (Not the pencil on the history page — that only
    // corrects what was already played.)
    teams[teamId].playedAt = teams[teamId].playedAt || {};
    teams[teamId].playedAt[room.seasonId] = teams[teamId].playedAt[room.seasonId] || {};
    teams[teamId].playedAt[room.seasonId][room.gameId] = Date.now();
  });
  saveTeams(teams);
  return created;
}

// Takes a recorded stage's scores off the teams' history again — by
// subtracting them, so a change made on the team history page meanwhile
// stays. A team that had nothing recorded for the stage before (created)
// and is back at 0 loses the entry altogether, as if never recorded.
function unrecordStageScores(room, stage, stageScores, created) {
  if (!room.seasonId) return;
  const teams = loadTeams();
  Object.entries(stageScores).forEach(([teamId, score]) => {
    const seasons = teams[teamId] && teams[teamId].seasons;
    const seasonGames = seasons && seasons[room.seasonId];
    const gameStages = seasonGames && seasonGames[room.gameId];
    if (!gameStages || !(stage.id in gameStages)) return;
    gameStages[stage.id] -= score;
    console.log(
      `[history] "${stage.name}" (${stage.id}): ${teams[teamId].name} ${signed(-score)} (undone)`
    );
    if (!created.includes(teamId) || gameStages[stage.id] !== 0) return;
    delete gameStages[stage.id];
    if (!Object.keys(gameStages).length) {
      delete seasonGames[room.gameId];
      forgetPlayedAt(teams[teamId], room.seasonId, room.gameId);
    }
    if (!Object.keys(seasonGames).length) delete seasons[room.seasonId];
  });
  saveTeams(teams);
}

// Takes the time a game was played off a team's history (see
// recordStageScores) once the game is no longer in it, leaving nothing empty.
function forgetPlayedAt(team, seasonId, gameId) {
  const bySeason = team.playedAt;
  if (!bySeason || !bySeason[seasonId]) return;
  delete bySeason[seasonId][gameId];
  if (!Object.keys(bySeason[seasonId]).length) delete bySeason[seasonId];
  if (!Object.keys(bySeason).length) delete team.playedAt;
}

// The current stage's points — every team that joined the room, not just
// ones with a non-zero score, or a team that played but answered everything
// wrong (0 points) never shows up in its own history — written into the
// teams' history and ranked for its results. Kept with the room, along with
// the totals before the stage, so they can be taken off again exactly (see
// unrecordStage): going back to the stage's answers, or changing a team's
// points on its results.
function recordStage(room) {
  const stageScores = {};
  room.joinedTeams.forEach((teamId) => {
    stageScores[teamId] =
      (room.scores[teamId] || 0) - (room.priorScores[teamId] || 0);
  });
  room.stageRecord = {
    scores: stageScores,
    created: recordStageScores(room, currentStage(room), stageScores),
    priorScores: room.priorScores
  };
  room.priorScores = { ...room.scores };
  room.leaderboard = buildLeaderboard(room, stageScores);
}

function unrecordStage(room) {
  const record = room.stageRecord;
  if (!record) return;
  unrecordStageScores(room, currentStage(room), record.scores, record.created);
  room.priorScores = record.priorScores;
  room.stageRecord = null;
}

// The stage's results, as every screen gets them.
function stageLeaderboardPayload(room) {
  return {
    rows: room.leaderboard,
    final: false,
    stageName: currentStage(room).name
  };
}

// The names of the games and stages a team's history points at, kept with
// the team — gameNames { gameId: name }, stageNames { gameId: { stageId:
// name } } — since the history itself holds only ids: once a game (or one
// of its stages) is deleted, these are all that's left to show. Taken from
// games.json while the game is there, so they follow renames. Returns
// whether anything changed.
function rememberHistoryNames(team) {
  let changed = false;
  Object.values(team.seasons || {}).forEach((gamesForSeason) => {
    Object.entries(gamesForSeason).forEach(([gameId, stageScores]) => {
      const game = games[gameId];
      if (!game) return;
      team.gameNames = team.gameNames || {};
      if (team.gameNames[gameId] !== game.name) {
        team.gameNames[gameId] = game.name;
        changed = true;
      }
      Object.keys(stageScores).forEach((stageKey) => {
        const stage = game.stages.find((st) => st.id === stageKey);
        if (!stage) return;
        team.stageNames = team.stageNames || {};
        const names = (team.stageNames[gameId] = team.stageNames[gameId] || {});
        if (names[stageKey] !== stage.name) {
          names[stageKey] = stage.name;
          changed = true;
        }
      });
    });
  });
  return changed;
}

// The same for every team — at startup (history recorded before names were
// kept), and before a game is deleted or saved (a stage may be removed).
function rememberAllHistoryNames() {
  const teams = loadTeams();
  let changed = false;
  Object.values(teams).forEach((t) => {
    if (rememberHistoryNames(t)) changed = true;
  });
  if (changed) saveTeams(teams);
}

// History stores only stage ids; the name comes from games.json, or — the
// stage (or its whole game) since deleted — the one kept with the team (see
// rememberHistoryNames). Falls back to the key itself when neither has it
// (an old entry that was keyed by name).
function stageDisplayName(gameId, stageKey, team) {
  const game = games[gameId];
  const stage = game && game.stages.find((s) => s.id === stageKey);
  if (stage) return stage.name;
  const kept = team && team.stageNames && team.stageNames[gameId];
  return (kept && kept[stageKey]) || stageKey;
}

// A game's name for the history: from games.json, or the one kept with the
// team once it's deleted, or just its id.
function gameDisplayName(gameId, team) {
  if (games[gameId]) return games[gameId].name;
  return (team && team.gameNames && team.gameNames[gameId]) || gameId;
}

// Each team's total across every game and stage recorded under a season
// (see recordStageScores), ranked for the end-of-game season standings.
// Only teams that have played in the season — a team in this room that has
// nothing recorded under it isn't listed.
function buildSeasonLeaderboard(room) {
  const seasonId = room.seasonId;
  const teams = loadTeams();
  return Object.entries(teams)
    .filter(([, t]) => t.seasons && t.seasons[seasonId])
    .map(([teamId, t]) => ({
      teamId,
      name: t.name,
      score: Object.values(t.seasons[seasonId]).reduce(
        (sum, stages) =>
          sum + Object.values(stages).reduce((s, score) => s + score, 0),
        0
      )
    }))
    .sort((a, b) => b.score - a.score);
}

// A team's penalty points for a season — kept apart from its scores (in
// teams.json under penalties -> season id) and never taken off them.
function seasonPenalty(team, seasonId) {
  return (team && team.penalties && team.penalties[seasonId]) || 0;
}

// Every team with penalty points this season, most first. Teams in this room
// always show up, even with none (0).
function buildPenaltyLeaderboard(room) {
  const seasonId = room.seasonId;
  const teams = loadTeams();
  return Object.entries(teams)
    .filter(
      ([teamId, t]) =>
        seasonPenalty(t, seasonId) > 0 || room.joinedTeams.has(teamId)
    )
    .map(([teamId, t]) => ({
      teamId,
      name: t.name,
      score: seasonPenalty(t, seasonId)
    }))
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name, 'lt'));
}

// What the finished screen shows: this game's totals, or — once the host
// toggles to them — the whole active season's standings or penalty points.
function finalLeaderboardPayload(room) {
  if (room.leaderboardView === 'season')
    return {
      rows: buildSeasonLeaderboard(room),
      final: true,
      seasonId: room.seasonId
    };
  if (room.leaderboardView === 'penalties')
    return {
      rows: buildPenaltyLeaderboard(room),
      final: true,
      seasonId: room.seasonId,
      penalties: true
    };
  return { rows: room.leaderboard, final: true };
}

// Lenient comparison for typed answers: case, Lithuanian diacritics,
// punctuation and extra spaces don't matter ("Vilnius!" == " vilnius").
function normalizeTypedAnswer(text) {
  return String(text)
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

// A room's copy of a question. Anything typed in is checked against answers
// kept only here, server-side — a typed-answer question gets no options, a
// chain sends only its clues (to the view screen) — so nothing about an
// answer ever reaches a player or view screen. A yes/no question's Taip / Ne
// keep their order; only a choice question's options are shuffled.
function createHistoryEntry(q) {
  const type = questionType(q);
  let options = [];
  if (type === 'choice')
    options = shuffle(q.options).map((o) =>
      // text dropped here too, for games saved before picture options
      // lost theirs (see normalizeGamePayload) — this is what the view
      // screen gets
      o.img ? { id: o.id, text: '', img: resolveMediaSrc(o.img) } : o
    );
  else if (type === 'yesno') options = YES_NO_OPTIONS.map((o) => ({ ...o }));
  return {
    type,
    options,
    textAnswer: type === 'text',
    // Typed-answer: every answer to type (one, or several to list), whether
    // they have to be in that order, and whether each right one is worth a
    // point (otherwise only all of them right are, together). Hints: its
    // one answer.
    correctTexts: type === 'text' ? q.options.map((o) => o.text) : null,
    answerCount: type === 'text' ? q.options.length : 0,
    ordered: type === 'text' && !!q.ordered,
    pointEach: type === 'text' && q.options.length > 1 && !!q.pointEach,
    correctText: type === 'hints' ? q.answer : null,
    answer: q.answer,
    clues: type === 'chain' ? q.links.map((l) => l.clue) : null,
    clueImgs:
      type === 'chain' ? q.links.map((l) => resolveMediaSrc(l.img)) : null,
    correctLinks: type === 'chain' ? q.links.map((l) => l.answer) : null,
    // Hints question: all its hints (only the shown ones ever leave the
    // server), how many are shown so far — the first one right away, the
    // rest one by one as the host reveals them; kept here, so stepping back
    // to the question later shows them all again — and per team, the points
    // its answer was locked in for (see hintPoints) — and the teams that
    // pressed "Galime judėti toliau" (see the 'ready' handler).
    hints: type === 'hints' ? q.hints.slice() : null,
    // Each hint's picture (null for a text one), or null with none.
    hintImgs:
      type === 'hints' && q.hintImgs ? q.hintImgs.map(resolveMediaSrc) : null,
    revealedHints: type === 'hints' ? 1 : 0,
    locks: {},
    ready: {},
    bonusQuestion: q.bonus ? q.bonus.question || '' : null,
    bonusAnswer: q.bonus ? q.bonus.answer : null,
    // A hidden picture never goes out with the question — the host's
    // fullscreen button (from the stored question) is the only way it's shown.
    img: q.imgHidden || q.imgFirst ? null : resolveMediaSrc(q.img),
    // A picture shown first: only it on the view screen until the host's
    // "next" shows the question (see /next), which hides it as above — or
    // the host leaves it (see navigateTo); kept here, so coming back to the
    // question later shows the question.
    pictureOnly: !!(q.img && q.imgFirst),
    audio: q.audio || null,
    audioStart: q.audioStart || null,
    audioEnd: q.audioEnd || null,
    // Per team: the option id, the typed string, or (chain) an array of
    // typed strings, one per clue.
    selections: {},
    bonusSelections: {},
    // Typed-answer and chain only: the host's manual correct/incorrect call
    // per team (from the stage-answers review), overriding the automatic
    // match — on a point-each question, an array of calls, one per typed
    // answer. bonusOverrides is the same for the extra answer.
    textOverrides: {},
    bonusOverrides: {},
    finalized: false,
    awardedPoints: {}
  };
}

// The lenient automatic match (see normalizeTypedAnswer). Blank (or
// punctuation-only) never matches.
function typedMatches(typed, correct) {
  if (typeof typed !== 'string') return false;
  const normalized = normalizeTypedAnswer(typed);
  return normalized !== '' && normalized === normalizeTypedAnswer(correct);
}

// Question types answered by typing — the host can mark those by hand.
function isTypedType(type) {
  return type === 'text' || type === 'chain' || type === 'hints';
}

// A hints question is worth as many points as it has hints, if a team locks
// its answer in while only the first is shown — one less for every hint
// shown after that, down to 1 with all of them shown. An answer never
// locked in is worth 1 point too.
function hintPoints(entry) {
  return entry.hints.length - entry.revealedHints + 1;
}

// A team's locked-in hints answer can be taken back until the next hint is
// shown — while it's still worth what it was locked in for.
function lockUndoable(entry, teamId) {
  return (
    entry.type === 'hints' &&
    teamId in entry.locks &&
    entry.locks[teamId] === hintPoints(entry)
  );
}

// A hints question's progress for the view screen: the hints shown so far —
// never one not shown yet, nor how many are left. What an answer is worth
// is only told to a team once it's locked in, so it goes nowhere else.
function hintsProgress(entry) {
  if (entry.type !== 'hints') return {};
  return {
    hints: entry.hints.slice(0, entry.revealedHints),
    hintImgs: entry.hintImgs
      ? entry.hintImgs.slice(0, entry.revealedHints)
      : null
  };
}

// A typed-answer question's answers: with one, the typed string; with
// several, one typed string per answer — every answer has to be there, in
// the same order if it's an ordered one, otherwise in any order (each typed
// string standing for a different answer).
function textAnswersMatch(entry, selected) {
  if (entry.answerCount === 1)
    return typedMatches(
      Array.isArray(selected) ? selected[0] : selected,
      entry.correctTexts[0]
    );
  if (!Array.isArray(selected)) return false;
  if (entry.ordered)
    return entry.correctTexts.every((answer, i) =>
      typedMatches(selected[i], answer)
    );
  const unused = selected.slice();
  return entry.correctTexts.every((answer) => {
    const i = unused.findIndex((typed) => typedMatches(typed, answer));
    if (i < 0) return false;
    unused.splice(i, 1);
    return true;
  });
}

// A point-each question's typed answers, each right or wrong on its own —
// in order, each against the answer in its place; otherwise each against
// one of the answers no earlier typed one took.
function textAnswerMarks(entry, selected) {
  const typed = Array.from({ length: entry.answerCount }, (_, i) =>
    Array.isArray(selected) ? selected[i] : undefined
  );
  if (entry.ordered)
    return typed.map((t, i) => typedMatches(t, entry.correctTexts[i]));
  const unused = entry.correctTexts.slice();
  return typed.map((t) => {
    const i = unused.findIndex((answer) => typedMatches(t, answer));
    if (i < 0) return false;
    unused.splice(i, 1);
    return true;
  });
}

// A point-each question's typed answers, each right or wrong: the host's
// calls if they made any, otherwise the automatic match.
function mainMarks(entry, teamId) {
  const override = entry.textOverrides[teamId];
  if (Array.isArray(override))
    return Array.from({ length: entry.answerCount }, (_, i) => !!override[i]);
  if (typeof override === 'boolean')
    return Array(entry.answerCount).fill(override);
  return textAnswerMarks(entry, entry.selections[teamId]);
}

// What a team's main answer is worth: a point for each right answer on a
// point-each question, the points a hints answer was locked in for (see
// hintPoints), otherwise 1 when it's right.
function mainPoints(entry, teamId) {
  if (entry.pointEach) return mainMarks(entry, teamId).filter(Boolean).length;
  if (!isMainCorrect(entry, teamId)) return 0;
  return entry.type === 'hints' && teamId in entry.locks
    ? entry.locks[teamId]
    : 1;
}

// Whether a team's main answer counts: the right option, or — typed in —
// the host's call if they made one, otherwise the automatic match (for a
// chain, every clue's answer has to match; on a point-each question, every
// answer has to be right).
function isMainCorrect(entry, teamId) {
  const selected = entry.selections[teamId];
  if (entry.pointEach) return mainMarks(entry, teamId).every(Boolean);
  if (isTypedType(entry.type)) {
    if (teamId in entry.textOverrides) return entry.textOverrides[teamId];
    if (entry.type === 'text') return textAnswersMatch(entry, selected);
    if (entry.type === 'hints')
      return typedMatches(selected, entry.correctText);
    return (
      Array.isArray(selected) &&
      entry.correctLinks.every((answer, i) => typedMatches(selected[i], answer))
    );
  }
  return selected !== undefined && selected === entry.answer;
}

// Whether a team's extra answer is right (the host's call, else the
// automatic match) — it only earns a point on top of a right main answer.
function isBonusCorrect(entry, teamId) {
  if (entry.bonusAnswer == null) return false;
  if (teamId in entry.bonusOverrides) return entry.bonusOverrides[teamId];
  return typedMatches(entry.bonusSelections[teamId], entry.bonusAnswer);
}

// Scores whoever answered the question, using the last pick each team sent:
// 1 point for a right main answer (see isMainCorrect) — on a hints question,
// the points it was locked in for (see hintPoints), on a point-each one a
// point for each right answer (see mainPoints) — plus 1 for a right extra
// answer on top of a main answer right in full, 0 otherwise. Records what was awarded per team
// so unfinalizeEntry can reverse it exactly if the host steps back to this
// question.
function finalizeEntry(room, index) {
  const entry = room.questionHistory[index];
  if (!entry || entry.finalized) return;
  const awarded = {};

  // Teams the host marked by hand count too, typed or not (paper answers).
  const teamIds = new Set([
    ...Object.keys(entry.selections),
    ...Object.keys(entry.textOverrides),
    ...Object.keys(entry.bonusSelections),
    ...Object.keys(entry.bonusOverrides)
  ]);
  teamIds.forEach((teamId) => {
    const main = mainPoints(entry, teamId);
    if (!main) return;
    const bonus = isMainCorrect(entry, teamId) && isBonusCorrect(entry, teamId);
    const points = main + (bonus ? 1 : 0);
    awarded[teamId] = points;
    room.scores[teamId] = (room.scores[teamId] || 0) + points;
  });

  entry.awardedPoints = awarded;
  entry.finalized = true;
}

// Changes an entry's picks or the host's calls on them: an already-scored
// question is unscored first and re-scored after, so points never double up.
function updateEntry(room, index, change) {
  const entry = room.questionHistory[index];
  if (!entry.finalized) return change();
  unfinalizeEntry(room, index);
  change();
  finalizeEntry(room, index);
}

function unfinalizeEntry(room, index) {
  const entry = room.questionHistory[index];
  if (!entry || !entry.finalized) return;
  Object.entries(entry.awardedPoints).forEach(([teamId, points]) => {
    room.scores[teamId] = (room.scores[teamId] || 0) - points;
  });
  entry.awardedPoints = {};
  entry.finalized = false;
}

// The furthest question shown so far in the current stage. Players always
// get this one as their main question — even while the host has stepped back
// to an earlier one on the view screen — so teams answering at different
// paces don't get their main question swapped out from under them.
function latestShownIndex(room) {
  return room.questionHistory.length - 1;
}

// Every other question already shown in the current stage, with this team's
// pick for each — lets the player expand them and still change an answer
// until the stage ends (see the 'select' handler's index argument).
// Picture options never reach players' phones — only a letter (A, B, C…)
// matching the one the view screen draws on each picture — so a phone
// can't just feed the image to an AI. Its text (e.g. "Italija") would give
// the answer away just the same, so that's left out too. With a picture
// among the options, the view screen shows a text option by its letter
// too, so a phone gets it as "C. Italija".
function optionsForPlayer(options) {
  const lettered = options.some((o) => o.img);
  return options.map((o, i) => {
    const letter = String.fromCharCode(65 + i);
    if (o.img) return { id: o.id, label: letter };
    return { id: o.id, text: lettered ? `${letter}. ${o.text}` : o.text };
  });
}

// What a phone needs to answer a question: how to answer it (options, a
// text field, one per chain clue, an extra answer field) and this team's
// answers so far — but never the question itself, a chain's clues or the
// extra answer's question, which are only on the view screen.
function answerFieldsFor(entry, teamId) {
  return {
    type: entry.type,
    options: optionsForPlayer(entry.options),
    textAnswer: entry.textAnswer,
    answerCount: entry.answerCount,
    ordered: entry.ordered,
    linkCount: entry.clues ? entry.clues.length : 0,
    myLock: entry.locks && teamId in entry.locks ? entry.locks[teamId] : null,
    myLockUndoable: !!entry.locks && lockUndoable(entry, teamId),
    myReady: !!(entry.ready && entry.ready[teamId]),
    lastHint: entry.type === 'hints' && entry.revealedHints >= entry.hints.length,
    hasBonus: entry.bonusAnswer != null,
    mySelection: mySelectionFor(entry, teamId),
    myBonus: mySelectionFor(entry, teamId, entry.bonusSelections)
  };
}

function otherShownQuestions(room, teamId, mainIndex) {
  const out = [];
  room.questionHistory.forEach((entry, index) => {
    if (!entry || index === mainIndex) return;
    out.push({
      index,
      number: index + 1,
      ...answerFieldsFor(entry, teamId)
    });
  });
  return out;
}

// A team's current pick: the option id for a choice question, the typed
// string for a typed-answer one ('' if nothing yet), or for a chain an array
// with a typed string per clue.
function mySelectionFor(entry, teamId, selections = entry.selections) {
  const value = teamId && selections[teamId];
  const fieldCount =
    entry.type === 'chain'
      ? entry.clues.length
      : entry.type === 'text' && entry.answerCount > 1
        ? entry.answerCount
        : 0;
  if (fieldCount && selections === entry.selections)
    return Array.from({ length: fieldCount }, (_, i) =>
      Array.isArray(value) && typeof value[i] === 'string' ? value[i] : ''
    );
  return typeof value === 'string' ? value : '';
}

// A team's answer to a question, for the host's team list: how many of its
// fields are filled in (one for a pick or a single typed answer; one per
// clue, or per answer when there are several), a hints answer's locked-in
// points, whether it can still be locked in (a hints question before its
// last hint), and whether the team said it's ready to move on.
function answerStatusFor(entry, teamId) {
  const selection = mySelectionFor(entry, teamId);
  const fields = Array.isArray(selection) ? selection : [selection];
  return {
    filled: fields.filter((s) => s.trim()).length,
    total: fields.length,
    lockedPoints: teamId in entry.locks ? entry.locks[teamId] : null,
    lockable:
      entry.type === 'hints' && entry.revealedHints < entry.hints.length,
    ready: !!entry.ready[teamId],
    // The extra answer: typed in or not — null when there's none to give.
    bonusFilled:
      entry.bonusAnswer != null
        ? !!mySelectionFor(entry, teamId, entry.bonusSelections).trim()
        : null
  };
}

// How a team's main answer reads in the host's team list: the picked
// option's label, the typed string, or several typed strings (a chain's, or
// a typed-answer question's with several answers) joined the way the right
// answer is — '—' for a field left empty, '' with nothing typed at all.
function givenAnswerText(entry, teamId) {
  if (entry.type === 'choice' || entry.type === 'yesno')
    return optionLabel(entry, entry.selections[teamId]);
  const selection = mySelectionFor(entry, teamId);
  if (!Array.isArray(selection)) return selection.trim();
  const fields = selection.map((s) => s.trim());
  if (!fields.some(Boolean)) return '';
  const joiner = entry.type === 'chain' || entry.ordered ? ' → ' : ', ';
  return fields.map((s) => s || '—').join(joiner);
}

// A team's answer with several fields (a chain's, or a typed-answer
// question's with several answers), for the host's team list: each field's
// text and whether it's right on its own — the host's call on the whole
// answer counts for every field, a point-each question's calls one by one —
// and what joins them. Null with one field, or nothing typed at all.
function givenAnswerParts(entry, teamId) {
  const selection = mySelectionFor(entry, teamId);
  if (!Array.isArray(selection)) return null;
  const fields = selection.map((s) => s.trim());
  if (!fields.some(Boolean)) return null;
  const override = entry.textOverrides[teamId];
  const marks =
    entry.type === 'text'
      ? mainMarks(entry, teamId)
      : typeof override === 'boolean'
        ? fields.map(() => override)
        : fields.map((s, i) => typedMatches(s, entry.correctLinks[i]));
  return {
    joiner: entry.type === 'chain' || entry.ordered ? ' → ' : ', ',
    fields: fields.map((text, i) => ({ text, correct: !!marks[i] }))
  };
}

// Host-only, for the team list's expanded team: every question of the stage
// shown so far, its right answer and this team's — and whether that counts
// right now (the host's call on it included) — plus the same for the extra
// answer. None once the game's finished — there's no stage any more.
function teamAnswersFor(room, teamId) {
  const stage = currentStage(room);
  if (!stage) return [];
  const questions = stage.questions;
  const out = [];
  room.questionHistory.forEach((entry, index) => {
    if (!entry) return;
    const q = questions[index];
    const bonusGiven =
      entry.bonusAnswer != null
        ? mySelectionFor(entry, teamId, entry.bonusSelections).trim()
        : null;
    out.push({
      number: index + 1,
      question: questionTitle(q),
      correctAnswer: correctAnswerFor(q, entry).correctAnswer,
      given: givenAnswerText(entry, teamId),
      givenParts: givenAnswerParts(entry, teamId),
      // A point-each question's answer counts with any of it right.
      correct: entry.pointEach
        ? mainPoints(entry, teamId) > 0
        : isMainCorrect(entry, teamId),
      lockedPoints: teamId in entry.locks ? entry.locks[teamId] : null,
      // A point-each question's: how many points of how many.
      points: entry.pointEach ? mainPoints(entry, teamId) : null,
      answerCount: entry.answerCount,
      bonus:
        bonusGiven != null
          ? {
              question: entry.bonusQuestion,
              correctAnswer: entry.bonusAnswer,
              given: bonusGiven,
              correct: isBonusCorrect(entry, teamId)
            }
          : null
    });
  });
  return out;
}

// A team's "Galime judėti toliau", on or off, to every phone of that team
// in the room.
function sendReady(roomId, index, teamId, ready) {
  for (const [, socket] of io.sockets.sockets) {
    if (socket.data.roomId === roomId && socket.data.teamId === teamId)
      socket.emit('ready', { index, ready });
  }
}

// A team (player) gets the latest shown question plus all the others to
// revisit; the view screen (no teamId) gets whatever the host is on now.
function questionPayloadFor(room, teamId) {
  if (!teamId) {
    return {
      ...publicQuestion(room),
      index: room.questionIndex,
      number: room.questionIndex + 1
    };
  }
  const mainIndex = latestShownIndex(room);
  const entry = room.questionHistory[mainIndex];
  // The question itself — its text, picture, music, a chain's clues — is
  // only on the view screen; phones just get "Klausimas N", so there's
  // nothing to paste into an AI or feed to Google Lens / Shazam.
  return {
    ...answerFieldsFor(entry, teamId),
    index: mainIndex,
    number: mainIndex + 1,
    previous: otherShownQuestions(room, teamId, mainIndex)
  };
}

// Sends each connected team its own picks (rather than one broadcast for
// everyone). Players only need a fresh copy when a new question has been
// shown — stepping back and forth through already-shown questions changes
// nothing on their side, and re-rendering would just wipe a half-typed answer.
function broadcastQuestion(room, roomId, playersToo) {
  for (const [, socket] of io.sockets.sockets) {
    if (socket.data.roomId !== roomId) continue;
    if (socket.data.teamId && !playersToo) continue;
    socket.emit('question', questionPayloadFor(room, socket.data.teamId));
  }
}

// A hints question's newly revealed hint, to the view screen only — the
// hints are never on the phones, and nothing changes there.
function broadcastHints(room, roomId, index) {
  const entry = room.questionHistory[index];
  for (const [, socket] of io.sockets.sockets) {
    if (socket.data.roomId !== roomId || socket.data.teamId) continue;
    socket.emit('hints', { index, ...hintsProgress(entry) });
  }
}

// The question after the picture shown first on its own, to the view screen
// only — phones had the question from the start (they never show it).
function broadcastQuestionShown(room, roomId) {
  for (const [, socket] of io.sockets.sockets) {
    if (socket.data.roomId !== roomId || socket.data.teamId) continue;
    socket.emit('question-shown', questionPayloadFor(room, null));
  }
}

// Moves the host to targetIndex within the current stage, in either direction.
// Finalizes (scores) the question being left, and reopens the target question —
// restoring its exact shuffle and each team's prior picks, undoing its score if
// it had already been finalized — so re-visited questions can be answered again
// without double-counting points.
function navigateTo(room, roomId, targetIndex) {
  const stage = currentStage(room);
  if (targetIndex < 0 || targetIndex >= stage.questions.length) return false;

  if (room.questionIndex >= 0) {
    finalizeEntry(room, room.questionIndex);
    // A picture shown first has been seen once the host leaves it: coming
    // back brings the question, with the picture hidden.
    const left = room.questionHistory[room.questionIndex];
    if (left) left.pictureOnly = false;
  }

  const entry = room.questionHistory[targetIndex];
  if (entry) {
    if (entry.finalized) unfinalizeEntry(room, targetIndex);
  } else {
    room.questionHistory[targetIndex] = createHistoryEntry(
      stage.questions[targetIndex]
    );
  }

  room.questionIndex = targetIndex;
  broadcastQuestion(room, roomId, !entry);
  return true;
}

// Pictures and music linked from other sites are fetched without saying
// which page asked: many sites refuse a file to someone else's page (and
// a server on a hotspot's address is that), but hand it out when it isn't
// said. Nothing here needs it either.
app.use((req, res, next) => {
  res.set('Referrer-Policy', 'no-referrer');
  next();
});
app.use(express.json());
app.use(express.urlencoded({ extended: false }));
// JSZip for the game editor's .zip import (see public/game-media-zip.js).
app.get('/vendor/jszip.min.js', (req, res) =>
  res.sendFile(
    path.join(__dirname, 'node_modules', 'jszip', 'dist', 'jszip.min.js')
  )
);
// The fonts never change once added, unlike the scripts and styles below, so
// the browser keeps them for good instead of fetching them on every page. A
// changed font file needs a new name to reach browsers that have the old one.
app.use(
  '/fonts',
  express.static(path.join(__dirname, 'public', 'fonts'), {
    maxAge: '365d',
    immutable: true,
    index: false
  })
);
app.use(
  express.static(path.join(__dirname, 'public'), {
    etag: false,
    lastModified: false,
    setHeaders: (res) => res.set('Cache-Control', 'no-store')
  })
);

// Gate every host page and host/game-management API behind the terminal-
// printed HOST_CODE. /api/local-audio is deliberately excluded — view
// screens and player phones fetch music through it during actual play.
app.use((req, res, next) => {
  const isHostPage = req.path === '/host' || req.path.startsWith('/host/');
  const isHostApi =
    req.path.startsWith('/api/host/') || req.path.startsWith('/api/games');
  if (!isHostPage && !isHostApi) return next();
  if (req.path === '/host/login') return next();
  if (isHostAuthed(req)) return next();
  if (isHostApi)
    return res.status(401).json({ error: 'Reikalingas prieigos kodas' });
  res.redirect('/host/login?next=' + encodeURIComponent(req.originalUrl));
});

app.get('/host/login', (req, res) => {
  res.render('host/login', {
    title: 'Quiz - Host prisijungimas',
    error: null,
    next: req.query.next || '/host'
  });
});

app.post('/host/login', (req, res) => {
  const code = (req.body.code || '').trim();
  // Must be a same-site relative path — otherwise ?next= could redirect
  // a logged-in host anywhere (e.g. next=https://evil.example).
  const rawNext = req.body.next || '';
  const next =
    rawNext.startsWith('/') && !rawNext.startsWith('//') ? rawNext : '/host';
  if (code !== HOST_CODE) {
    return res.status(401).render('host/login', {
      title: 'Quiz - Host prisijungimas',
      error: 'Neteisingas kodas',
      next
    });
  }
  res.cookie(HOST_COOKIE, HOST_CODE, {
    httpOnly: true,
    sameSite: 'lax',
    maxAge: 12 * 60 * 60 * 1000
  });
  res.redirect(next);
});

app.post('/host/logout', (req, res) => {
  res.clearCookie(HOST_COOKIE);
  res.redirect('/host/login');
});

// A file's type by its name, from the list Express itself serves files by
// (which doesn't know .avif yet). Pictures, music and videos — a video's
// sound is what an <audio> plays — are media; anything else isn't.
const mime = express.static.mime;
mime.define({ 'image/avif': ['avif'] });
const MEDIA_TYPE_PATTERN = /^(image|audio|video)\//;

function mediaTypeOf(fileName) {
  const type = mime.lookup(fileName);
  return MEDIA_TYPE_PATTERN.test(type) ? type : null;
}

function localPathKey(filePath) {
  return path.resolve(filePath).toLowerCase();
}

// Every local file path some game points at (question/option pictures and
// question music) — the only files /api/local-audio hands out to non-hosts.
function referencedLocalPaths() {
  const out = new Set();
  const add = (value) => {
    if (value && !/^https?:[/][/]/i.test(value) && !value.startsWith('/'))
      out.add(localPathKey(value));
  };
  Object.values(games).forEach((game) => add(game.background));
  Object.values(games).forEach((game) =>
    game.stages.forEach((stage) =>
      stage.questions.forEach((q) => {
        add(q.img);
        (q.hintImgs || []).forEach(add);
        add(q.audio);
        (q.options || []).forEach((o) => add(o.img));
        (q.links || []).forEach((l) => add(l.img));
      })
    )
  );
  return out;
}

// Streams a local picture or audio file (by absolute path, e.g.
// "C:\Users\...\song.mp3") from this machine's disk over HTTP, with Range
// support so <audio> can seek/scrub. This is what makes a plain local file
// path work in a picture/audio field — the server (running on the host's own
// PC) reads the bytes; browsers can't reach a local filesystem path directly.
// resolveMediaSrc() below, and its client-side mirrors (view.js,
// game-editor-core.js), route anything but a URL/app-relative path here.
// Every phone on the hotspot can reach this, so it never serves an arbitrary
// file (e.g. .env): only picture, sound and video types, and — for anyone but the host,
// whose editor previews files before they're saved — only ones a game uses.
app.get('/api/local-audio', (req, res) => {
  const filePath = req.query.path;
  if (!filePath || typeof filePath !== 'string') return res.status(400).end();
  const contentType = mediaTypeOf(filePath);
  if (!contentType) return res.status(404).end();
  if (!isHostAuthed(req) && !referencedLocalPaths().has(localPathKey(filePath)))
    return res.status(404).end();

  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch (err) {
    return res.status(404).end();
  }
  if (!stat.isFile()) return res.status(404).end();

  res.set('Content-Type', contentType);
  res.set('Accept-Ranges', 'bytes');
  res.set('Cache-Control', 'no-store');

  const range = req.headers.range;
  if (!range) {
    res.set('Content-Length', stat.size);
    return fs.createReadStream(filePath).pipe(res);
  }

  const match = range.match(/bytes=(\d*)-(\d*)/);
  const start = match[1] ? parseInt(match[1], 10) : 0;
  const end = match[2] ? parseInt(match[2], 10) : stat.size - 1;
  res.status(206);
  res.set('Content-Range', `bytes ${start}-${end}/${stat.size}`);
  res.set('Content-Length', end - start + 1);
  fs.createReadStream(filePath, { start, end }).pipe(res);
});

// Pictures and music picked from the computer in the game editor (📁), and
// the files inside an imported .zip, are uploaded here — a browser never
// reveals a picked file's real path, so it can't just be typed in. Each
// game's files go in their own folder, data/media/<game id>/ (the editor
// sends the id as ?gameId=; a new game's is reserved when its editor page
// opens, see /host/games/new), served at /media/<game id>/<file>; uploads
// without an id land in data/media/ itself, as older ones did. Named after
// a hash of the content, so uploading the same file twice keeps one copy.
// Not host-gated: the view screen loads them during play.
const MEDIA_DIR = path.join(__dirname, 'data', 'media');
const MEDIA_MAX_BYTES = 100 * 1024 * 1024;
// What a file really is, read from its first bytes (every picture/audio
// format starts with a fixed signature) — not from its name or the type the
// browser reports, which can be missing or wrong (e.g. a JPEG saved as
// .jfif). Returns the extension it's stored under, or null if it's neither.
function detectMediaExtension(buf) {
  if (buf.length < 4) return null;
  const ascii = (start, end) => buf.toString('latin1', start, end);

  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (buf.toString('hex', 0, 8) === '89504e470d0a1a0a') return '.png';
  if (ascii(0, 4) === 'GIF8') return '.gif';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return '.webp';
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WAVE') return '.wav';
  if (ascii(0, 4) === 'OggS') return '.ogg';
  if (ascii(0, 4) === 'fLaC') return '.flac';
  if (buf.readUInt32BE(0) === 0x1a45dfa3) return '.webm';
  // MP4 family (.m4a, .mp4, AVIF, HEIC): a chain of boxes — 4-byte size,
  // 4-byte name — normally starting with ftyp, whose brands say what's
  // inside. A picture is told apart by them; anything else — music, or a
  // video, whose sound an <audio> plays — is kept as .m4a. Some older files
  // start straight with another box, with no ftyp.
  if (ascii(4, 8) === 'ftyp') {
    const boxEnd = Math.min(buf.readUInt32BE(0), buf.length);
    const brands = [ascii(8, 12)];
    for (let i = 16; i + 4 <= boxEnd; i += 4) brands.push(ascii(i, i + 4));
    if (brands.some((b) => b === 'avif' || b === 'avis')) return '.avif';
    // HEIC (iPhone photos): browsers other than Safari can't show it.
    if (brands.some((b) => /^(hei[cmsx]|hev[cmsx]|mif1|msf1)$/.test(b)))
      return null;
    return '.m4a';
  }
  if (/^(moov|mdat|free|skip|wide)$/.test(ascii(4, 8))) return '.m4a';
  if (ascii(0, 3) === 'ID3') return '.mp3';
  // No header, straight into audio frames: 11 sync bits, then the layer
  // bits tell AAC (00) from MP3 (anything else).
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) {
    return (buf[1] & 0x06) === 0 ? '.aac' : '.mp3';
  }
  // SVG is text: an <svg> tag near the top (after any <?xml ...?>/comments).
  if (/<svg[\s>]/i.test(ascii(0, 1024))) return '.svg';
  return null;
}

// A sound or video file none of the signatures above knows (e.g. .wma,
// .avi): taken by its name, or failing that by the type the browser gave
// it. Never a picture (those are all known by their first bytes), so what's
// stored this way is only ever served as sound or video.
function declaredSoundExtension(req) {
  const isSound = (type) => /^(audio|video)\//.test(type || '');
  let name = '';
  try {
    name = decodeURIComponent(req.get('X-File-Name') || '');
  } catch {}
  const nameExt = path.extname(name).toLowerCase();
  if (/^\.[a-z0-9]+$/.test(nameExt) && isSound(mime.lookup(nameExt)))
    return nameExt;
  const type = (req.get('Content-Type') || '').split(';')[0].trim().toLowerCase();
  const typeExt = isSound(type) && mime.extension(type);
  return typeExt ? `.${typeExt}` : null;
}

app.use(
  '/media',
  express.static(MEDIA_DIR, { maxAge: '365d', immutable: true, index: false })
);

// Every uploaded file a game or draft points at, as "<folder>/<file>" (or
// just "<file>" for one in data/media itself) — by its path, or by a full
// link to this server (its address copied from a thumbnail, say).
function usedMediaFiles() {
  const used = new Set();
  const json = JSON.stringify([games, drafts]);
  for (const match of json.matchAll(/(?:"|\/\/[^"/]+)\/media\/([^"?#]+)/g))
    used.add(match[1]);
  return used;
}

// Deletes the uploads in these folders (a game's id, or '' for data/media
// itself) that no game or draft points at any more — a deleted game's, a
// picture removed or replaced in the editor — and a folder left empty.
// Only folders the caller knows are settled are looked through: another
// game's editor may be open with an upload its game isn't saved with yet.
function removeUnusedMedia(folders) {
  const used = usedMediaFiles();
  for (const folder of folders) {
    const dir = folder ? path.join(MEDIA_DIR, folder) : MEDIA_DIR;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue; // no such folder: nothing was ever uploaded there
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (used.has(folder ? `${folder}/${entry.name}` : entry.name)) continue;
      try {
        fs.rmSync(path.join(dir, entry.name), { force: true });
      } catch (err) {
        console.error('Could not delete file', path.join(dir, entry.name), err.message);
      }
    }
    if (folder) {
      try {
        fs.rmdirSync(dir); // only goes if it's empty now
      } catch {}
    }
  }
}

// At startup, what was left behind before deleting a game took its files
// with it: folders of games and drafts that are gone, and data/media's own
// files nothing uses.
try {
  const orphanFolders = fs
    .readdirSync(MEDIA_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory() && GAME_ID_PATTERN.test(e.name))
    .map((e) => e.name)
    .filter((id) => !games[id] && !drafts[id]);
  removeUnusedMedia(['', ...orphanFolders]);
} catch {}

app.post(
  '/api/host/upload',
  express.raw({ type: () => true, limit: MEDIA_MAX_BYTES }),
  (req, res) => {
    if (!Buffer.isBuffer(req.body) || req.body.length === 0)
      return res.status(400).json({ error: 'Failas tuščias' });
    const ext = detectMediaExtension(req.body) || declaredSoundExtension(req);
    if (!ext)
      return res
        .status(400)
        .json({ error: 'Galima įkelti tik nuotraukas ir garso failus' });

    // Same shape as the ids generateId makes — and never anything that
    // could climb out of MEDIA_DIR.
    const gameId = req.query.gameId;
    const folder =
      typeof gameId === 'string' && GAME_ID_PATTERN.test(gameId)
        ? gameId
        : null;
    const dir = folder ? path.join(MEDIA_DIR, folder) : MEDIA_DIR;

    const hash = crypto.createHash('sha1').update(req.body).digest('hex');
    const fileName = hash.slice(0, 16) + ext;
    const filePath = path.join(dir, fileName);
    try {
      fs.mkdirSync(dir, { recursive: true });
      if (!fs.existsSync(filePath)) fs.writeFileSync(filePath, req.body);
    } catch (err) {
      return res.status(500).json({ error: 'Nepavyko išsaugoti failo' });
    }
    res.json({
      url: folder ? `/media/${folder}/${fileName}` : `/media/${fileName}`
    });
  }
);

// Oversized uploads (see MEDIA_MAX_BYTES) get a readable message.
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.too.large')
    return res
      .status(413)
      .json({ error: 'Failas per didelis (daugiausia 100 MB)' });
  next(err);
});

// The game editor's 📁 button can open a real Windows file dialog — and so
// fill in the file's actual path (e.g. C:Users...song.mp3), which a
// browser file picker never reveals — but the dialog pops up on the screen
// of the computer running this server. So only when the editor is opened on
// that same computer (Windows only); anywhere else the file gets uploaded.
function canUseNativeFilePicker(req) {
  if (process.platform !== 'win32') return false;
  const remote = (req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  if (remote === '127.0.0.1' || remote === '::1') return true;
  return Object.values(os.networkInterfaces()).some((addrs) =>
    (addrs || []).some((a) => a.address === remote)
  );
}

// Every file name ending of these types, from the same list as
// mediaTypeOf() — as a Windows dialog filter ("*.mp3;*.wav;...").
function dialogPatternFor(typePattern) {
  return Object.entries(mime.types)
    .filter(([, type]) => typePattern.test(type))
    .map(([ext]) => `*.${ext}`)
    .join(';');
}

const FILE_DIALOG_FILTERS = {
  image: `Nuotraukos|${dialogPatternFor(/^image\//)}`,
  audio: `Garso ir vaizdo failai|${dialogPatternFor(/^(audio|video)\//)}`
};

// Opens the Windows "Open file" dialog (topmost, so it isn't hidden behind
// the browser) and resolves with the picked path, or null if cancelled.
function showWindowsFileDialog(kind) {
  const script = [
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
    'Add-Type -AssemblyName System.Windows.Forms',
    '$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false }',
    '$dialog = New-Object System.Windows.Forms.OpenFileDialog',
    `$dialog.Filter = '${FILE_DIALOG_FILTERS[kind]}|Visi failai|*.*'`,
    "$dialog.Title = 'Pasirinkite failą'",
    "if ($dialog.ShowDialog($owner) -eq 'OK') { [Console]::Out.Write($dialog.FileName) }",
    '$owner.Dispose()'
  ].join('; ');
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, encoding: 'utf8', timeout: 10 * 60 * 1000 },
      (err, stdout) => (err ? reject(err) : resolve(stdout.trim() || null))
    );
  });
}

app.post('/api/host/pick-file', async (req, res) => {
  const kind = req.body && req.body.kind;
  if (!FILE_DIALOG_FILTERS[kind])
    return res.status(400).json({ error: 'Netinkamas failo tipas' });
  if (!canUseNativeFilePicker(req))
    return res
      .status(400)
      .json({
        error: 'Failo langą galima atidaryti tik serverio kompiuteryje'
      });
  try {
    res.json({ path: await showWindowsFileDialog(kind) });
  } catch (err) {
    res
      .status(500)
      .json({ error: 'Nepavyko atidaryti failo pasirinkimo lango' });
  }
});

// A picture or audio field can hold a full URL, an app-relative path
// (/media/...), or a raw local filesystem path picked in the editor — this
// turns any of those into something a browser can use as a src.
function resolveMediaSrc(value) {
  if (!value) return null;
  if (/^https?:\/\//i.test(value)) return value;
  if (value.startsWith('/')) return value;
  return `/api/local-audio?path=${encodeURIComponent(value)}`;
}

function renderHostDashboard(req, res, error) {
  // Newest first: games.json keeps games in the order they were created
  // (saving an edit doesn't move one), so that order reversed.
  const gameList = Object.keys(games)
    .map((id) => ({
      id,
      name: games[id].name
    }))
    .reverse();
  const roomList = Object.keys(rooms).map((id) => ({
    id,
    name: rooms[id].name
  }));
  res.render('host/dashboard', {
    title: 'Quiz - Host',
    gameList,
    roomList,
    activeSeason: loadSettings().activeSeason || null,
    error: error || null
  });
}

function renderHostRoom(req, res, roomId) {
  const room = rooms[roomId];
  const game = games[room.gameId];
  const stage = currentStage(room);
  const isLastStage = room.stageIndex === game.stages.length - 1;

  if (room.phase === 'game-rules') {
    return res.render('host/game-rules', {
      title: 'Quiz - Host',
      roomId,
      roomName: room.name,
      rules: game.rules || []
    });
  }

  if (room.phase === 'game-intro') {
    return res.render('host/game-intro', {
      title: 'Quiz - Host',
      roomId,
      roomName: room.name,
      hasRules: !!(game.rules && game.rules.length)
    });
  }

  if (room.phase === 'stage-intro') {
    return res.render('host/stage-intro', {
      title: 'Quiz - Host',
      roomId,
      roomName: room.name,
      stageName: stage.name,
      stageTopic: stage.topic || '',
      stageDescription: stage.description || '',
      stageNumber: room.stageIndex + 1,
      stageCount: game.stages.length
    });
  }

  if (room.phase === 'stage-answers') {
    return res.render('host/stage-answers', {
      title: 'Quiz - Host',
      roomId,
      roomName: room.name,
      review: room.stageReview,
      typedAnswers: answersForReview(room)
    });
  }

  if (room.phase === 'stage-results') {
    return res.render('host/stage-results', {
      title: 'Quiz - Host',
      roomId,
      roomName: room.name,
      stageName: stage.name,
      stageNumber: room.stageIndex + 1,
      stageCount: game.stages.length,
      isLastStage,
      leaderboard: room.leaderboard
    });
  }

  // "Next" always goes on from the furthest question shown, even while
  // the host is back on an earlier one (see the /next endpoint).
  const hasMore = room.questionHistory.length < stage.questions.length;
  const hasPrevious = room.questionIndex > 0;
  // Back on an earlier question: one step forward again, through the ones
  // already shown ("next" would skip to a new one).
  const hasForward =
    room.questionIndex >= 0 &&
    room.questionIndex < room.questionHistory.length - 1;
  const currentQuestion =
    room.questionIndex >= 0 ? stage.questions[room.questionIndex] : null;
  const currentEntry =
    room.questionIndex >= 0 ? room.questionHistory[room.questionIndex] : null;
  res.render('host/room', {
    title: 'Quiz - Host',
    roomId,
    roomName: room.name,
    gameName: game.name,
    stageName: stage.name,
    stageNumber: room.stageIndex + 1,
    stageCount: game.stages.length,
    currentQuestionText: currentQuestion
      ? questionTitle(currentQuestion)
      : null,
    currentQuestionNumber: room.questionIndex + 1,
    currentQuestionAudio: currentQuestion
      ? resolveMediaSrc(currentQuestion.audio)
      : null,
    currentQuestionAudioStart: currentQuestion
      ? currentQuestion.audioStart || null
      : null,
    currentQuestionAudioEnd: currentQuestion
      ? currentQuestion.audioEnd || null
      : null,
    currentQuestionImg: currentQuestion
      ? resolveMediaSrc(currentQuestion.img)
      : null,
    // Not on the view screen until put up full screen (one shown first,
    // once the question's come).
    currentQuestionImgHidden: !!(
      currentQuestion &&
      currentQuestion.img &&
      (currentQuestion.imgHidden || currentQuestion.imgFirst)
    ),
    // Only the picture on the view screen so far — "next" shows the
    // question (and hides the picture).
    currentQuestionPictureOnly: !!(currentEntry && currentEntry.pictureOnly),
    currentQuestionType: currentQuestion ? questionType(currentQuestion) : null,
    // A typed-answer question with several answers: how many, and whether
    // they have to be in order.
    currentQuestionAnswerCount: currentEntry
      ? currentEntry.answerCount || 0
      : 0,
    currentQuestionOrdered: currentEntry ? !!currentEntry.ordered : false,
    currentQuestionPointEach: currentEntry ? !!currentEntry.pointEach : false,
    currentQuestionLinks:
      currentQuestion && currentQuestion.links
        ? currentQuestion.links.map((l) => ({
            clue: l.clue,
            img: resolveMediaSrc(l.img)
          }))
        : null,
    currentQuestionBonus: currentQuestion
      ? currentQuestion.bonus || null
      : null,
    // A hints question: all its hints (the host sees which are still to
    // come) and how many are shown — "next" reveals the next one first.
    currentQuestionHints:
      currentEntry && currentEntry.type === 'hints' ? currentEntry.hints : null,
    currentQuestionHintImgs:
      currentEntry && currentEntry.type === 'hints'
        ? currentEntry.hintImgs
        : null,
    revealedHints: currentEntry ? currentEntry.revealedHints || 0 : 0,
    // Taken from the room's history entry, not the stored question — that
    // entry holds this room's shuffled order, the one players and the view
    // screen actually see, so the fullscreen grid matches it. With a
    // picture among them, a text option is a cell of the grid too. A
    // chain's clues go in the same grid, by their numbers, and so do a hints
    // question's picture hints shown so far.
    currentQuestionOptionImages:
      currentEntry && currentEntry.options.some((o) => o.img)
        ? currentEntry.options.map((o) =>
            o.img ? { src: o.img } : { text: o.text }
          )
        : currentQuestion
          ? chainClueImages(currentQuestion.links) ||
            hintImageCells(
              currentQuestion.hintImgs,
              currentEntry ? currentEntry.revealedHints : 0
            )
          : null,
    // How many of the stage's questions have been shown — each gets a
    // number button to jump back (or forward again) to it.
    shownQuestionCount: room.questionHistory.length,
    hasMore,
    hasPrevious,
    hasForward,
    // The countdown before the stage's answers (see ANSWERS_COUNTDOWN_MS):
    // its button only while "next" would show them.
    answersStep: onStageAnswersStep(room),
    answersTimerOn: answersTimerOn(room),
    answersCountdownMs: answersCountdownLeft(room),
    answersCountdownSeconds: Math.round(ANSWERS_COUNTDOWN_MS / 1000),
    // The questions' own timers (see startStepTimer): the auto-advance
    // button only in a game that has any, with the one running now.
    gameHasTimers: games[room.gameId].stages.some((s) =>
      s.questions.some((q) => q.timer || q.imgFirstTimer)
    ),
    autoAdvance: !!room.autoAdvance,
    stepTimerMs: stepTimerLeft(room)
  });
}

function renderLeaderboard(req, res, roomId) {
  const room = rooms[roomId];
  res.render('host/leaderboard', {
    title: 'Quiz - Rezultatai',
    roomId,
    roomName: room.name,
    leaderboard: finalLeaderboardPayload(room).rows,
    seasonId: room.seasonId,
    leaderboardView: room.leaderboardView || 'game'
  });
}

// Every open room, for the lists the view screen and players pick from.
function activeRoomList() {
  return Object.keys(rooms).map((id) => ({
    id,
    name: rooms[id].name
  }));
}

function renderViewDashboard(req, res, error) {
  res.render('view/dashboard', {
    title: 'Quiz - View',
    roomList: activeRoomList(),
    error: error || null
  });
}

// Players pick their room from the same list the view screen shows, once
// their team is set (see room.js) — no code to type.
function renderPlayerJoin(res, error) {
  res.render('player/join', {
    title: 'Quiz',
    roomList: activeRoomList(),
    error: error || null
  });
}

app.get('/', (req, res) => {
  renderPlayerJoin(res);
});

app.get('/host', (req, res) => {
  renderHostDashboard(req, res);
});

// The games page's two lists: drafts (newest first) above the saved games
// (newest first too — see renderHostDashboard). A draft is whatever the
// editor had, so any part of it may be missing.
function renderGamesList(res, error) {
  const gameList = Object.entries(games)
    .map(([id, g]) => ({
      id,
      name: g.name,
      stageCount: g.stages.length,
      questionCount: g.stages.reduce((n, s) => n + s.questions.length, 0)
    }))
    .reverse();
  const draftList = Object.entries(drafts)
    .map(([id, d]) => {
      const stages = Array.isArray(d.game && d.game.stages)
        ? d.game.stages
        : [];
      return {
        id,
        name: (d.game && d.game.name) || '',
        stageCount: stages.length,
        questionCount: stages.reduce(
          (n, s) =>
            n + ((s && Array.isArray(s.questions) && s.questions.length) || 0),
          0
        ),
        updatedAt: d.updatedAt || 0
      };
    })
    .sort((a, b) => b.updatedAt - a.updatedAt);
  res.status(error ? 404 : 200).render('host/games', {
    title: 'Quiz - Žaidimai',
    gameList,
    draftList,
    defaultRules: loadDefaultRules(),
    error
  });
}

app.get('/host/games', (req, res) => {
  renderGamesList(res, null);
});

// Regroups each team's seasons -> game -> stage breakdown (see
// recordStageScores) by season: newest (highest number) season first, and in
// each one its teams ranked by that season's total, with a total per game so
// the page doesn't have to re-sum on every render.
app.get('/host/teams', (req, res) => {
  const teams = loadTeams();
  const seasonsById = {};
  let teamCount = 0;

  Object.entries(teams).forEach(([id, t]) => {
    teamCount++;
    Object.entries(t.seasons || {}).forEach(([seasonId, gamesForSeason]) => {
      const gameList = Object.entries(gamesForSeason).map(
        ([gameId, stageScores]) => {
          const stageList = Object.entries(stageScores).map(
            ([stageKey, score]) => ({
              stageKey,
              stageName: stageDisplayName(gameId, stageKey, t),
              score
            })
          );
          return {
            gameId,
            gameName: gameDisplayName(gameId, t),
            stages: stageList,
            total: stageList.reduce((sum, s) => sum + s.score, 0)
          };
        }
      );
      seasonsById[seasonId] = seasonsById[seasonId] || [];
      seasonsById[seasonId].push({
        id,
        name: t.name,
        games: gameList,
        penalty: seasonPenalty(t, seasonId),
        total: gameList.reduce((sum, g) => sum + g.total, 0)
      });
    });
  });

  const seasonList = Object.entries(seasonsById)
    .map(([seasonId, seasonTeams]) => ({
      seasonId,
      // The games played in it, in order, each one able to have a summary.
      games: seasonGameOrder(
        seasonTeams.map((st) => [st.id, teams[st.id]]),
        seasonId
      ).map((gameId) => {
        const player = seasonTeams.find((st) => st.games.some((g) => g.gameId === gameId));
        return { gameId, gameName: gameDisplayName(gameId, teams[player.id]) };
      }),
      teams: seasonTeams.sort(
        (a, b) => b.total - a.total || a.name.localeCompare(b.name, 'lt')
      )
    }))
    .sort((a, b) =>
      b.seasonId.localeCompare(a.seasonId, undefined, { numeric: true })
    );

  // Opened on arrival: the active season, or the newest if it has no history.
  const activeSeason = loadSettings().activeSeason;
  const openSeasonId = seasonList.some((s) => s.seasonId === String(activeSeason))
    ? String(activeSeason)
    : seasonList[0] && seasonList[0].seasonId;

  res.render('host/teams', {
    title: 'Quiz - Komandų istorija',
    seasonList,
    openSeasonId,
    teamCount,
    error: null
  });
});

// Places for a list already sorted best first, ties sharing one (1, 1, 3).
function rankPlaces(items, scoreOf) {
  items.forEach((item, i) => {
    item.place =
      i > 0 && scoreOf(items[i - 1]) === scoreOf(item) ? items[i - 1].place : i + 1;
  });
  return items;
}

const average = (nums) =>
  nums.length ? nums.reduce((s, n) => s + n, 0) / nums.length : 0;

// The games a season's teams played, in the order they were played: each
// team's history keeps them in the order recorded, merged so a game only
// some teams played still lands after the one before it. `played` is a list
// of [teamId, team] for the teams that have the season in their history.
function seasonGameOrder(played, seasonId) {
  const gameOrder = [];
  played.forEach(([, t]) => {
    let at = -1;
    Object.keys(t.seasons[seasonId]).forEach((gameId) => {
      const i = gameOrder.indexOf(gameId);
      if (i === -1) gameOrder.splice(++at, 0, gameId);
      else at = Math.max(at, i);
    });
  });
  return gameOrder;
}

// A season's summary (/host/teams/seasons/:seasonId/summary): its standings,
// points per game, each game's winner, and every team's own breakdown down
// to the stages, compared with the other teams'. Penalty points and team
// ids stay out — this is the page that gets printed and handed around.
// With onlyGameId, the same page for that one game (/games/:gameId/summary):
// its standings, points per stage, each stage's winner, and every team's
// stages — what only makes sense across several games (wins, the matrix of
// games) is left out, and `game` is set for the page to tell the two apart.
// null when no team has played in the season (or the game in it).
function buildSeasonSummary(seasonId, onlyGameId = null) {
  const teams = loadTeams();
  const played = Object.entries(teams).filter(
    ([, t]) =>
      own(t.seasons, seasonId) && (onlyGameId == null || own(t.seasons[seasonId], onlyGameId))
  );
  if (!played.length) return null;

  const gameOrder = onlyGameId == null ? seasonGameOrder(played, seasonId) : [onlyGameId];

  const gameList = gameOrder.map((gameId, i) => {
    const entries = played
      .filter(([, t]) => own(t.seasons[seasonId], gameId))
      .map(([teamId, t]) => ({ teamId, team: t, stages: t.seasons[seasonId][gameId] }));
    // Stages in the game's own order while it's still there, the rest (since
    // deleted from it) after, in the order recorded.
    const keys = [];
    const game = games[gameId];
    if (game) {
      game.stages.forEach((st) => {
        if (entries.some((e) => own(e.stages, st.id) != null)) keys.push(st.id);
      });
    }
    entries.forEach((e) =>
      Object.keys(e.stages).forEach((k) => {
        if (!keys.includes(k)) keys.push(k);
      })
    );
    const stages = keys.map((stageKey) => {
      const scores = entries
        .map((e) => own(e.stages, stageKey))
        .filter((n) => typeof n === 'number');
      const named = entries.find((e) => own(e.stages, stageKey) != null);
      const best = Math.max(...scores);
      return {
        stageKey,
        name: stageDisplayName(gameId, stageKey, named && named.team),
        best,
        average: average(scores),
        winners: entries
          .filter((e) => own(e.stages, stageKey) === best)
          .map((e) => e.team.name)
          .sort((a, b) => a.localeCompare(b, 'lt'))
      };
    });
    stages.forEach((st, n) => (st.number = n + 1));
    const results = rankPlaces(
      entries
        .map((e) => ({
          teamId: e.teamId,
          name: e.team.name,
          total: Object.values(e.stages).reduce((s, n) => s + n, 0)
        }))
        .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name, 'lt')),
      (r) => r.total
    );
    // When it was played: the latest time any team has for it, or null for a
    // game played before the time was kept.
    const times = entries
      .map((e) => own(own(e.team.playedAt, seasonId), gameId))
      .filter((n) => typeof n === 'number');
    return {
      gameId,
      number: i + 1,
      playedAt: times.length ? Math.max(...times) : null,
      name: gameDisplayName(gameId, entries[0].team),
      stages,
      results,
      best: results[0].total,
      average: average(results.map((r) => r.total)),
      winners: results.filter((r) => r.place === 1).map((r) => r.name)
    };
  });

  const teamList = rankPlaces(
    played
      .map(([teamId, t]) => {
        const teamGames = gameList
          .map((g) => {
            const result = g.results.find((r) => r.teamId === teamId);
            if (!result) return null;
            const stageScores = t.seasons[seasonId][g.gameId];
            return {
              game: g,
              total: result.total,
              place: result.place,
              stages: g.stages
                .filter((st) => typeof own(stageScores, st.stageKey) === 'number')
                .map((st) => ({ ...st, score: stageScores[st.stageKey] }))
            };
          })
          .filter(Boolean);
        teamGames.forEach((g) => {
          g.byStage = Object.fromEntries(g.stages.map((st) => [st.stageKey, st]));
        });
        const best = teamGames.reduce((b, g) => (!b || g.total > b.total ? g : b), null);
        return {
          teamId,
          name: t.name,
          games: teamGames,
          byGame: Object.fromEntries(teamGames.map((g) => [g.game.gameId, g])),
          total: teamGames.reduce((s, g) => s + g.total, 0),
          average: average(teamGames.map((g) => g.total)),
          wins: teamGames.filter((g) => g.place === 1).length,
          podiums: teamGames.filter((g) => g.place <= 3).length,
          bestGame: best
        };
      })
      .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name, 'lt')),
    (t) => t.total
  );

  return {
    seasonId,
    game: onlyGameId == null ? null : gameList[0],
    games: gameList,
    teams: teamList,
    stageCount: gameList.reduce((s, g) => s + g.stages.length, 0),
    maxTotal: Math.max(1, ...teamList.map((t) => t.total)),
    teamGameAverage: average(teamList.flatMap((t) => t.games.map((g) => g.total)))
  };
}

function renderSeasonSummary(res, summary, notFound) {
  if (!summary) return res.status(404).send(notFound);
  // The page is dated by the season's last game (the order is the order
  // played) — when that was, not when the page is opened. A game from before
  // the time was kept has none, so the page falls back to today's.
  const lastGame = summary.games[summary.games.length - 1];
  const now = new Date(lastGame.playedAt == null ? Date.now() : lastGame.playedAt);
  const pad = (n) => String(n).padStart(2, '0');
  res.render('host/season-summary', {
    title: summary.game
      ? `Sezonas ${summary.seasonId} - ${summary.game.name} - suvestinė`
      : `Sezonas ${summary.seasonId} - suvestinė`,
    summary,
    generatedAt: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`
  });
}

app.get('/host/teams/seasons/:seasonId/summary', (req, res) => {
  renderSeasonSummary(
    res,
    buildSeasonSummary(req.params.seasonId),
    'Šiame sezone dar nesužaista nė vieno žaidimo'
  );
});

// The same for one game of the season.
app.get('/host/teams/seasons/:seasonId/games/:gameId/summary', (req, res) => {
  renderSeasonSummary(
    res,
    buildSeasonSummary(req.params.seasonId, req.params.gameId),
    'Šiame sezone šis žaidimas dar nesužaistas'
  );
});

// Team history, with a team's pencil on: a point more or less for one stage
// of a game it played in a season (a mistake noticed after the game, say).
// Replies with the stage's new score and the game's and season's totals.
// obj[key] when obj has it as its own — never something from its prototype
// (a key from a request can be anything, "__proto__" too) — else null.
function own(obj, key) {
  return obj && Object.prototype.hasOwnProperty.call(obj, key) ? obj[key] : null;
}

app.post('/api/host/teams/:teamId/score', (req, res) => {
  const teams = loadTeams();
  const team = own(teams, req.params.teamId);
  const { seasonId, gameId, stageId, delta } = req.body || {};
  if (delta !== 1 && delta !== -1)
    return res.status(400).json({ error: 'Netinkamas pokytis' });
  const seasonGames = own(team && team.seasons, seasonId);
  const gameStages = own(seasonGames, gameId);
  if (typeof own(gameStages, stageId) !== 'number')
    return res.status(404).json({ error: 'Etapas nerastas' });
  gameStages[stageId] += delta;
  saveTeams(teams);
  console.log(
    `[history] ${team.name}: "${stageDisplayName(gameId, stageId, team)}" ${signed(delta)} = ${gameStages[stageId]} (season ${seasonId})`
  );
  const sum = (scores) => Object.values(scores).reduce((s, n) => s + n, 0);
  res.json({
    score: gameStages[stageId],
    gameTotal: sum(gameStages),
    seasonTotal: Object.values(seasonGames).reduce((s, g) => s + sum(g), 0)
  });
});

// Team history, with a team's pencil on: a game taken out of the team's
// history for a season, its points and all. The names kept for it (see
// rememberHistoryNames) go too once no other season has it, so nothing's
// left behind. Replies with the season's new total.
app.delete('/api/host/teams/:teamId/seasons/:seasonId/games/:gameId', (req, res) => {
  const { teamId, seasonId, gameId } = req.params;
  const teams = loadTeams();
  const team = own(teams, teamId);
  const seasonGames = own(team && team.seasons, seasonId);
  if (!own(seasonGames, gameId))
    return res.status(404).json({ error: 'Žaidimas nerastas' });
  const gameName = gameDisplayName(gameId, team);
  delete seasonGames[gameId];
  forgetPlayedAt(team, seasonId, gameId);
  if (!Object.keys(seasonGames).length) delete team.seasons[seasonId];
  if (!Object.keys(team.seasons).length) delete team.seasons;
  const played = Object.values(team.seasons || {}).some((g) => own(g, gameId));
  if (!played) {
    ['gameNames', 'stageNames'].forEach((names) => {
      if (!team[names]) return;
      delete team[names][gameId];
      if (!Object.keys(team[names]).length) delete team[names];
    });
  }
  saveTeams(teams);
  console.log(
    `[history] ${team.name}: removed "${gameName}" (season ${seasonId})`
  );
  const sum = (scores) => Object.values(scores).reduce((s, n) => s + n, 0);
  res.json({
    seasonTotal: Object.values(seasonGames).reduce((s, g) => s + sum(g), 0)
  });
});

app.get('/host/games/new', (req, res) => {
  res.render('host/game-editor', {
    title: 'Quiz - Naujas žaidimas',
    gameId: null,
    // Reserved now so files uploaded before the first save (📁, a .zip
    // import) already go in this game's media folder; POST /api/games
    // then saves the game under it.
    // (Not a draft's either — the draft is saved under it.)
    newGameId: generateId({ ...games, ...drafts }),
    // A new game starts with the shared rules, if there are any.
    game: loadDefaultRules().length ? { rules: loadDefaultRules() } : null,
    isDraft: false,
    defaultRules: [],
    nativeFilePicker: canUseNativeFilePicker(req)
  });
});

// A draft goes back into the same new-game editor, under the id it was
// saved with (so its uploads stay in the same media folder).
app.get('/host/drafts/:draftId/edit', (req, res) => {
  const draft = drafts[req.params.draftId];
  if (!draft) return renderGamesList(res, 'Juodraštis nerastas');
  res.render('host/game-editor', {
    title: 'Quiz - Juodraštis',
    gameId: null,
    newGameId: req.params.draftId,
    game: draft.game,
    isDraft: true,
    // For "Naudoti bendras taisykles" — a draft or a saved game only gets
    // them on request.
    defaultRules: loadDefaultRules(),
    nativeFilePicker: canUseNativeFilePicker(req)
  });
});

app.get('/host/games/:gameId/edit', (req, res) => {
  const game = games[req.params.gameId];
  if (!game) return renderGamesList(res, 'Žaidimas nerastas');
  res.render('host/game-editor', {
    title: 'Quiz - Redaguoti žaidimą',
    gameId: req.params.gameId,
    newGameId: null,
    game,
    isDraft: false,
    defaultRules: loadDefaultRules(),
    nativeFilePicker: canUseNativeFilePicker(req)
  });
});

// The game shown as the view screen would, stepped through without a room
// (public/preview.js) — the same page the GitHub Pages site has.
// The editor's preview (?editor): the same page with no game of its own —
// it's handed the one in the editor by the tab that opened it (preview.js).
app.get('/host/games/preview', (req, res) => {
  res.render('host/game-preview', { docs: false, game: null });
});

app.get('/host/games/:gameId/preview', (req, res) => {
  const game = games[req.params.gameId];
  if (!game) return renderGamesList(res, 'Žaidimas nerastas');
  res.render('host/game-preview', { docs: false, game });
});

// The game's questions with their answers and notes, as A4 pages to print
// or save as a PDF (public/game-print.js) — the same page the GitHub Pages
// site has.
app.get('/host/games/:gameId/print', (req, res) => {
  const game = games[req.params.gameId];
  if (!game) return renderGamesList(res, 'Žaidimas nerastas');
  res.render('host/game-print', { docs: false, game });
});

app.get('/host/:roomId(\\d{6})', (req, res) => {
  const roomId = req.params.roomId;
  const room = rooms[roomId];
  if (!room) return renderHostDashboard(req, res, 'Kambarys nerastas');
  // For the − / + in every page's bottom bar (_text-scale.ejs).
  res.locals.textScale = textScalePercent(room);
  // The main button's wait after a move (data-cooldown, host.js) — not in a
  // room of season 0, the one used for trying things out.
  res.locals.cooldown = !(room.seasonId != null && Number(room.seasonId) === 0);
  if (room.phase === 'finished') return renderLeaderboard(req, res, roomId);
  return renderHostRoom(req, res, roomId);
});

app.get('/view', (req, res) => {
  renderViewDashboard(req, res);
});

// QR code for the player join page, shown on the view dashboard so people
// can scan it with their phone instead of typing the hotspot IP in by hand.
app.get('/api/qr', (req, res) => {
  res.set('Content-Type', 'image/svg+xml');
  res.set('Cache-Control', 'no-store');
  QRCode.toString(joinUrl(), { type: 'svg', margin: 1 }, (err, svg) => {
    if (err) return res.status(500).end();
    res.send(svg);
  });
});

// The players' join page and the view dashboard poll this to keep their
// "Aktyvūs kambariai" list current as the host opens and closes rooms.
app.get('/api/rooms', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ rooms: activeRoomList() });
});

// The view dashboard polls this and reloads the QR when it changes, e.g.
// when the hotspot is switched on after the page was opened.
app.get('/api/join-url', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ url: joinUrl() });
});

app.get('/view/:roomId(\\d{6})', (req, res) => {
  const roomId = req.params.roomId;
  const room = rooms[roomId];
  if (!room) return renderViewDashboard(req, res, 'Kambarys nerastas');
  const game = games[room.gameId];
  res.render('view/screen', {
    title: 'Quiz - View',
    roomId,
    roomName: room.name,
    background: (game && resolveMediaSrc(game.background)) || null
  });
});

app.get('/:roomId(\\d{6})', (req, res) => {
  const roomId = req.params.roomId;
  const room = rooms[roomId];
  if (!room) return renderPlayerJoin(res.status(404), 'Kambarys nerastas');
  res.render('player/play', { title: 'Quiz', roomId, roomName: room.name });
});

app.get('/api/games/:gameId', (req, res) => {
  const game = games[req.params.gameId];
  if (!game) return res.status(404).json({ error: 'Žaidimas nerastas' });
  res.json({ id: req.params.gameId, ...game });
});

app.post('/api/games', (req, res) => {
  const result = normalizeGamePayload(req.body);
  if (result.error) return res.status(400).json({ error: result.error });
  // The id the new-game editor reserved (its uploads are already in that
  // media folder) — unless it's malformed or got taken in the meantime.
  const requested = req.body && req.body.id;
  const gameId =
    typeof requested === 'string' &&
    GAME_ID_PATTERN.test(requested) &&
    !games[requested]
      ? requested
      : generateId({ ...games, ...drafts });
  games[gameId] = result.game;
  saveGames();
  // Saved as a game now, so its draft (under the same reserved id) goes.
  if (typeof requested === 'string' && drafts[requested]) {
    delete drafts[requested];
    saveDrafts();
  }
  // Files uploaded while it was written but not kept in it (a removed or
  // replaced picture).
  removeUnusedMedia([gameId]);
  res.json({ gameId });
});

// The editor's autosave: whatever it has, stored as-is — no checks, a
// draft is allowed to be unfinished. Only the id's shape and the payload
// being an object are checked; the game itself is checked when it's saved
// as a game (POST /api/games).
app.put('/api/host/drafts/:draftId', (req, res) => {
  const draftId = req.params.draftId;
  if (!GAME_ID_PATTERN.test(draftId) || games[draftId])
    return res.status(400).json({ error: 'Netinkamas juodraščio id' });
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body))
    return res.status(400).json({ error: 'Netinkamas juodraštis' });
  drafts[draftId] = { game: req.body, updatedAt: Date.now() };
  saveDrafts();
  res.json({ ok: true });
});

// "Bendros taisyklės" on the games page, saved as they're typed.
app.put('/api/host/default-rules', (req, res) => {
  const rules = normalizeRules(req.body && req.body.rules);
  const settings = loadSettings();
  if (rules.length) settings.defaultRules = rules;
  else delete settings.defaultRules;
  saveSettings(settings);
  res.json({ ok: true });
});

app.delete('/api/host/drafts/:draftId', (req, res) => {
  const draftId = req.params.draftId;
  if (!drafts[draftId])
    return res.status(404).json({ error: 'Juodraštis nerastas' });
  delete drafts[draftId];
  saveDrafts();
  removeUnusedMedia([draftId]);
  res.json({ ok: true });
});

app.put('/api/games/:gameId', (req, res) => {
  const gameId = req.params.gameId;
  if (!games[gameId])
    return res.status(404).json({ error: 'Žaidimas nerastas' });
  const result = normalizeGamePayload(req.body);
  if (result.error) return res.status(400).json({ error: result.error });
  // A stage dropped in the editor keeps its name in the teams' history.
  rememberAllHistoryNames();
  games[gameId] = result.game;
  saveGames();
  // A picture removed or replaced in the editor takes its file with it.
  removeUnusedMedia([gameId]);
  res.json({ ok: true });
});

app.delete('/api/games/:gameId', (req, res) => {
  const gameId = req.params.gameId;
  if (!games[gameId])
    return res.status(404).json({ error: 'Žaidimas nerastas' });
  const inUse = Object.values(rooms).some((r) => r.gameId === gameId);
  if (inUse)
    return res
      .status(400)
      .json({ error: 'Žaidimas naudojamas aktyviame kambaryje' });
  // Its name (and its stages') stays in the teams' history.
  rememberAllHistoryNames();
  delete games[gameId];
  saveGames();
  // Its uploaded pictures and music go with it.
  removeUnusedMedia([gameId]);
  res.json({ ok: true });
});

app.post('/api/host/room', (req, res) => {
  const gameId = req.body.gameId;
  if (!games[gameId])
    return res.status(400).json({ error: 'Pasirink žaidimą' });

  const seasonId = loadSettings().activeSeason || null;

  const roomId = generateRoomId();
  rooms[roomId] = {
    name: games[gameId].name,
    gameId,
    seasonId,
    stageIndex: 0,
    questionIndex: -1,
    questionHistory: [],
    phase: 'game-intro',
    scores: {},
    priorScores: {},
    joinedTeams: new Set(),
    // Teams playing on paper, added by the host (see /offline-team), and
    // the points each of them scored per stage, entered by the host —
    // keyed by stage index, then team id.
    offlineTeams: new Set(),
    paperScores: {},
    // Points the host gave or took by hand (see /adjust), the same way —
    // keyed by stage index, then team id.
    adjustments: {},
    // The current stage's points once written into the teams' history (see
    // recordStage), so they can be taken off again; null until then.
    stageRecord: null,
    internetStatus: {},
    internetWarning: false,
    leaderboard: null,
    stageReview: null
  };
  res.json({ roomId });
});

// The active season, for the side panel on every host page (side-panel.js).
app.get('/api/host/season', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({ activeSeason: loadSettings().activeSeason || null });
});

function setActiveSeason(season) {
  const settings = loadSettings();
  settings.activeSeason = season;
  saveSettings(settings);
  // Only rooms created from now on get it: every room keeps the season that
  // was active when it was created (see /api/host/room), whatever its phase.
  return settings.activeSeason;
}

app.post('/api/host/season', (req, res) => {
  const season = (req.body.season || '').toString().trim() || null;
  res.json({ activeSeason: setActiveSeason(season) });
});

// The newest season the teams' history has (scores or penalty points
// recorded under it), or null with nothing recorded yet.
function newestRecordedSeason() {
  const seasonIds = new Set();
  Object.values(loadTeams()).forEach((t) => {
    Object.keys(t.seasons || {}).forEach((id) => seasonIds.add(id));
    Object.keys(t.penalties || {}).forEach((id) => seasonIds.add(id));
  });
  return (
    Array.from(seasonIds)
      .filter((id) => id && id !== 'null')
      .sort((a, b) => Number(b) - Number(a) || b.localeCompare(a))[0] || null
  );
}

// The side panel's season button: between season 0 (for trying things out —
// no wait on the main button, see res.locals.cooldown) and the newest one.
// From 0 to the newest (nothing recorded yet: left at 0); from any other
// season, or none, to 0.
app.post('/api/host/season/toggle', (req, res) => {
  const current = loadSettings().activeSeason;
  const newest = newestRecordedSeason();
  const activeSeason =
    current === '0' ? (newest ? setActiveSeason(newest) : current) : setActiveSeason('0');
  res.json({ activeSeason });
});

// Stage-answers review: the host marks a team's typed answer (part 'main' —
// a typed-answer question or a whole chain) or extra answer (part 'bonus')
// right or wrong by hand (e.g. a typo), re-scoring that question. Only
// until the host moves on — the stage's points are recorded right after.
app.post('/api/host/room/:roomId/typed-answer', (req, res) => {
  const room = rooms[req.params.roomId];
  if (!room) return res.status(404).json({ error: 'Kambarys nerastas' });
  if (room.phase !== 'stage-answers')
    return res
      .status(400)
      .json({ error: 'Vertinti galima tik rodant etapo atsakymus' });
  const { index, teamId, correct, field } = req.body || {};
  const part = (req.body && req.body.part) || 'main';
  const entry = Number.isInteger(index) && room.questionHistory[index];
  const markable =
    entry &&
    (part === 'bonus'
      ? entry.bonusAnswer != null
      : part === 'main' && isTypedType(entry.type));
  // Any team in the room — one that typed nothing (answered on paper) can
  // still be marked right.
  if (
    !markable ||
    typeof teamId !== 'string' ||
    !(
      room.joinedTeams.has(teamId) ||
      teamId in entry.selections ||
      teamId in entry.bonusSelections
    )
  )
    return res.status(400).json({ error: 'Atsakymas nerastas' });

  // A point-each question's answers are marked one at a time (field: the
  // typed answer's place).
  const oneField =
    part === 'main' &&
    entry.pointEach &&
    Number.isInteger(field) &&
    field >= 0 &&
    field < entry.answerCount;
  updateEntry(room, index, () => {
    if (oneField) {
      const marks = mainMarks(entry, teamId);
      marks[field] = !!correct;
      entry.textOverrides[teamId] = marks;
      return;
    }
    const overrides =
      part === 'bonus' ? entry.bonusOverrides : entry.textOverrides;
    overrides[teamId] = !!correct;
  });
  emitTeamStatus(req.params.roomId);
  res.json({
    correct:
      part === 'bonus'
        ? isBonusCorrect(entry, teamId)
        : oneField
          ? mainMarks(entry, teamId)[field]
          : isMainCorrect(entry, teamId),
    points: part === 'main' ? mainPoints(entry, teamId) : null
  });
});

// Host jumps straight to a question of the current stage already shown
// (its number button on the room page) — the same as stepping back/forward
// to it, picks and revealed hints and all.
// The view screen's text size, as a percentage: 100 to start, changed in
// steps of 25 by the host bar's − / +, from 25 up to 500. Only the text
// scales (see v.text() in styles/_variables.scss), so the host can make it
// readable from the back of the room without zooming the whole page — and
// without their own screen changing too, as browser zoom on the same site
// would.
const TEXT_SCALE_MIN = 25;
const TEXT_SCALE_MAX = 500;
const TEXT_SCALE_STEP = 25;

function textScalePercent(room) {
  return room.textScale || 100;
}

app.post('/api/host/room/:roomId/text-scale', (req, res) => {
  const roomId = req.params.roomId;
  const room = rooms[roomId];
  if (!room) return res.status(404).json({ error: 'Kambarys nerastas' });
  const delta = Number(req.body && req.body.delta);
  if (Math.abs(delta) !== TEXT_SCALE_STEP)
    return res.status(400).json({ error: 'Netinkamas žingsnis' });
  room.textScale = Math.min(
    TEXT_SCALE_MAX,
    Math.max(TEXT_SCALE_MIN, textScalePercent(room) + delta)
  );
  io.to(roomId).emit('text-scale', { scale: room.textScale });
  res.json({ scale: room.textScale, min: TEXT_SCALE_MIN, max: TEXT_SCALE_MAX });
});

// The stage's answers after a countdown, for the teams to finish writing:
// the bar's timer button (off at every stage's start — on only for the
// stage it was switched on in) makes "Rodyti etapo atsakymus" start it
// instead of showing them, and Shift+→ starts it straight away. It runs
// here, so the view screen and every host tab count down the same, and the
// answers go up when it's out even with no host page open. "Next" while it
// runs shows them at once; any other move, or the timer switched off,
// stops it.
const ANSWERS_COUNTDOWN_MS = 20000;

function answersTimerOn(room) {
  return room.answersTimerStage === room.stageIndex;
}

// Whether "next" would show the stage's answers now: the stage's last
// question shown, and the one on screen has nothing more of its own to
// show (its question after a picture shown first, a hint).
function onStageAnswersStep(room) {
  if (room.phase !== 'question') return false;
  const stage = currentStage(room);
  if (!stage || room.questionHistory.length < stage.questions.length) return false;
  const entry = room.questionHistory[room.questionIndex];
  if (!entry || entry.pictureOnly) return false;
  return !(entry.type === 'hints' && entry.revealedHints < entry.hints.length);
}

function answersCountdownLeft(room) {
  return room.answersCountdown
    ? Math.max(0, room.answersCountdown.endsAt - Date.now())
    : null;
}

// To the view screen (the room's channel — phones ignore it) and the host
// tabs; `moved` when the countdown itself just showed the answers.
function emitAnswersCountdown(roomId, moved) {
  const room = rooms[roomId];
  io.to(roomId)
    .to(hostWatchChannel(roomId))
    .emit('answers-countdown', {
      on: answersTimerOn(room),
      remainingMs: answersCountdownLeft(room),
      durationMs: ANSWERS_COUNTDOWN_MS,
      moved: !!moved
    });
}

function stopAnswersCountdown(room, roomId) {
  if (!room.answersCountdown) return;
  clearTimeout(room.answersCountdown.timer);
  room.answersCountdown = null;
  emitAnswersCountdown(roomId);
}

function startAnswersCountdown(room, roomId) {
  room.answersTimerStage = room.stageIndex;
  if (room.answersCountdown) return;
  const timer = setTimeout(() => {
    if (rooms[roomId] !== room || room.answersCountdown?.timer !== timer) return;
    room.answersCountdown = null;
    const moved = onStageAnswersStep(room);
    if (moved) showStageAnswers(room, roomId);
    console.log(`[room] ${roomId}: answers countdown over${moved ? ', stage answers shown' : ''}`);
    emitAnswersCountdown(roomId, moved);
    if (moved) emitTeamStatus(roomId);
  }, ANSWERS_COUNTDOWN_MS);
  room.answersCountdown = { endsAt: Date.now() + ANSWERS_COUNTDOWN_MS, timer };
  console.log(`[room] ${roomId}: answers countdown started`);
}

// Past the stage's last question: its answers, with every team's.
function showStageAnswers(room, roomId) {
  finalizeEntry(room, room.questionIndex);
  room.phase = 'stage-answers';
  room.stageReview = buildStageReview(room);
  io.to(roomId).emit('stage-answers', room.stageReview);
}

// A question's own timers, set in the editor (in seconds): a picture shown
// first hiding itself (imgFirstTimer), and the question moving on (timer) —
// a hints question's runs for each hint. One starts as its step is reached
// by moving forward ("next", or the timer before it) — never by stepping
// back to a question — and any move stops it. When it's out, the room moves
// on as "next" would (see advanceQuestion), but only with the host's
// auto-advance switched on (the bar's button — off in every new room);
// otherwise it's just gone, and the host moves on when they choose. It runs
// here, like the answers countdown, so every screen counts down the same.
function stepTimerSeconds(room) {
  if (room.phase !== 'question') return null;
  const stage = currentStage(room);
  const q = stage && stage.questions[room.questionIndex];
  const entry = room.questionHistory[room.questionIndex];
  if (!q || !entry) return null;
  return (entry.pictureOnly ? q.imgFirstTimer : q.timer) || null;
}

function stepTimerLeft(room) {
  return room.stepTimer
    ? Math.max(0, room.stepTimer.endsAt - Date.now())
    : null;
}

// To the view screen and the host tabs, as the answers countdown;
// `moved` when the timer itself just moved the room on.
function stepTimerPayload(room, moved) {
  return {
    autoAdvance: !!room.autoAdvance,
    remainingMs: stepTimerLeft(room),
    durationMs: room.stepTimer ? room.stepTimer.durationMs : null,
    moved: !!moved
  };
}

function emitStepTimer(roomId, moved) {
  io.to(roomId)
    .to(hostWatchChannel(roomId))
    .emit('step-timer', stepTimerPayload(rooms[roomId], moved));
}

function stopStepTimer(room, roomId) {
  if (!room.stepTimer) return;
  clearTimeout(room.stepTimer.timer);
  room.stepTimer = null;
  emitStepTimer(roomId);
}

function startStepTimer(room, roomId) {
  if (room.stepTimer) clearTimeout(room.stepTimer.timer);
  room.stepTimer = null;
  const seconds = stepTimerSeconds(room);
  if (!seconds) return;
  const durationMs = seconds * 1000;
  const timer = setTimeout(() => {
    if (rooms[roomId] !== room || room.stepTimer?.timer !== timer) return;
    room.stepTimer = null;
    const moved = !!room.autoAdvance && room.phase === 'question';
    if (moved) advanceQuestion(room, roomId);
    console.log(`[room] ${roomId}: question timer over${moved ? ', moved on' : ''}`);
    emitStepTimer(roomId, moved);
    if (moved) emitTeamStatus(roomId);
  }, durationMs);
  room.stepTimer = { endsAt: Date.now() + durationMs, durationMs, timer };
  emitStepTimer(roomId);
}

// The bar's auto-advance button: whether a question's timer, once out,
// moves the room on by itself (on), or is just gone (off).
app.post('/api/host/room/:roomId/auto-advance', (req, res) => {
  const roomId = req.params.roomId;
  const room = rooms[roomId];
  if (!room) return res.status(404).json({ error: 'Kambarys nerastas' });
  room.autoAdvance = req.body.on === true;
  console.log(`[room] ${roomId}: auto-advance ${room.autoAdvance ? 'on' : 'off'}`);
  emitStepTimer(roomId);
  res.json({ on: room.autoAdvance });
});

// The bar's timer button: on / off for this stage (off stops a countdown).
app.post('/api/host/room/:roomId/answers-timer', (req, res) => {
  const roomId = req.params.roomId;
  const room = rooms[roomId];
  if (!room) return res.status(404).json({ error: 'Kambarys nerastas' });
  const on = req.body.on === true;
  room.answersTimerStage = on ? room.stageIndex : null;
  if (!on) stopAnswersCountdown(room, roomId);
  emitAnswersCountdown(roomId);
  res.json({ on });
});

// Shift+→: the countdown started now (and the timer on for the stage).
app.post('/api/host/room/:roomId/answers-countdown', (req, res) => {
  const roomId = req.params.roomId;
  const room = rooms[roomId];
  if (!room) return res.status(404).json({ error: 'Kambarys nerastas' });
  if (!onStageAnswersStep(room))
    return res
      .status(400)
      .json({ error: 'Laikmatį galima paleisti tik prieš etapo atsakymus' });
  // The countdown to the answers takes over from the question's own timer.
  stopStepTimer(room, roomId);
  startAnswersCountdown(room, roomId);
  emitAnswersCountdown(roomId);
  res.json({ remainingMs: answersCountdownLeft(room) });
});

app.post('/api/host/room/:roomId/goto', (req, res) => {
  const roomId = req.params.roomId;
  const room = rooms[roomId];
  if (!room) return res.status(404).json({ error: 'Kambarys nerastas' });
  stopAnswersCountdown(room, roomId);
  if (room.phase !== 'question')
    return res
      .status(400)
      .json({ error: 'Pereiti galima tik klausimų rodymo metu' });
  if (req.body.index !== room.questionIndex) stopStepTimer(room, roomId);
  const { index } = req.body;
  if (
    !Number.isInteger(index) ||
    index < 0 ||
    index >= room.questionHistory.length ||
    !room.questionHistory[index]
  )
    return res.status(400).json({ error: 'Šis klausimas dar nerodytas' });
  if (index !== room.questionIndex) {
    navigateTo(room, roomId, index);
    emitTeamStatus(roomId);
  }
  res.json({ phase: 'question' });
});

app.post('/api/host/room/:roomId/prev', (req, res) => {
  const roomId = req.params.roomId;
  const room = rooms[roomId];
  if (!room) return res.status(404).json({ error: 'Kambarys nerastas' });
  stopAnswersCountdown(room, roomId);
  stopStepTimer(room, roomId);
  // Before the game's first questions, the opening slides can be walked
  // back through too — the first stage's title to the rules (if any) to the
  // game's name — and forward again with "next". Never back into an earlier
  // stage, though: a later stage's title has no way back.
  const game = games[room.gameId];
  const hasRules = !!(game.rules && game.rules.length);
  if (room.phase === 'game-rules') {
    room.phase = 'game-intro';
    io.to(roomId).emit('game-intro', { gameName: room.name });
    return res.json({ phase: 'game-intro' });
  }
  if (room.phase === 'stage-intro' && room.stageIndex === 0) {
    room.phase = hasRules ? 'game-rules' : 'game-intro';
    if (hasRules) io.to(roomId).emit('game-rules', { rules: game.rules });
    else io.to(roomId).emit('game-intro', { gameName: room.name });
    return res.json({ phase: room.phase });
  }
  // A stage's results back to its answers — to see again who wrote what,
  // and still mark them: its points come off the teams' history until
  // they're shown again.
  if (room.phase === 'stage-results') {
    unrecordStage(room);
    room.phase = 'stage-answers';
    io.to(roomId).emit('stage-answers', room.stageReview);
    emitTeamStatus(roomId);
    return res.json({ phase: 'stage-answers' });
  }
  if (room.phase !== 'question') {
    return res
      .status(400)
      .json({ error: 'Grįžti atgal galima tik klausimų rodymo metu' });
  }
  if (!navigateTo(room, roomId, room.questionIndex - 1)) {
    return res.status(400).json({ error: 'Tai pirmas etapo klausimas' });
  }
  emitTeamStatus(roomId);
  res.json({ phase: 'question' });
});

app.post('/api/host/room/:roomId/next', (req, res) => {
  const roomId = req.params.roomId;
  const room = rooms[roomId];
  if (!room) return res.status(404).json({ error: 'Kambarys nerastas' });
  const game = games[room.gameId];
  // A new stage (or its results) changes which paper points can be entered.
  res.on('finish', () => {
    if (rooms[roomId]) emitTeamStatus(roomId);
  });
  // The step on screen is left: its timer's done with.
  stopStepTimer(room, roomId);

  // Before the stage's answers with the timer on: the countdown first —
  // pressed again while it runs, they're shown at once.
  if (room.answersCountdown) stopAnswersCountdown(room, roomId);
  else if (answersTimerOn(room) && onStageAnswersStep(room)) {
    startAnswersCountdown(room, roomId);
    emitAnswersCountdown(roomId);
    return res.json({ phase: 'question', remainingMs: answersCountdownLeft(room) });
  }

  // The rules get their own slide after the game's name, if it has any.
  if (room.phase === 'game-intro' && game.rules && game.rules.length) {
    room.phase = 'game-rules';
    io.to(roomId).emit('game-rules', { rules: game.rules });
    return res.json({ phase: 'game-rules' });
  }

  if (room.phase === 'game-intro' || room.phase === 'game-rules') {
    room.phase = 'stage-intro';
    io.to(roomId).emit('stage-intro', {
      stageName: currentStage(room).name,
      stageTopic: currentStage(room).topic || '',
      stageDescription: currentStage(room).description || '',
      stageNumber: room.stageIndex + 1,
      stageCount: game.stages.length
    });
    return res.json({ phase: 'stage-intro' });
  }

  if (room.phase === 'question')
    return res.json({ phase: advanceQuestion(room, roomId) });

  if (room.phase === 'stage-answers') {
    recordStage(room);
    room.phase = 'stage-results';
    io.to(roomId).emit('leaderboard', stageLeaderboardPayload(room));
    return res.json({ phase: 'stage-results' });
  }

  if (room.phase === 'stage-results') {
    // The stage's points stay in the history for good now.
    room.stageRecord = null;
    room.stageIndex++;
    room.questionIndex = -1;
    room.questionHistory = [];

    if (room.stageIndex >= game.stages.length) {
      room.phase = 'finished';
      // Every team that joined shows up, even with 0 points — same as the
      // per-stage leaderboards.
      const finalScores = {};
      room.joinedTeams.forEach((teamId) => {
        finalScores[teamId] = 0;
      });
      Object.assign(finalScores, room.scores);
      room.leaderboard = buildLeaderboard(room, finalScores);
      room.leaderboardView = 'game';
      io.to(roomId).emit('leaderboard', finalLeaderboardPayload(room));
      return res.json({ phase: 'finished' });
    }

    room.phase = 'stage-intro';
    io.to(roomId).emit('stage-intro', {
      stageName: currentStage(room).name,
      stageTopic: currentStage(room).topic || '',
      stageDescription: currentStage(room).description || '',
      stageNumber: room.stageIndex + 1,
      stageCount: game.stages.length
    });
    return res.json({ phase: 'stage-intro' });
  }

  if (room.phase === 'stage-intro') {
    room.phase = 'question';
    navigateTo(room, roomId, 0);
    startStepTimer(room, roomId);
    return res.json({ phase: 'question' });
  }

  res.status(400).json({ error: 'Žaidimas jau baigtas' });
});

// "Next" while a question is up (the host's, or a timer's — see
// startStepTimer): the question after a picture shown first, a hints
// question's next hint, a new question — after the furthest one shown, even
// while the host is back on an earlier one — or, past the stage's last, its
// answers. Starts the new step's timer, if it has one. Returns the phase.
function advanceQuestion(room, roomId) {
  const entry = room.questionHistory[room.questionIndex];
  if (entry && entry.pictureOnly) {
    entry.pictureOnly = false;
    broadcastQuestionShown(room, roomId);
  } else if (
    entry &&
    entry.type === 'hints' &&
    entry.revealedHints < entry.hints.length
  ) {
    entry.revealedHints++;
    broadcastHints(room, roomId, room.questionIndex);
    // A new hint: every team says again whether it's ready for the next one.
    Object.keys(entry.ready).forEach((teamId) => {
      delete entry.ready[teamId];
      sendReady(roomId, room.questionIndex, teamId, false);
    });
    // A locked-in answer can't be taken back any more (see lockUndoable),
    // and with the last one shown, locking in is worth no more than not
    // doing it (see hintPoints), so the phones drop their lock button.
    const last = entry.revealedHints === entry.hints.length;
    for (const [, socket] of io.sockets.sockets) {
      if (socket.data.roomId === roomId && socket.data.teamId)
        socket.emit('hint-shown', { index: room.questionIndex, last });
    }
    emitTeamStatus(roomId);
  } else if (!navigateTo(room, roomId, room.questionHistory.length)) {
    showStageAnswers(room, roomId);
    return 'stage-answers';
  }
  startStepTimer(room, roomId);
  return 'question';
}

// The "turn off mobile data" overlay on players' phones — off by default,
// switched off/on by the host at any point (e.g. while testing with phones
// that have no way to go offline). Phones keep checking and reporting
// either way, so the host's team list still shows who's online.
app.post('/api/host/room/:roomId/internet-warning-toggle', (req, res) => {
  const roomId = req.params.roomId;
  const room = rooms[roomId];
  if (!room) return res.status(404).json({ error: 'Kambarys nerastas' });
  room.internetWarning = !room.internetWarning;
  io.to(roomId).emit('internet-warning', { enabled: room.internetWarning });
  io.to(hostWatchChannel(roomId)).emit('internet-warning', {
    enabled: room.internetWarning
  });
  res.json({ enabled: room.internetWarning });
});

// Finished screen: flips every screen between this game's totals and the
// active season's standings ('season') or penalty points ('penalties').
app.post('/api/host/room/:roomId/leaderboard-view', (req, res) => {
  const roomId = req.params.roomId;
  const room = rooms[roomId];
  if (!room) return res.status(404).json({ error: 'Kambarys nerastas' });
  const view = req.body.view;
  if (!['game', 'season', 'penalties'].includes(view))
    return res.status(400).json({ error: 'Nežinomas rodinys' });
  if (room.phase !== 'finished' || (view !== 'game' && !room.seasonId))
    return res.status(400).json({ error: 'Sezono taškų parodyti negalima' });
  room.leaderboardView = view;
  io.to(roomId).emit('leaderboard', finalLeaderboardPayload(room));
  res.json({ view });
});

// Host's − / + beside a team in the team status list: one penalty point
// more or less for the room's season (never below 0).
app.post('/api/host/room/:roomId/penalty', (req, res) => {
  const roomId = req.params.roomId;
  const room = rooms[roomId];
  if (!room) return res.status(404).json({ error: 'Kambarys nerastas' });
  if (!room.seasonId)
    return res.status(400).json({ error: 'Kambarys be sezono' });
  const { teamId, delta } = req.body;
  if (delta !== 1 && delta !== -1)
    return res.status(400).json({ error: 'Netinkamas pokytis' });
  const teams = loadTeams();
  const team = teams[teamId];
  if (!team || !room.joinedTeams.has(teamId))
    return res.status(404).json({ error: 'Komanda nerasta' });
  const penalty = Math.max(0, seasonPenalty(team, room.seasonId) + delta);
  team.penalties = team.penalties || {};
  team.penalties[room.seasonId] = penalty;
  saveTeams(teams);
  console.log(
    `[penalties] ${team.name}: ${penalty} (season ${room.seasonId})`
  );
  emitTeamStatus(roomId);
  if (room.phase === 'finished' && room.leaderboardView === 'penalties')
    io.to(roomId).emit('leaderboard', finalLeaderboardPayload(room));
  res.json({ penalty });
});

// Whether a paper team's stage points can still be changed: only for a
// stage not yet recorded — up to its answers; once its results are shown,
// they're in the team's history.
function paperPointsEditable(room) {
  return ['stage-intro', 'question', 'stage-answers'].includes(room.phase);
}

// Host adds a team playing on paper: one already registered (teamId) or a
// new one by name (reusing a registered team with that name, if any). It
// joins the room like any other team — in the standings, penalties and
// history — just without a phone.
app.post('/api/host/room/:roomId/offline-team', (req, res) => {
  const roomId = req.params.roomId;
  const room = rooms[roomId];
  if (!room) return res.status(404).json({ error: 'Kambarys nerastas' });
  if (room.phase === 'finished')
    return res.status(400).json({ error: 'Žaidimas jau baigtas' });
  const teams = loadTeams();
  let teamId = typeof req.body.teamId === 'string' ? req.body.teamId : '';
  const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
  if (teamId) {
    if (!teams[teamId])
      return res.status(404).json({ error: 'Komanda nerasta' });
  } else {
    if (!name)
      return res.status(400).json({ error: 'Įvesk komandos pavadinimą' });
    const existing = Object.entries(teams).find(
      ([, t]) => t.name.toLowerCase() === name.toLowerCase()
    );
    if (existing) teamId = existing[0];
    else {
      teamId = generateId(teams);
      teams[teamId] = { name: name.slice(0, 60) };
      saveTeams(teams);
    }
  }
  if (room.joinedTeams.has(teamId))
    return res.status(400).json({ error: 'Ši komanda jau žaidžia' });
  room.joinedTeams.add(teamId);
  room.offlineTeams.add(teamId);
  emitTeamStatus(roomId);
  // The team is logged in on a phone sitting on the join page (not in a
  // room): that phone is sent into this one, and joining turns the team
  // from a paper one into an ordinary one (see join-room).
  const lobby = io.sockets.adapter.rooms.get(teamLobbyChannel(teamId));
  const invited = !!(lobby && lobby.size);
  if (invited) io.to(teamLobbyChannel(teamId)).emit('go-to-room', { roomId });
  res.json({ teamId, invited });
});

// Host sets the points a paper team scored in the current stage — they go
// onto its running total (replacing what was entered before), so the
// stage's results and history count them like any other points.
app.post('/api/host/room/:roomId/paper-points', (req, res) => {
  const roomId = req.params.roomId;
  const room = rooms[roomId];
  if (!room) return res.status(404).json({ error: 'Kambarys nerastas' });
  const { teamId, points } = req.body;
  if (!room.offlineTeams.has(teamId))
    return res.status(404).json({ error: 'Komanda nerasta' });
  if (!paperPointsEditable(room))
    return res.status(400).json({ error: 'Šio etapo taškai jau įrašyti' });
  if (!Number.isInteger(points) || points < 0 || points > 999)
    return res.status(400).json({ error: 'Netinkamas taškų skaičius' });
  const stagePoints = (room.paperScores[room.stageIndex] =
    room.paperScores[room.stageIndex] || {});
  room.scores[teamId] =
    (room.scores[teamId] || 0) - (stagePoints[teamId] || 0) + points;
  stagePoints[teamId] = points;
  emitTeamStatus(roomId);
  res.json({ points });
});

// Host's − / + "Taškai" beside a team in the team status list: a point more
// or less for it in the current stage (a disputed answer, say), on top of
// what it answered — counted like the stage's other points. With the
// stage's results already up, they're re-recorded with it and every screen
// gets them again (the host's page refreshes them, told so by the reply).
app.post('/api/host/room/:roomId/adjust', (req, res) => {
  const roomId = req.params.roomId;
  const room = rooms[roomId];
  if (!room) return res.status(404).json({ error: 'Kambarys nerastas' });
  const { teamId, delta } = req.body;
  if (delta !== 1 && delta !== -1)
    return res.status(400).json({ error: 'Netinkamas pokytis' });
  if (!room.joinedTeams.has(teamId))
    return res.status(404).json({ error: 'Komanda nerasta' });
  if (room.phase === 'finished')
    return res.status(400).json({ error: 'Žaidimas jau baigtas' });
  const recorded = room.phase === 'stage-results';
  if (recorded) unrecordStage(room);
  const stageAdjustments = (room.adjustments[room.stageIndex] =
    room.adjustments[room.stageIndex] || {});
  stageAdjustments[teamId] = (stageAdjustments[teamId] || 0) + delta;
  room.scores[teamId] = (room.scores[teamId] || 0) + delta;
  if (recorded) {
    recordStage(room);
    io.to(roomId).emit('leaderboard', stageLeaderboardPayload(room));
  }
  emitTeamStatus(roomId);
  res.json({ adjustment: stageAdjustments[teamId], results: recorded });
});

// Host takes a team out of the room (e.g. joined by mistake, under a wrong
// name): it's gone from the team list and the standings, and whatever it
// answered no longer counts. Its phone is sent back to the join page.
app.delete('/api/host/room/:roomId/teams/:teamId', (req, res) => {
  const roomId = req.params.roomId;
  const room = rooms[roomId];
  if (!room) return res.status(404).json({ error: 'Kambarys nerastas' });
  const teamId = req.params.teamId;
  if (!room.joinedTeams.has(teamId))
    return res.status(404).json({ error: 'Komanda nerasta' });
  room.joinedTeams.delete(teamId);
  room.offlineTeams.delete(teamId);
  delete room.internetStatus[teamId];
  delete room.scores[teamId];
  delete room.priorScores[teamId];
  if (room.stageRecord) delete room.stageRecord.priorScores[teamId];
  Object.values(room.paperScores).forEach((stage) => delete stage[teamId]);
  Object.values(room.adjustments).forEach((stage) => delete stage[teamId]);
  room.questionHistory.forEach((entry) => {
    if (!entry) return;
    [
      'selections',
      'bonusSelections',
      'textOverrides',
      'bonusOverrides',
      'locks',
      'ready',
      'awardedPoints'
    ].forEach((key) => entry[key] && delete entry[key][teamId]);
  });
  if (room.leaderboard)
    room.leaderboard = room.leaderboard.filter((row) => row.teamId !== teamId);
  for (const [, s] of io.sockets.sockets) {
    if (s.data.roomId !== roomId || s.data.teamId !== teamId) continue;
    s.emit('team-removed');
    s.leave(roomId);
    s.data.roomId = null;
    s.data.teamId = null;
  }
  emitTeamStatus(roomId);
  res.json({ ok: true });
});

app.delete('/api/host/room/:roomId', (req, res) => {
  const roomId = req.params.roomId;
  if (!rooms[roomId])
    return res.status(404).json({ error: 'Kambarys nerastas' });
  io.to(roomId).emit('room-closed');
  if (rooms[roomId].answersCountdown) clearTimeout(rooms[roomId].answersCountdown.timer);
  if (rooms[roomId].stepTimer) clearTimeout(rooms[roomId].stepTimer.timer);
  delete rooms[roomId];
  res.json({ ok: true });
});

app.post('/api/team/join', (req, res) => {
  const teams = loadTeams();
  const query = (req.body.query || '').trim();
  if (!query)
    return res.status(400).json({ error: 'Įvesk komandos pavadinimą arba ID' });

  const idKey = Object.keys(teams).find(
    (id) => id.toUpperCase() === query.toUpperCase()
  );
  if (idKey) return res.json({ id: idKey, name: teams[idKey].name });

  const nameEntry = Object.entries(teams).find(
    ([, t]) => t.name.toLowerCase() === query.toLowerCase()
  );
  if (nameEntry) return res.json({ id: nameEntry[0], name: nameEntry[1].name });

  const newId = generateId(teams);
  teams[newId] = { name: query };
  saveTeams(teams);
  res.json({ id: newId, name: query });
});

// A team renames itself (the side panel on its phone). Its history and
// scores are kept by id, so they follow; another team's name can't be taken,
// as joining by name would then find the wrong team. The hosts of the rooms
// it's in see the new name right away.
app.post('/api/team/rename', (req, res) => {
  const teams = loadTeams();
  const id = typeof req.body.id === 'string' ? req.body.id : '';
  const name = typeof req.body.name === 'string' ? req.body.name.trim().slice(0, 60) : '';
  if (!teams[id]) return res.status(404).json({ error: 'Komanda nerasta' });
  if (!name) return res.status(400).json({ error: 'Įvesk komandos pavadinimą' });
  const taken = Object.entries(teams).some(
    ([otherId, t]) => otherId !== id && t.name.toLowerCase() === name.toLowerCase()
  );
  if (taken) return res.status(400).json({ error: 'Toks pavadinimas jau užimtas' });
  const oldName = teams[id].name;
  teams[id].name = name;
  saveTeams(teams);
  console.log(`[team] ${oldName} -> ${name} (${id})`);
  Object.entries(rooms).forEach(([roomId, room]) => {
    if (room.joinedTeams.has(id)) emitTeamStatus(roomId);
  });
  res.json({ id, name });
});

// The socket.io room of a team's phones sitting on the join page (team-lobby).
function teamLobbyChannel(teamId) {
  return `team-lobby:${teamId}`;
}

// Host-only socket.io room for a game room's team status list.
function hostWatchChannel(roomId) {
  return `host-watch:${roomId}`;
}

// Every team that joined the room: whether its phone is connected right now,
// its last internet check (online, and how long ago — the host page treats
// an old check as unknown) and its penalty points this season (null when
// the room has no season, so there's nowhere to keep them) — or, for a team
// playing on paper, the points entered for it this stage — and the points
// the host gave or took this stage (see /adjust). While a question
// is up, a phone team's answer to the one the host is on (see
// answerStatusFor) and whether it's being typed right now — and its answers
// to the stage's questions shown so far (see teamAnswersFor). Plus every
// registered team not in the room, to add one playing on paper.
function teamStatusPayload(roomId) {
  const room = rooms[roomId];
  const teams = loadTeams();
  const connected = new Set();
  const typing = new Set();
  const typingBonus = new Set();
  for (const [, s] of io.sockets.sockets) {
    if (!s.connected || s.data.roomId !== roomId || !s.data.teamId) continue;
    connected.add(s.data.teamId);
    if (s.data.typingIndex === room.questionIndex)
      (s.data.typingBonus ? typingBonus : typing).add(s.data.teamId);
  }
  const entry =
    room.phase === 'question' ? room.questionHistory[room.questionIndex] : null;
  const now = Date.now();
  const list = Array.from(room.joinedTeams)
    .map((teamId) => {
      const status = room.internetStatus[teamId];
      return {
        teamId,
        name: teams[teamId] ? teams[teamId].name : teamId,
        connected: connected.has(teamId),
        online: status ? status.online : null,
        checkedAgoMs: status ? now - status.at : null,
        penalty: room.seasonId
          ? seasonPenalty(teams[teamId], room.seasonId)
          : null,
        offline: room.offlineTeams.has(teamId),
        paperPoints: (room.paperScores[room.stageIndex] || {})[teamId] || 0,
        adjustment: (room.adjustments[room.stageIndex] || {})[teamId] || 0,
        answer:
          entry && !room.offlineTeams.has(teamId)
            ? {
                ...answerStatusFor(entry, teamId),
                typing: typing.has(teamId),
                typingBonus: typingBonus.has(teamId)
              }
            : null,
        answers: room.offlineTeams.has(teamId)
          ? null
          : teamAnswersFor(room, teamId)
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name, 'lt'));
  const available = Object.entries(teams)
    .filter(([teamId]) => !room.joinedTeams.has(teamId))
    .map(([teamId, t]) => ({ teamId, name: t.name }))
    .sort((a, b) => a.name.localeCompare(b.name, 'lt'));
  // Per question of the stage shown so far (by index), the phone teams that
  // haven't put anything into its answer yet — its number button is marked
  // until they do. The extra answer isn't needed; paper teams answer on paper.
  const unanswered = {};
  if (room.phase === 'question') {
    room.questionHistory.forEach((e, index) => {
      if (!e) return;
      const names = list
        .filter((t) => !t.offline && answerStatusFor(e, t.teamId).filled === 0)
        .map((t) => t.name);
      if (names.length) unanswered[index] = names;
    });
  }
  return {
    teams: list,
    available,
    unanswered,
    paperEditable: paperPointsEditable(room),
    canAdd: room.phase !== 'finished',
    // A new stage shuts the team whose answers the host has open.
    stageIndex: room.stageIndex
  };
}

function emitTeamStatus(roomId) {
  io.to(hostWatchChannel(roomId)).emit(
    'team-status',
    teamStatusPayload(roomId)
  );
}

io.on('connection', (socket) => {
  // The join page, with a team logged in on it: reachable by the team's id
  // until it goes into a room (or logs out — teamId null).
  socket.on('team-lobby', ({ teamId } = {}) => {
    if (socket.data.lobbyTeamId) socket.leave(teamLobbyChannel(socket.data.lobbyTeamId));
    socket.data.lobbyTeamId = typeof teamId === 'string' && teamId ? teamId : null;
    if (socket.data.lobbyTeamId) socket.join(teamLobbyChannel(socket.data.lobbyTeamId));
  });

  socket.on('join-room', ({ roomId, teamId, teamName }) => {
    const room = rooms[roomId];
    if (!room) return;
    socket.join(roomId);
    socket.data.roomId = roomId;
    socket.data.teamId = teamId;
    if (teamId) {
      room.joinedTeams.add(teamId);
      // A team added to play on paper that turns up with a phone after all.
      room.offlineTeams.delete(teamId);
      // A phone can still remember a team that's no longer in teams.json
      // (e.g. the file was reset) — re-register it so its scores aren't
      // silently dropped by recordStageScores.
      const teams = loadTeams();
      if (!teams[teamId] && typeof teamName === 'string' && teamName.trim()) {
        teams[teamId] = { name: teamName.trim() };
        saveTeams(teams);
      }
    }

    if (room.phase === 'finished') {
      socket.emit('leaderboard', finalLeaderboardPayload(room));
    } else if (room.phase === 'stage-results') {
      socket.emit('leaderboard', stageLeaderboardPayload(room));
    } else if (room.phase === 'stage-answers') {
      socket.emit('stage-answers', room.stageReview);
    } else if (room.phase === 'game-intro') {
      socket.emit('game-intro', { gameName: room.name });
    } else if (room.phase === 'game-rules') {
      socket.emit('game-rules', { rules: games[room.gameId].rules });
    } else if (room.phase === 'stage-intro') {
      socket.emit('stage-intro', {
        stageName: currentStage(room).name,
        stageTopic: currentStage(room).topic || '',
        stageDescription: currentStage(room).description || '',
        stageNumber: room.stageIndex + 1,
        stageCount: games[room.gameId].stages.length
      });
    } else if (room.phase === 'question' && room.questionIndex >= 0) {
      socket.emit('question', questionPayloadFor(room, teamId));
    }
    // The view screen's text size (players' phones ignore it).
    if (!teamId) socket.emit('text-scale', { scale: textScalePercent(room) });
    // And a countdown to the stage's answers, or a question's timer,
    // already running.
    if (!teamId && room.answersCountdown)
      socket.emit('answers-countdown', {
        on: answersTimerOn(room),
        remainingMs: answersCountdownLeft(room),
        durationMs: ANSWERS_COUNTDOWN_MS
      });
    if (!teamId && room.stepTimer)
      socket.emit('step-timer', stepTimerPayload(room));
    if (teamId) {
      socket.emit('internet-warning', { enabled: room.internetWarning });
      emitTeamStatus(roomId);
    }
  });

  // Host pages subscribe to the live list of teams and whether each one's
  // phone can reach the internet. Gated on the same cookie as the host
  // pages themselves — players must never see who's flagged.
  socket.on('host-watch', (roomId) => {
    if (!rooms[roomId] || !isHostAuthed({ headers: socket.handshake.headers }))
      return;
    socket.join(hostWatchChannel(roomId));
    socket.emit('team-status', teamStatusPayload(roomId));
    socket.emit('internet-warning', { enabled: rooms[roomId].internetWarning });
    socket.emit('answers-countdown', {
      on: answersTimerOn(rooms[roomId]),
      remainingMs: answersCountdownLeft(rooms[roomId]),
      durationMs: ANSWERS_COUNTDOWN_MS
    });
    socket.emit('step-timer', stepTimerPayload(rooms[roomId]));
  });

  // Each player's phone periodically tries to reach an outside site; with
  // the hotspot run offline, reaching it means the phone has another way
  // online (mobile data).
  socket.on('internet-status', (payload) => {
    const room = rooms[socket.data.roomId];
    const teamId = socket.data.teamId;
    if (!room || !teamId) return;
    room.internetStatus[teamId] = {
      online: !!(payload && payload.online),
      at: Date.now()
    };
    // Pushed on every check (not just changes) so the host page's "last
    // checked" stays fresh — it treats a check older than 30s as unknown.
    emitTeamStatus(socket.data.roomId);
  });

  socket.on('disconnect', () => {
    if (socket.data.teamId && rooms[socket.data.roomId])
      emitTeamStatus(socket.data.roomId);
  });

  // index defaults to the live question. An earlier (already finalized)
  // question of the same stage can still be changed while the stage is
  // running — its score is reversed, the new pick stored, and re-scored.
  // The value is the picked option's id, for a typed-answer question the
  // typed string, or for a chain an array of typed strings, one per clue.
  // 'select-bonus' is the same for the extra answer's typed string.
  function answerTarget(index) {
    const room = rooms[socket.data.roomId];
    if (!room || room.phase !== 'question' || room.questionIndex < 0)
      return null;
    if (!socket.data.teamId) return null;
    const targetIndex = Number.isInteger(index) ? index : room.questionIndex;
    const entry = room.questionHistory[targetIndex];
    return entry ? { room, targetIndex, entry } : null;
  }

  socket.on('select', (value, index) => {
    const target = answerTarget(index);
    if (!target) return;
    const { room, targetIndex, entry } = target;
    const teamId = socket.data.teamId;
    let selection;
    const fieldCount =
      entry.type === 'chain'
        ? entry.clues.length
        : entry.type === 'text' && entry.answerCount > 1
          ? entry.answerCount
          : 0;
    if (fieldCount) {
      if (!Array.isArray(value)) return;
      selection = Array.from({ length: fieldCount }, (_, i) =>
        typeof value[i] === 'string' ? value[i].slice(0, 200) : ''
      );
    } else if (typeof value !== 'string') {
      return;
    } else if (entry.type === 'text' || entry.type === 'hints') {
      if (entry.type === 'hints' && teamId in entry.locks) return;
      selection = value.slice(0, 200);
    } else {
      if (!entry.options.some((o) => o.id === value)) return;
      selection = value;
    }

    const changed =
      JSON.stringify(entry.selections[teamId]) !== JSON.stringify(selection);
    updateEntry(room, targetIndex, () => {
      // A changed typed answer drops the host's earlier call on the old one.
      if (changed) delete entry.textOverrides[teamId];
      entry.selections[teamId] = selection;
    });
    // The host's team list whenever the answer changed — an earlier
    // question's too: its number button (see unanswered in
    // teamStatusPayload) and the team's answers (see teamAnswersFor).
    if (changed) emitTeamStatus(socket.data.roomId);
  });

  // Locks a hints question's typed answer in (sent along, so the last few
  // keystrokes still waiting to be sent aren't lost) for the points it's
  // worth right now — it can't be changed after that, only taken back
  // until the next hint (see 'unlock-answer'). Answers the phone with those
  // points and whether it can still be taken back, or an error.
  socket.on('lock-answer', (value, index, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const target = answerTarget(index);
    if (!target || target.entry.type !== 'hints' || typeof value !== 'string')
      return reply({ error: 'Atsakymo užrakinti nepavyko' });
    const { room, targetIndex, entry } = target;
    const teamId = socket.data.teamId;
    const locked = () => ({
      points: entry.locks[teamId],
      undoable: lockUndoable(entry, teamId)
    });
    if (teamId in entry.locks) return reply(locked());
    if (entry.revealedHints >= entry.hints.length)
      return reply({ error: 'Po paskutinės užuominos užrakinti nebereikia' });
    const selection = value.slice(0, 200).trim();
    if (!selection) return reply({ error: 'Pirma įrašyk atsakymą' });
    updateEntry(room, targetIndex, () => {
      if (entry.selections[teamId] !== selection)
        delete entry.textOverrides[teamId];
      entry.selections[teamId] = selection;
      entry.locks[teamId] = hintPoints(entry);
    });
    reply(locked());
    // A locked-in team is done with the question: no "Galime judėti
    // toliau" any more.
    if (entry.ready[teamId]) {
      delete entry.ready[teamId];
      sendReady(socket.data.roomId, targetIndex, teamId, false);
    }
    emitTeamStatus(socket.data.roomId);
  });

  // Takes a locked-in hints answer back before the next hint is shown (see
  // lockUndoable): it can be changed and locked in again. Answers the phone
  // with ok, or an error.
  socket.on('unlock-answer', (index, ack) => {
    const reply = typeof ack === 'function' ? ack : () => {};
    const target = answerTarget(index);
    if (!target || target.entry.type !== 'hints')
      return reply({ error: 'Atšaukti nepavyko' });
    const { room, targetIndex, entry } = target;
    const teamId = socket.data.teamId;
    if (!(teamId in entry.locks)) return reply({ ok: true });
    if (!lockUndoable(entry, teamId))
      return reply({ error: 'Po naujos užuominos atšaukti nebegalima' });
    updateEntry(room, targetIndex, () => {
      delete entry.locks[teamId];
    });
    reply({ ok: true });
    emitTeamStatus(socket.data.roomId);
  });

  // A hints question's "Galime judėti toliau" on a phone, or taken back:
  // the team is ready for the next hint (or question). Shown in the host's
  // team list; a new hint clears it (see the 'next' route). Not once the
  // team's answer is locked in, nor once the last hint is up.
  socket.on('ready', (index, ready) => {
    const target = answerTarget(index);
    if (!target || target.entry.type !== 'hints') return;
    const { targetIndex, entry } = target;
    const teamId = socket.data.teamId;
    if (teamId in entry.locks) return;
    if (ready && entry.revealedHints >= entry.hints.length) return;
    if (!!entry.ready[teamId] === !!ready) return;
    if (ready) entry.ready[teamId] = true;
    else delete entry.ready[teamId];
    sendReady(socket.data.roomId, targetIndex, teamId, !!ready);
    emitTeamStatus(socket.data.roomId);
  });

  // The answer field a phone is typing in (its question's index, and
  // whether it's the extra answer's), or null once it stops — "Rašo…" in
  // the host's team list.
  socket.on('typing', (index, bonus) => {
    if (!rooms[socket.data.roomId] || !socket.data.teamId) return;
    const typingIndex = Number.isInteger(index) ? index : null;
    const typingBonus = typingIndex != null && !!bonus;
    if (
      (socket.data.typingIndex ?? null) === typingIndex &&
      !!socket.data.typingBonus === typingBonus
    )
      return;
    socket.data.typingIndex = typingIndex;
    socket.data.typingBonus = typingBonus;
    emitTeamStatus(socket.data.roomId);
  });

  socket.on('select-bonus', (value, index) => {
    const target = answerTarget(index);
    if (!target || typeof value !== 'string') return;
    const { room, targetIndex, entry } = target;
    if (entry.bonusAnswer == null) return;
    const teamId = socket.data.teamId;
    const selection = value.slice(0, 200);
    const changed = entry.bonusSelections[teamId] !== selection;
    updateEntry(room, targetIndex, () => {
      if (changed) delete entry.bonusOverrides[teamId];
      entry.bonusSelections[teamId] = selection;
    });
    if (changed) emitTeamStatus(socket.data.roomId);
  });

  // The host's <audio> element is muted — it's just there so the host can see
  // and control playback (native scrubber, elapsed time, volume). Every play/
  // pause/seek/volume change it makes is relayed here as a state snapshot, and
  // the view screen's own (unmuted) <audio> element mirrors it exactly.
  socket.on('audio-state', (payload) => {
    const roomId = payload && payload.roomId;
    if (!roomId || !rooms[roomId]) return;
    io.to(roomId).emit('audio-state', {
      src: (payload.src || '').toString(),
      paused: !!payload.paused,
      time: Number(payload.time) || 0,
      volume: Math.min(1, Math.max(0, Number(payload.volume) || 0)),
      clipMode: !!payload.clipMode,
      clipStart: Number(payload.clipStart) || 0,
      clipEnd: payload.clipEnd != null ? Number(payload.clipEnd) : null
    });
  });

  // Host-triggered remote control for the view screen's fullscreen image
  // display — the view screen itself has no clickable controls of its own
  // (besides the one-time "enable sound" button), everything is driven here.
  // The host sends the actual image URL(s) along with the command rather than
  // relying on view's own DOM state, since this also has to work for a
  // question the host is reviewing on stage-answers, not just the live one.
  socket.on('fullscreen-command', (payload) => {
    const roomId = payload && payload.roomId;
    const action = payload && payload.action;
    if (!roomId || !rooms[roomId]) return;
    if (!['image', 'options', 'close'].includes(action)) return;

    // Picture URLs, never as an alt any text (a question's or an option's)
    // that could give an answer away. A grid's text cell (a text option or
    // clue among pictures, already on the view screen) has its text.
    const out = { action };
    if (action === 'image') {
      out.src = (payload.src || '').toString();
    } else if (action === 'options') {
      out.images = Array.isArray(payload.images)
        ? payload.images.slice(0, 20).map((i) => {
            const image = { src: ((i && i.src) || '').toString() };
            if (!image.src)
              image.text = ((i && i.text) || '').toString().slice(0, 500);
            // A chain clue's number (see chainClueImages) — digits only,
            // so no text can ride along.
            const label = ((i && i.label) || '').toString();
            if (/^\d{1,2}$/.test(label)) image.label = label;
            return image;
          })
        : [];
    }
    io.to(roomId).emit('fullscreen-command', out);
  });
});

// History recorded before game and stage names were kept with it gets them
// now, while those games are still there to take them from.
rememberAllHistoryNames();

// The season to start with: npm run dev plays under season 0, so trying
// things out never lands in a real season's standings; npm start goes back
// to the newest season (left as it is with nothing recorded yet). Started
// any other way (node server.js), it stays whatever it was.
const startedBy = process.env.npm_lifecycle_event;
if (['dev', 'dev:server'].includes(startedBy)) {
  console.log('Dev mode: season set to ' + setActiveSeason('0'));
} else if (startedBy === 'start') {
  const newest = newestRecordedSeason();
  if (newest)
    console.log('Season set to the newest: ' + setActiveSeason(newest));
}

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Quiz server running on http://0.0.0.0:${PORT}`);
  let announcedUrl = joinUrl();
  console.log('Players join at: ' + announcedUrl);
  if (!process.env.LAN_IP) {
    // The startup line goes stale if the hotspot is switched on (or off)
    // later, so print the new address whenever it changes.
    setInterval(() => {
      const url = joinUrl();
      if (url === announcedUrl) return;
      announcedUrl = url;
      console.log('Network changed — players join at: ' + url);
    }, 3000).unref();
    const candidates = lanAddressCandidates();
    if (candidates.length === 0) {
      console.log(
        'No network found — turn on the hotspot; the QR code picks it up automatically.'
      );
    } else {
      console.log(
        'Detected addresses (first one is used): ' +
          candidates.map((c) => `${c.address} (${c.adapter})`).join(', ')
      );
    }
  }
  console.log('Host control page: http://localhost:' + PORT + '/host');
  console.log('View screen: http://localhost:' + PORT + '/view');
  console.log('====================================');
  console.log('HOST ACCESS CODE: ' + HOST_CODE);
  console.log('====================================');

  // A bug in a socket handler (or anything else no route catches) would
  // otherwise stop the server mid-game, taking every room with it — it's
  // logged instead and the game goes on. Only once running, so a failed
  // start (the port taken) still stops it.
  process.on('uncaughtException', (err) => {
    console.error('[error]', err);
  });
  process.on('unhandledRejection', (err) => {
    console.error('[error]', err);
  });
});
