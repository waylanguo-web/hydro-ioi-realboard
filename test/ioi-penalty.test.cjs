const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { createRequire, registerHooks } = require('node:module');
const os = require('node:os');
const { dirname, join, resolve } = require('node:path');
const { after, mock, test } = require('node:test');

const hydroPackage = process.env.HYDRO_IOI_PACKAGE || dirname(require.resolve('hydrooj/package.json'));
const loadHydro = createRequire(resolve(hydroPackage, 'package.json'));
loadHydro('@hydrooj/register');
const hydroHome = mkdtempSync(join(os.tmpdir(), 'ioi-penalty-test-'));
const homedir = mock.method(os, 'homedir', () => hydroHome);
loadHydro('./src/init');
global.app.plugin(loadHydro('./src/context').ApiMixin);
const { MongoService } = loadHydro('./src/service/db');

let contestDoc;
let statusDocs = [];
const collByName = {
  document: { find: () => cursor([contestDoc]), findOneAndUpdate() {} },
  'document.status': {
    find: (query) => cursor(query.docType === 30 ? statusDocs : []),
    findOne: async (query) => statusDocs.find((status) => status.uid === query.uid),
    findOneAndUpdate() {},
  },
};
global.app.provide('db', { collection: (name) => collByName[name] || {}, ranked: MongoService.prototype.ranked });
const api = resolve(hydroPackage, 'src/plugin-api.ts');
const hooks = registerHooks({ resolve: (name, context, next) => next(name === 'hydrooj' ? api : name, context) });
const { ContestModel, ForbiddenError, ObjectId, STATUS, UserModel } = require('hydrooj');
const { apply } = require('../index.ts');
homedir.mock.restore();
after(() => {
  hooks.deregister();
  mock.restoreAll();
  rmSync(hydroHome, { recursive: true, force: true });
});

function cursor(items) {
  return {
    limit() { return this; },
    sort() { return this; },
    toArray: async () => items.filter(Boolean),
  };
}

const begin = Math.floor(Date.now() / 1000) - 3600;
const tid = new ObjectId();
function contest(overrides = {}) {
  return {
    domainId: 'test', docId: tid, _id: tid, title: 'Test IOI', pids: [1, 2],
    rule: 'ioi', ioiPenalty: true, beginAt: new Date(begin * 1000), endAt: new Date((begin + 7200) * 1000),
    ...overrides,
  };
}

let nextId = 1;
function submitted(seconds, pid, score, status = STATUS.STATUS_WRONG_ANSWER) {
  const rid = new ObjectId((begin + seconds).toString(16) + (nextId++).toString(16).padStart(16, '0'));
  return { rid, pid, score, status };
}

function team(uid, journal, overrides = {}) {
  return { uid, journal, rev: 10, ...overrides };
}

function users(_domainId, uids) {
  return Object.fromEntries(uids.map((uid) => [uid, { uname: `user${uid}`, avatar: 'url:/avatar.png', school: 'School' }]));
}

test('counts early zeroes and late retries only on problems with a positive best', () => {
  const zero = submitted(600, 1, 0, STATUS.STATUS_COMPILE_ERROR);
  const best = submitted(35 * 60 + 50, 1, 40);
  const other = submitted(2500, 2, 0);
  const tdoc = contest({ score: { 1: 125 } });
  const standing = (entries) => ContestModel.getIoiPenaltyStanding(tdoc, team(1, entries));

  assert.equal(standing([zero, other]).penalty, 0);
  assert.equal(standing([zero, best, other]).score, 50);
  assert.equal(standing([zero, best, other]).penalty, 75);
  assert.equal(standing([zero, best, other, submitted(2525, 1, 20)]).penalty, 102);
  assert.equal(standing([zero, best, other, submitted(2700, 1, 100, STATUS.STATUS_ACCEPTED)]).penalty, 85);
  assert.equal(standing([zero, best, other, submitted(2700, 1, 0, STATUS.STATUS_SYSTEM_ERROR)]).penalty, 75);
  assert.equal(standing([zero, best, { ...best, score: 0, status: STATUS.STATUS_CANCELED }]).score, 0);
  assert.equal(standing([zero, best, other, submitted(3000, 1, 0, STATUS.STATUS_WAITING)]).penalty, 75);

  const decimals = team(1, [submitted(600, 1, 0.1), submitted(601, 2, 0.2)]);
  const equivalent = team(2, [submitted(600, 1, 0.3)]);
  assert.equal(
    ContestModel.getIoiPenaltyStanding(contest(), decimals).score,
    ContestModel.getIoiPenaltyStanding(contest(), equivalent).score,
  );

  const flexible = contest({ duration: 1 });
  assert.equal(ContestModel.getIoiPenaltyStanding(flexible, team(1, [best], {
    startAt: new Date((begin + 300) * 1000),
  })).penalty, 50);
});

test('official web and export rows use the same ties and penalties as Rating', async (t) => {
  t.mock.method(UserModel, 'getListForRender', users);
  const tdoc = contest();
  const teams = [
    team(4, [submitted(37 * 60, 1, 40)]),
    team(3, [submitted(35 * 60 + 50, 1, 40)]),
    team(2, [submitted(35 * 60 + 4, 1, 40)]),
    team(9, [submitted(1, 1, 100, STATUS.STATUS_ACCEPTED)], { unrank: true }),
  ];
  const view = (isExport, lockAt, doc = tdoc) => ContestModel.RULES.ioi.scoreboard(
    { isExport, lockAt, showDisplayName: false }, (text) => text, doc,
    { 1: { title: 'A' }, 2: { title: 'B' } }, cursor(teams),
  );
  for (const isExport of [false, true]) {
    const [rows] = await view(isExport);
    assert.deepEqual(rows[0].slice(2, 4).map((cell) => cell.value), ['Total Score', 'Penalty (Minutes)']);
    assert.deepEqual(rows.slice(1).map((row) => row.slice(0, 4).map((cell) => cell.value)), [
      ['0', 'user9', '100', '0'], ['1', 'user3', '40', '55'], ['1', 'user2', '40', '55'], ['3', 'user4', '40', '57'],
    ]);
  }
  assert.deepEqual((await ContestModel.RULES.ioi.ranked(tdoc, cursor(teams))).map(([rank, row]) => [rank, row.uid]), [
    [0, 9], [1, 3], [1, 2], [3, 4],
  ]);
  const lockAt = new Date((begin + 35 * 60 + 4) * 1000);
  const [frozen] = await view(false, lockAt, contest({ lockAt }));
  assert.deepEqual(frozen.slice(1).map((row) => [row[1].value, row[2].value, row[3].value]), [
    ['user9', '100', '0'], ['user2', '40', '55'], ['user4', '0', '0'], ['user3', '0', '0'],
  ]);
  const [unlocked] = await view(true, lockAt, contest({ lockAt, unlocked: true }));
  assert.equal(unlocked[2][2].value, '40');
  const [disabled] = await view(false, undefined, contest({ ioiPenalty: false }));
  assert.equal(disabled[0][3].value, 'A');
});

test('Hydro broadcasts only finalized IOI attempts and clears the flag on rule changes', async (t) => {
  contestDoc = contest();
  const submission = submitted(600, 1, 70);
  const status = team(1, []);
  statusDocs = [status];
  const notifications = [];
  const dispose = global.app.on('bus/broadcast', (event, payload) => notifications.push([event, payload]));
  t.after(dispose);
  t.mock.method(collByName.document, 'findOneAndUpdate', async (_query, update) => {
    Object.assign(contestDoc, update.$set);
    for (const key of Object.keys(update.$unset || {})) delete contestDoc[key];
    return contestDoc;
  });
  t.mock.method(collByName['document.status'], 'findOneAndUpdate', async (_query, update) => {
    if (update.$set?.['journal.$']) status.journal = [update.$set['journal.$']];
    else Object.assign(status, update.$set);
    status.rev += update.$inc.rev;
    return { ...status };
  });

  await ContestModel.updateStatus('test', tid, 1, submission.rid, 1);
  assert.equal(notifications.length, 0);
  await ContestModel.updateStatus('test', tid, 1, submission.rid, 1, submission);
  assert.equal(notifications[0][0], 'contest/ioi-penalty-result');
  assert.equal(notifications[0][1][0].score, 70);
  assert.equal(status.journal[0].score, 70);

  await ContestModel.edit('test', tid, { ioiMedals: { gold: 0, silver: 2, bronze: 3 } });
  assert.deepEqual(contestDoc.ioiMedals, { gold: 0, silver: 2, bronze: 3 });
  await ContestModel.edit('test', tid, { title: 'Updated IOI' });
  assert.deepEqual(contestDoc.ioiMedals, { gold: 0, silver: 2, bronze: 3 });

  await ContestModel.edit('test', tid, { rule: 'acm' });
  assert.equal('ioiPenalty' in contestDoc, false);
  assert.equal('ioiMedals' in contestDoc, false);
  assert.equal(notifications.at(-1)[0], 'contest/ioi-penalty-config');
  assert.equal(notifications.at(-1)[1][0].rule, 'acm');
});

test('Realboard gates IOI and streams authoritative pending, final, frozen and rejudged rows', async (t) => {
  t.mock.method(UserModel, 'getList', users);
  let view;
  let Connection;
  apply({
    inject: (_deps, init) => init({ scoreboard: { addView: (_id, _name, _args, options) => { view = options; } } }),
    Connection: (_name, _path, handler) => { Connection = handler; },
  });
  assert.equal(view.checker.call({ tdoc: contest({ ioiPenalty: false }) }), false);
  assert.equal(view.checker.call({ tdoc: contest({ rule: 'acm', ioiPenalty: false }) }), true);
  await assert.rejects(view.display({ tdoc: contest({ ioiPenalty: false }) }), ForbiddenError);
  const page = { user: { own: () => true }, response: {}, translate: (value) => value };
  await view.display.call(page, { tdoc: contest({ ioiMedals: { gold: 1, silver: 2, bronze: 3 } }) });
  assert.deepEqual(page.response.body.payload.ioiMedals, { gold: 1, silver: 2, bronze: 3 });
  await view.display.call(page, { tdoc: contest() });
  assert.deepEqual(page.response.body.payload.ioiMedals, { gold: 0, silver: 0, bronze: 0 });

  const makeConnection = () => {
    const ws = new Connection({ HydroContext: { args: {} }, session: {} }, global.app);
    ws.user = { own: () => true, hasPerm: () => true };
    return ws;
  };
  const prepare = (ws) => ws.prepare('test', tid.toHexString());
  contestDoc = contest({ ioiPenalty: false });
  await assert.rejects(prepare(makeConnection()), ForbiddenError);

  const initial = submitted(1000, 1, 40);
  const rival = submitted(1200, 1, 40);
  statusDocs = [team(1, [initial]), team(2, [rival])];
  contestDoc = contest({ lockAt: new Date((begin + 1800) * 1000) });
  const ws = makeConnection();
  const messages = [];
  const closed = [];
  ws.send = (msg) => messages.push(msg.data);
  ws.conn = { close: (...args) => closed.push(args) };
  await prepare(ws);
  const submit = (entry, overrides = {}) => ({
    ...entry, _id: entry.rid, domainId: 'test', contest: tid, uid: 1, ...overrides,
  });
  const retry = submitted(1250, 1, 30);
  await ws.onRecordChange(submit(retry, { status: STATUS.STATUS_WAITING, score: 0 }));
  await ws.message({ type: 'ioi-sync' });
  assert.deepEqual(messages.map((item) => item.phase), ['pending']);
  assert.deepEqual([messages[0].team.score, messages[0].team.penalty, messages[0].team.rank], [40, 36, 1]);
  ws.onIoiResult(submit(retry), 11);
  ws.onIoiResult(submit(retry), 11);
  await ws.message({ type: 'ioi-sync' });
  assert.equal(messages.length, 2);
  assert.deepEqual([messages[1].score, messages[1].verdict, messages[1].team.rank], [30, 'WA', 2]);
  assert.equal(messages[1].team.penalty, 60);

  const hidden = submitted(1900, 1, 100, STATUS.STATUS_ACCEPTED);
  ws.onIoiResult(submit(hidden), 12);
  ws.onIoiResult(submit(initial, { status: STATUS.STATUS_CANCELED, score: 0 }), 13);
  ws.onIoiResult(submit(initial), 12);
  await ws.message({ type: 'ioi-sync' });
  assert.equal(messages.length, 4);
  assert.equal(messages[2].phase, 'frozen');
  assert.equal('score' in messages[2], false);
  assert.equal('verdict' in messages[2], false);
  assert.deepEqual([messages[2].team.score, messages[2].team.penalty], [40, 60]);
  assert.deepEqual([messages[3].team.score, messages[3].team.penalty], [30, 40]);

  statusDocs = [team(1, [initial, retry], { rev: 15 }), team(2, [rival])];
  const reconnect = makeConnection();
  reconnect.send = ws.send;
  reconnect.conn = ws.conn;
  await prepare(reconnect);
  await reconnect.message({ type: 'ioi-sync' });
  assert.equal(messages.length, 4);
  reconnect.onIoiConfig(contest({ ioiPenalty: false }));
  reconnect.onIoiResult(submit(retry), 16);
  await reconnect.message({ type: 'ioi-sync' });
  assert.equal(closed[0][0], 4001);
  assert.equal(messages.length, 4);
});

test('ACM Realboard starts with its existing solved count and penalty', () => {
  const { readFileSync } = require('node:fs');
  const { transformSync } = loadHydro('esbuild');
  const source = readFileSync(join(__dirname, '../frontend/realboard.page.tsx'), 'utf8');
  const { code } = transformSync(source, { loader: 'tsx', format: 'cjs' });
  const plugin = { exports: {} };
  let view;
  const ui = {
    addPage() {},
    NamedPage: class {},
    React: { createElement: (component, props) => ({ component, props }) },
    ReactDOM: { createRoot: () => ({ render: (element) => { view = element; } }) },
  };
  const document = { createElement() {}, querySelector: () => ({ after() {} }) };
  const $ = () => ({ text() {} });
  new Function('module', 'require', 'document', '$', code)(plugin, (name) => (name === '@hydrooj/ui-default' ? ui : {}), document, $);
  plugin.exports.start({
    rule: 'acm', penalty: 20, problems: [{ id: '1', name: 'A' }], teams: [{ id: '1' }],
    submissions: [
      { team: '1', problem: '1', verdict: 'WA', time: 600 },
      { team: '1', problem: '1', verdict: 'AC', time: 1920 },
      { team: '1', problem: '1', verdict: 'AC', time: 1980 },
    ],
  });
  const [row] = view.props.initialTeams;
  assert.deepEqual([row.rank, row.score, row.penalty], [1, 1, 52]);
});
