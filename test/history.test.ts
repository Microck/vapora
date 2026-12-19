import assert from "node:assert/strict";
import { test } from "node:test";
import { copyFile, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, ManagedRuntime, Schema } from "effect";
import { defaults } from "../src/model.js";
import * as History from "../src/history.js";
import * as Scoring from "../src/scoring.js";
import * as Analysis from "../src/analysis.js";
import * as Server from "../src/server.js";
import * as Storage from "../src/storage.js";
import * as Contracts from "../src/contracts.js";
import { seed, second, third, fourth, player, scan, historyFixture } from "./fixtures.js";

const profile = (lastChecked: number, friends: readonly History.Record[] = [], comments: readonly History.Record[] = []) => ({
  steamID64: seed, name: "Alice", lastChecked, historic: { friends, comments, persona: [{ Name: "Old Alice", Timestamp: 5 }], url: [], pfp: [] },
});
const parse = (value: History.Record) => Effect.runPromise(History.parse(JSON.stringify(value)));

test("authored count reference distinguishes positive friend-comment counts from all-direct-friend counts", () => {
  const positive = Scoring.countIndex([10, 5], 5, 50);
  assert.ok(Math.abs((positive(10) ?? 0) - 79.55555555555556) < 1e-10);
  assert.ok(Math.abs((positive(5) ?? 0) - 39.77777777777778) < 1e-10);
  const all = Scoring.countIndex([10, 5, 0], 5, 50);
  assert.equal(all(10), 84); assert.ok(Math.abs((all(5) ?? 0) - 48.666666666666664) < 1e-10);
  assert.equal(all(0), 0); assert.equal(Scoring.countIndex([], 5, 50)(1), null);
});
test("network ranks every known direct friend and separates incoming from undirected signals", () => {
  const report = Analysis.analyze(scan([player(seed, [second, third, fourth]), player(second, [seed, third])]));
  assert.equal(report.friends.length, 3); assert.equal(report.coverage.admittedDirectFriends, 1);
  assert.equal(report.friends.find((row) => row.id === third)?.incomingMutual, 1);
  assert.equal(report.friends.find((row) => row.id === third)?.admitted, false);
  assert.equal(report.friends.find((row) => row.id === second)?.incomingMutual, 0);
  assert.equal(report.friends.find((row) => row.id === second)?.mutual, 1);
  const off = Analysis.analyze({ ...scan([player(seed, [second])]), settings: { ...defaults, weights: { mutual: 0, jaccard: 0, groups: 0, games: 0 } } });
  assert.equal(off.friends[0]?.evidenceScore, null);
});
test("bounded game overlap cannot increase when only unshared games are added", () => {
  const settings = { ...defaults, weights: { mutual: 0, jaccard: 0, groups: 0, games: 1 } };
  const network = scan([player(seed, [second], { gamesStatus: "public", games: [1] }), player(second, [], { gamesStatus: "public", games: [1] })], settings);
  assert.equal(Analysis.analyze(network).friends[0]?.score, 100);
  const expanded = { ...network, players: [network.players[0] ?? player(seed, []), player(second, [], { gamesStatus: "public", games: Array.from({ length: 1001 }, (_, index) => index + 1) })] };
  assert.ok((Analysis.analyze(expanded).friends[0]?.score ?? 100) < 1);
});
test("true products keep zeros absorbing and remain finite beyond 10^400", () => {
  const city = (city: number, count: number) => ({ country: "ES", state: null, city, count });
  const zero = Scoring.locations([city(1, 2), city(1, 0), city(1, 4)], defaults);
  assert.equal(zero[0]?.support, "0"); assert.equal(zero[0]?.share, null); assert.equal(zero[0]?.index, null);
  const enormous = Scoring.locations(Array.from({ length: 400 }, (_, index) => city(index < 200 ? 1 : 2, 100)), defaults);
  assert.equal(enormous[0]?.support, `1${"0".repeat(400)}`); assert.equal(enormous[0]?.share, 50);
  assert.ok(Math.abs((enormous[0]?.index ?? 0) - 66.66666666666667) < 1e-10);
  assert.equal(Scoring.locations([city(1, 2), city(1, 3)], { ...defaults, locationAggregation: "sum" })[0]?.support, "5");
});
test("all captures, unknown fields and original UTF-8 formatting survive the report contract", async () => {
  const contents = '\r\n' + JSON.stringify({ ...profile(100), unknown: { keep: ["é", null] }, vacBanned: true, gameBans: 2 }) + '\r\n';
  const bundle = await Effect.runPromise(History.parse(contents));
  const report = History.view(bundle);
  const reopened = Schema.decodeUnknownSync(History.HistoryReport)(JSON.parse(JSON.stringify(report)));
  assert.equal(reopened.sources[0]?.contents, contents);
  assert.deepEqual(reopened.profile.fields.unknown, { keep: ["é", null] });
  assert.equal(reopened.profile.fields.vacBanned, true);
});
test("exported history round-trips retained sources and recomputes derived results", async () => {
  const first = await parse(profile(100));
  const secondCapture = await parse(profile(200, [], [{ Commenter: second, Message: "Retained comment", Timestamp: 150 }]));
  const original = History.merge(first, secondCapture);
  const report = History.view(original);
  const imported = await Effect.runPromise(History.parse(JSON.stringify({ ...report, referenceSize: 999, comments: [] })));
  assert.deepEqual(imported, original);
  assert.deepEqual(History.view(imported), report);
  assert.deepEqual(History.merge(original, imported), original);
  for (const invalid of [
    { ...report, sources: [] },
    { ...report, sources: report.sources.map((source) => ({ ...source, snapshots: [] })) },
    { ...report, profile: { ...report.profile, steamID64: third } },
  ]) await assert.rejects(Effect.runPromise(History.parse(JSON.stringify(invalid))));
});
test("recognized real-name history rejects malformed records rather than hiding them", async () => {
  for (const invalid of [null, "not records", { Name: "Alice" }, [null]]) {
    await assert.rejects(parse({ ...profile(100), historic: { realName: invalid } }), /History section realName must contain records/);
  }
  const report = History.view(await parse({ ...profile(100), historic: { realName: [{ Name: "Alice Example" }], providerMetadata: "preserved" } }));
  assert.equal(report.profile.historic.realName?.[0]?.Name, "Alice Example");
  assert.deepEqual(report.profile.fields.historic, { realName: [{ Name: "Alice Example" }], providerMetadata: "preserved" });
});
test("observation dates distinguish unknown values from malformed supplied dates and preserve zero", async () => {
  for (const key of ["lastChecked", "lastUpdated"]) {
    for (const invalid of ["100", -1, 1.5, 4102444801, false, {}]) {
      await assert.rejects(parse({ ...profile(100), lastUpdated: 200, [key]: invalid }), new RegExp(`History ${key} must be integer Unix seconds`));
    }
  }
  const unknown = { steamID64: seed, historic: {} };
  for (const supplied of [unknown, { ...unknown, lastChecked: null, lastUpdated: null }]) {
    assert.equal(History.view(await parse(supplied)).profile.lastChecked, null);
  }
  assert.equal(History.view(await parse({ ...unknown, lastUpdated: 200 })).profile.lastChecked, 200);
  assert.equal(History.view(await parse({ ...unknown, lastChecked: null, lastUpdated: 200 })).profile.lastChecked, 200);
  assert.equal(History.view(await parse({ ...unknown, lastChecked: 0, lastUpdated: 200 })).profile.lastChecked, 0);
  assert.equal(History.view(await parse(profile(4102444800))).profile.lastChecked, 4102444800);
});
test("byte-identical reimports reuse one source while distinct original captures remain retained", async () => {
  const first = await parse(profile(100));
  const repeated = await parse(profile(100));
  const newer = await parse(profile(200));
  const merged = History.merge(first, repeated, newer, newer);
  assert.equal(merged.sources.length, 2);
  assert.deepEqual(merged.sources, [...first.sources, ...newer.sources]);
  assert.equal(History.view(merged).profile.lastChecked, 200);
});
test("profile-date ties and current coverage use capture time independently of import order", async () => {
  const old = await parse({ ...profile(100), name: "Old", vacBanned: false });
  const recent = await parse({ ...profile(100), name: "Recent", vacBanned: true });
  const older = { ...old.sources[0], capturedAt: "2026-10-08T10:00:00+02:00", coverage: [{ section: "comments", captured: 1, total: 2, expected: 2, status: "partial", error: "SteamHistory.net: Old incomplete capture" }] };
  const newer = { ...recent.sources[0], capturedAt: "2026-10-08T08:30:00Z", coverage: [{ section: "comments", captured: 2, total: 2, expected: 2, status: "complete", error: null }] };
  const invalidDate = { ...older, capturedAt: "not a date" };
  for (const sources of [[older, newer], [newer, older], [invalidDate, newer], [newer, invalidDate]]) {
    const bundle = Schema.decodeUnknownSync(History.Bundle)({ sources });
    assert.equal(History.view(bundle).profile.name, "Recent"); assert.equal(History.view(bundle).profile.fields.vacBanned, true);
    assert.equal(History.coverageError(bundle), null);
    assert.equal(History.latestCoverageSource(bundle)?.capturedAt, newer.capturedAt);
    assert.equal(bundle.sources.length, 2);
  }
  const latestPartial = Schema.decodeUnknownSync(History.Bundle)({ sources: [newer, { ...older, capturedAt: "2026-10-08T09:00:00Z" }] });
  assert.equal(History.coverageError(latestPartial), "History: Old incomplete capture");
  assert.equal(latestPartial.sources[1]?.coverage[0]?.error, "SteamHistory.net: Old incomplete capture");
  const laterObservation = await parse({ ...profile(200), name: "Later observation" });
  assert.equal(History.view(Schema.decodeUnknownSync(History.Bundle)({ sources: [newer, { ...laterObservation.sources[0], capturedAt: older.capturedAt }] })).profile.name, "Later observation");
});
test("friendship metadata uses capture-time ties without hiding same-date conflicting periods", async () => {
  const friend = { Friend: second, FriendDate: 10, Name: "Old friend", AvatarHash: "1".repeat(40), countryCode: "ES", cityID: 1 };
  const event = { ID: "shared", Commenter: second, Timestamp: 20, Message: "same" };
  const old = await parse(profile(100, [friend], [event]));
  const newer = await parse(profile(100, [{ ...friend, Name: "Recent friend", AvatarHash: "2".repeat(40), countryCode: "FR", cityID: 2, UnfriendDate: 50 }], [event]));
  const olderSource = { ...old.sources[0], capturedAt: "2026-10-08T10:00:00+02:00" };
  const newerSource = { ...newer.sources[0], capturedAt: "2026-10-08T08:30:00Z" };
  for (const sources of [[olderSource, newerSource], [newerSource, olderSource]]) {
    const report = History.view(Schema.decodeUnknownSync(History.Bundle)({ sources }));
    assert.equal(report.friends[0]?.name, "Recent friend"); assert.match(report.friends[0]?.avatar ?? "", /222222/);
    assert.equal(report.friends[0]?.metadata.countryCode, "FR"); assert.equal(report.locations[0]?.country, "FR");
    assert.equal(report.friends[0]?.status, "unknown"); assert.equal(report.friends[0]?.durationSeconds, null);
    assert.equal(report.friends[0]?.periodSources.length, 2); assert.equal(report.sources.length, 2);
    assert.equal(report.commenters[0]?.name, "Recent friend");
  }
});
test("devalue pools resolve each reference once without chasing small scalar values and keep deferred chunks", async () => {
  const stream = JSON.stringify({ type: "data", nodes: [{ type: "data", data: [
    { profile: 1 }, { steamID64: 2, name: 3, lastUpdated: 4, historic: 5, vacBanned: 6 }, seed, "Alice", 3, ["Promise", 7], false,
  ] }] }) + '\n' + JSON.stringify({ type: "chunk", id: 7, data: [{ friends: 1, comments: 2 }, [], []] });
  const bundle = await Effect.runPromise(History.parse(stream)); const report = History.view(bundle);
  assert.equal(report.profile.lastChecked, 3); assert.equal(report.profile.fields.vacBanned, false);
  assert.equal(report.sources[0]?.contents, stream);
  await assert.rejects(Effect.runPromise(History.parse(stream.split('\n')[0] ?? '')));
});
test("newer closed friendship supersedes old open period; complete live observations may establish refriending", async () => {
  const old = await parse(profile(30, [{ Friend: second, FriendDate: 10, Name: "Bob" }]));
  const newer = await parse(profile(50, [{ Friend: second, FriendDate: 10, UnfriendDate: 40, Name: "Bob" }]));
  const combined = { sources: [...old.sources, ...newer.sources] };
  assert.equal(History.view(combined).friends[0]?.status, "former");
  assert.equal(History.view(combined).friends[0]?.durationSeconds, 30);
  assert.equal(History.view(combined, scan([player(seed, [second])])).friends[0]?.status, "current");
  const partial = scan([player(seed, [], { friendsStatus: "private" })]);
  assert.equal(History.view(old, partial).friends[0]?.status, "current");
  const contradiction = await parse(profile(50, [{ Friend: second, FriendDate: 10 }, { Friend: second, FriendDate: 10, UnfriendDate: 40 }]));
  assert.equal(History.view(contradiction).friends[0]?.status, "unknown");
  assert.equal(History.view(contradiction).friends[0]?.durationSeconds, null);
});
test("overlapping durations union once and clip to selected dates", async () => {
  const bundle = await parse(profile(50, [{ Friend: second, FriendDate: 10, UnfriendDate: 30 }, { Friend: second, FriendDate: 20, UnfriendDate: 40 }]));
  assert.equal(History.view(bundle).friends[0]?.durationSeconds, 30);
  assert.equal(History.view(bundle, undefined, { from: 25, to: 35 }).friends[0]?.durationSeconds, 10);
});
test("captured comment reference includes former friends, excludes outsiders, and preserves anonymous multiplicity", async () => {
  const friend = { Friend: second, FriendDate: 1, UnfriendDate: 50, Name: "Bob", countryCode: "ES", cityID: 1 };
  const event = { Commenter: second, Timestamp: 10, Message: "same" };
  const first = await parse(profile(100, [friend, { Friend: third, FriendDate: 1 }], [event, event, { Commenter: fourth, Message: "outside", Timestamp: 20 }]));
  const secondCapture = await parse(profile(110, [friend, { Friend: third, FriendDate: 1 }], [event, event, event]));
  const bundle = { sources: [...first.sources, ...secondCapture.sources] };
  const report = History.view(bundle);
  assert.equal(report.comments.filter((row) => row.author === second).length, 3);
  assert.equal(report.referenceSize, 1); assert.equal(report.commenters.find((row) => row.id === fourth)?.index, null);
  assert.equal(report.commenters.find((row) => row.id === second)?.status, "former");
  assert.equal(report.comments.find((row) => row.author === second)?.occurrences, 5);
  assert.equal(History.view(bundle, undefined, { from: 15, to: 30 }).referenceSize, 0);
});
test("identified comment versions remain one event and undated comments stay outside date ranges", async () => {
  const a = await parse(profile(100, [], [{ ID: "c", Commenter: second, Timestamp: 20, Message: "before" }, { Commenter: third, Message: "undated" }]));
  const b = await parse(profile(200, [], [{ ID: "c", Commenter: second, Timestamp: 20, Message: "after" }]));
  const report = History.view({ sources: [...a.sources, ...b.sources] });
  assert.equal(report.comments.length, 2); assert.equal(report.comments.find((row) => !row.estimated)?.versions.length, 2);
  assert.equal(report.comments.find((row) => !row.estimated)?.message, "after");
  assert.equal(History.view(report, undefined, { from: 1, to: 100 }).comments.length, 1);
});
test("numeric comment identifiers reconcile All, Deleted and edited versions without inflating rankings", async () => {
  const friend = { Friend: second, FriendDate: 1 };
  const event = { CommentID: 42, Commenter: second, Timestamp: 20, Message: "before" };
  const old = await parse(profile(100, [friend], [event, { ...event, IsDeleted: 1 }]));
  const recent = await parse(profile(200, [friend], [{ ...event, CommentID: "42", Message: "after" }]));
  const report = History.view({ sources: [...old.sources, ...recent.sources] });
  assert.equal(report.comments.length, 1);
  assert.equal(report.comments[0]?.estimated, false);
  assert.equal(report.comments[0]?.message, "after");
  assert.equal(report.comments[0]?.versions.length, 3);
  assert.equal(report.commenters[0]?.count, 1);
  assert.equal(History.commentId({ ID: 0 }), "0");
});
test("unsafe numeric comment IDs fail explicitly while exact large string IDs stay distinct", async () => {
  const contents = `{"steamID64":"${seed}","lastChecked":100,"historic":{"comments":[{"CommentID":9007199254740993,"Message":"rounded"}]}}`;
  await assert.rejects(Effect.runPromise(History.parse(contents)), /numeric comment ID cannot be represented exactly/);
  assert.throws(() => History.commentId({ ID: Number.MAX_SAFE_INTEGER + 1 }), /JSON strings/);
  assert.throws(() => History.commentId({ CommentID: 1.5 }), /JSON strings/);
  assert.equal(History.commentId({ ID: Number.MAX_SAFE_INTEGER }), String(Number.MAX_SAFE_INTEGER));
  const report = History.view(await parse(profile(100, [], [{ ID: "9007199254740992" }, { ID: "9007199254740993" }])));
  assert.equal(report.comments.length, 2);
  const Provider = await import("../src/history-provider.js"); const fixture = await historyFixture();
  fixture.replies.set("comments:0", '{"data":[{"CommentID":9007199254740993}],"total":1}');
  try {
    const partial = History.view(await Effect.runPromise(Provider.fetchAccount(seed, fixture.session)));
    assert.equal(partial.comments.length, 0);
    assert.equal(partial.profile.historic.persona?.length, 2);
    assert.match(partial.sources[0]?.coverage.find((row) => row.section === "comments")?.error ?? "", /numeric comment ID/);
  } finally { await fixture.close(); }
});
test("account fetching reuses current paginated captures; failure retains data and scan API stays independent", async () => {
  const fixture = await historyFixture();
  const root = await mkdtemp(join(tmpdir(), "vapora-history-"));
  const app = await Server.start({ root, key: "", port: 0, historySession: fixture.session });
  const post = (refresh: boolean) => fetch(`${app.origin}/api/history/account`, { method: "POST", headers: { origin: app.origin, "content-type": "application/json", "user-agent": "OpenAI File Downloader, XaiImageApiFetch/1.0" }, body: JSON.stringify({ id: seed, refresh }) }).then(async (response) => Schema.decodeUnknownSync(History.HistoryState)(await response.json()));
  try {
    const fetched = await post(false); assert.equal(fetched.status, "ready"); assert.equal(fixture.requests(), 8);
    assert.deepEqual(await post(false), fetched); assert.equal(fixture.requests(), 8);
    fixture.setStatus(403); const blocked = await post(true); assert.equal(blocked.status, "unavailable"); assert.deepEqual(blocked.report, fetched.report);
    assert.match(blocked.error ?? "", /blocked/);
    assert.equal((await post(false)).status, "unavailable"); assert.equal(fixture.requests(), 9);
    assert.equal((await fetch(`${app.origin}/api/state`, { headers: { "user-agent": "OpenAI File Downloader, XaiImageApiFetch/1.0" } })).status, 200);
    const saved = Schema.decodeUnknownSync(History.HistoryReport)(JSON.parse(await readFile(join(root, "history", `${seed}.json`), "utf8")));
    const contents = saved.sources[0]?.contents ?? "";
    const original = Schema.decodeUnknownSync(History.Document)(JSON.parse(contents));
    assert.equal(original.pages.length, 7); assert.match(original.profile.contents, /userdata/);
    assert.equal((await Effect.runPromise(History.parse(contents))).sources[0]?.contents, contents);
    fixture.setStatus(200); assert.equal((await post(true)).report?.sources.length, 2);
    const imported = await fetch(`${app.origin}/api/history`, { method: "POST", headers: { origin: app.origin, "content-type": "application/json", "user-agent": "OpenAI File Downloader, XaiImageApiFetch/1.0" }, body: JSON.stringify({ contents }) });
    assert.equal(imported.status, 200);
    assert.equal(Schema.decodeUnknownSync(History.HistoryReport)(await imported.json()).sources.length, 2);
  } finally { await app.close(); await fixture.close(); await rm(root, { recursive: true, force: true }); }
});

test("an import supersedes a pending fetch failure without poisoning cached state", { timeout: 10000 }, async () => {
  const fixture = await historyFixture(); const root = await mkdtemp(join(tmpdir(), "vapora-history-race-"));
  const app = await Server.start({ root, key: "", port: 0, historySession: fixture.session });
  const post = (path: string, body: History.Record) => fetch(`${app.origin}${path}`, { method: "POST", headers: { origin: app.origin, "content-type": "application/json", "user-agent": "OpenAI File Downloader, XaiImageApiFetch/1.0" }, body: JSON.stringify(body) });
  const path = `/id/${seed}/__data.json`;
  try {
    fixture.setStatus(403); const arrived = fixture.hold(path);
    const pending = post("/api/history/account", { id: seed, refresh: true }); await arrived;
    const imported = await post("/api/history", { contents: JSON.stringify(profile(100, [], [{ ID: "imported", Message: "saved" }])) });
    assert.equal(imported.status, 200);
    const duringFetch = Schema.decodeUnknownSync(History.HistoryState)(await (await post("/api/history/account", { id: seed, refresh: false })).json());
    assert.equal(duringFetch.status, "ready"); assert.equal(duringFetch.report?.comments[0]?.message, "saved");
    fixture.release(path);
    const completion = Schema.decodeUnknownSync(History.HistoryState)(await (await pending).json());
    assert.equal(completion.status, "ready"); assert.equal(completion.error, null);
    const cached = Schema.decodeUnknownSync(History.HistoryState)(await (await post("/api/history/account", { id: seed, refresh: false })).json());
    assert.deepEqual(cached, completion); assert.equal(fixture.requests(), 1);
  } finally { fixture.release(path); await app.close(); await fixture.close(); await rm(root, { recursive: true, force: true }); }
});

test("history finishing after a ranking change uses current settings in its response and attachment", { timeout: 10000 }, async () => {
  const fixture = await historyFixture(); const root = await mkdtemp(join(tmpdir(), "vapora-history-ranking-"));
  const runtime = ManagedRuntime.make(Storage.layer(root)); const observations = scan([player(seed, [second, third]), player(second, [seed]), player(third, [seed])]);
  await runtime.runPromise(Effect.gen(function* () { yield* (yield* Storage.Service).create(observations); }));
  const app = await Server.start({ root, key: "", port: 0, historySession: fixture.session });
  const post = (path: string, body: History.Record) => fetch(`${app.origin}${path}`, { method: "POST", headers: { origin: app.origin, "content-type": "application/json", "user-agent": "OpenAI File Downloader, XaiImageApiFetch/1.0" }, body: JSON.stringify(body) });
  const path = `/id/${seed}/__data.json`;
  try {
    const arrived = fixture.hold(path);
    const pending = post("/api/history/account", { id: seed, refresh: true, runId: observations.id }); await arrived;
    const ranking = { topN: 2, countBaseline: 1, locationBaseline: 1, locationAggregation: "sum", hubPercentile: .9, weights: defaults.weights };
    assert.equal((await post("/api/analyze", { id: observations.id, ranking })).status, 200);
    fixture.release(path);
    const completed = Schema.decodeUnknownSync(History.HistoryState)(await (await pending).json());
    assert.ok(completed.report);
    const saved = await runtime.runPromise(Effect.gen(function* () { return yield* (yield* Storage.Service).read(observations.id); }));
    assert.equal(saved.settings.countBaseline, 1); assert.equal(saved.settings.locationAggregation, "sum");
    const expected = History.view(completed.report, saved);
    assert.deepEqual(completed.report, expected);
    assert.notDeepEqual(completed.report.commenters, History.view(completed.report, observations).commenters);
    assert.deepEqual(Schema.decodeUnknownSync(Schema.fromJsonString(History.HistoryReport))(await readFile(join(root, "outputs", observations.id, "history.json"), "utf8")), expected);
    await rm(join(root, "history", `${seed}.json`)); fixture.setStatus(403);
    const requests = fixture.requests();
    const reused = Schema.decodeUnknownSync(History.HistoryState)(await (await post("/api/history/account", { id: seed, refresh: false, runId: observations.id })).json());
    assert.equal(reused.status, "ready"); assert.deepEqual(reused.report, expected); assert.equal(fixture.requests(), requests);
  } finally { fixture.release(path); await app.close(); await runtime.dispose(); await fixture.close(); await rm(root, { recursive: true, force: true }); }
});
test("concurrent history refresh and analysis retain all captures with current indices", { timeout: 15000 }, async () => {
  const fixture = await historyFixture(); const root = await mkdtemp(join(tmpdir(), "vapora-history-writes-"));
  const runtime = ManagedRuntime.make(Storage.layer(root)); const observations = scan([player(seed, [second, third]), player(second, [seed]), player(third, [seed])]);
  const original = History.view(await parse(profile(100, [], [{ ID: "original", Message: "Retain run-only capture" }])));
  await runtime.runPromise(Effect.gen(function* () {
    const store = yield* Storage.Service; yield* store.create(observations);
    yield* store.writeArtifact(observations.id, "history.json", JSON.stringify(original));
  }));
  const app = await Server.start({ root, key: "", port: 0, historySession: fixture.session });
  const post = (path: string, body: History.Record) => fetch(`${app.origin}${path}`, { method: "POST", headers: { origin: app.origin, "content-type": "application/json", "user-agent": "OpenAI File Downloader, XaiImageApiFetch/1.0" }, body: JSON.stringify(body) });
  const path = `/id/${seed}/__data.json`;
  try {
    for (const countBaseline of [1, 2, 3, 4]) {
      const arrived = fixture.hold(path);
      const refresh = post("/api/history/account", { id: seed, refresh: true, runId: observations.id }); await arrived;
      const analyze = post("/api/analyze", { id: observations.id, ranking: { topN: 2, countBaseline, locationBaseline: 1, locationAggregation: "sum", hubPercentile: .9, weights: defaults.weights } });
      fixture.release(path);
      const reopening = fetch(`${app.origin}/api/runs/${observations.id}`, { headers: { "user-agent": "OpenAI File Downloader, XaiImageApiFetch/1.0" } });
      const [refreshed, analyzed, reopened] = await Promise.all([refresh, analyze, reopening]);
      assert.equal(refreshed.status, 200); assert.equal(analyzed.status, 200);
      const view = Schema.decodeUnknownSync(Contracts.RunView)(await reopened.json());
      assert.ok(view.history); assert.deepEqual(view.history, History.view(view.history, view.scan));
      const saved = await runtime.runPromise(Effect.gen(function* () { return yield* (yield* Storage.Service).read(observations.id); }));
      const cached = Schema.decodeUnknownSync(Schema.fromJsonString(History.HistoryReport))(await readFile(join(root, "history", `${seed}.json`), "utf8"));
      const attachment = Schema.decodeUnknownSync(Schema.fromJsonString(History.HistoryReport))(await readFile(join(root, "outputs", observations.id, "history.json"), "utf8"));
      assert.deepEqual(attachment, History.view(History.merge(original, cached), saved));
      assert.equal(saved.settings.countBaseline, countBaseline);
      assert.ok(attachment.comments.some((row) => row.message === "Retain run-only capture"));
      assert.ok(attachment.sources.length >= 2);
    }
  } finally { fixture.release(path); await app.close(); await runtime.dispose(); await fixture.close(); await rm(root, { recursive: true, force: true }); }
});
test("current history paginates all records and retains deleted comment versions and page metadata", async () => {
  const Provider = await import("../src/history-provider.js"); const fixture = await historyFixture();
  const friends = Array.from({ length: 205 }, (_, index) => ({ Friend: String(BigInt(seed) + 1000n + BigInt(index)), FriendDate: 10, Name: `Friend ${index}`, unknown: { keep: true } }));
  fixture.rows.set("friends", friends);
  fixture.rows.set("comments", [{ CommentID: "same", Commenter: second, Message: "deleted", Timestamp: 20, IsDeleted: true }]);
  try {
    const bundle = await Effect.runPromise(Provider.fetchAccount(seed, fixture.session)); const report = History.view(bundle);
    assert.equal(report.friends.length, 205); assert.equal(report.comments.length, 1); assert.equal(report.comments[0]?.versions.length, 2);
    assert.deepEqual(report.profile.historic.friends, friends);
    assert.equal(History.coverageError(bundle), null);
    assert.ok(fixture.paths.some((path) => path.includes("type=5&offset=200")));
    const original = Schema.decodeUnknownSync(History.Document)(JSON.parse(report.sources[0]?.contents ?? ""));
    assert.equal(original.pages.filter((page) => page.section === "friends").length, 3);
    assert.ok(original.pages.every((page) => page.response.contents.includes("customPageField")));
    assert.equal(report.profile.fields.steamHistoryRoute && JSON.stringify(report.profile.fields.steamHistoryRoute).includes("unknownRouteField"), true);
  } finally { await fixture.close(); }
});

test("partial pages and provider summary discrepancies remain visible without losing successful sections", async () => {
  const Provider = await import("../src/history-provider.js"); const fixture = await historyFixture();
  fixture.counts.set("comments", 7); fixture.failures.set("pfp", 503);
  try {
    const report = History.view(await Effect.runPromise(Provider.fetchAccount(seed, fixture.session)));
    assert.equal(report.friends.length, 2); assert.equal(report.comments.length, 4);
    const coverage = report.sources[0]?.coverage;
    assert.equal(coverage?.find((row) => row.section === "comments")?.status, "partial");
    assert.equal(coverage?.find((row) => row.section === "pfp")?.status, "unavailable");
    assert.match(History.coverageError(report) ?? "", /summary lists 7 comments records; this session returned 4/);
    assert.match(History.coverageError(report) ?? "", /HTTP 503/);
    const restored = History.view(await Effect.runPromise(History.parse(report.sources[0]?.contents ?? "")));
    assert.deepEqual(restored.profile.historic, report.profile.historic);
    assert.deepEqual(restored.sources[0]?.coverage, coverage);
  } finally { await fixture.close(); }
});

test("summary and accessible comment totals stay distinct after complete public pagination", async () => {
  const Provider = await import("../src/history-provider.js"); const fixture = await historyFixture();
  fixture.counts.set("comments", 8);
  fixture.rows.set("comments", Array.from({ length: 5 }, (_, index) => ({ CommentID: String(index), Commenter: second,
    Timestamp: 20 + index, Message: `Public comment ${index}`, IsDeleted: 0 })));
  try {
    const report = History.view(await Effect.runPromise(Provider.fetchAccount(seed, fixture.session)));
    assert.equal(report.comments.length, 5);
    const coverage = report.sources[0]?.coverage.find((row) => row.section === "comments");
    assert.deepEqual(coverage && { captured: coverage.captured, total: coverage.total, expected: coverage.expected, status: coverage.status },
      { captured: 5, total: 5, expected: 8, status: "partial" });
    assert.match(coverage?.error ?? "", /supporter access/);
    assert.match(coverage?.error ?? "", /summary may also be outdated/);
    assert.ok(fixture.paths.some((path) => path.includes("commentFilter=all")));
    assert.ok(fixture.paths.some((path) => path.includes("commentFilter=deleted")));
    assert.equal(report.profile.historic.comments?.length, 5);
    assert.equal(report.comments.some((comment) => comment.message.includes("deleted")), false);
  } finally { await fixture.close(); }
});

test("pagination stops truthfully on repeated, empty, changed and malformed pages", async () => {
  const Provider = await import("../src/history-provider.js"); const fixture = await historyFixture();
  const friends = Array.from({ length: 205 }, (_, index) => ({ Friend: String(BigInt(seed) + 1000n + BigInt(index)), FriendDate: 10 }));
  fixture.rows.set("friends", friends);
  try {
    for (const [payload, expected] of [
      [JSON.stringify({ data: friends.slice(0, 100), total: 205 }), /repeated/],
      [JSON.stringify({ data: [], total: 205 }), /ended pagination/],
      [JSON.stringify({ data: friends.slice(100, 200), total: 206 }), /total changed/],
      ["not JSON", /malformed/],
    ] satisfies [string, RegExp][]) {
      fixture.replies.set("friends:100", payload);
      const report = History.view(await Effect.runPromise(Provider.fetchAccount(seed, fixture.session)));
      assert.equal(report.friends.length, 100); assert.match(History.coverageError(report) ?? "", expected);
    }
  } finally { await fixture.close(); }
});

test("capture byte accounting retains earlier Unicode pages when the size limit is reached", async () => {
  const Provider = await import("../src/history-provider.js"); const fixture = await historyFixture();
  fixture.rows.set("friends", Array.from({ length: 305 }, (_, index) => ({
    Friend: String(BigInt(seed) + 1000n + BigInt(index)), FriendDate: 10, Name: "界".repeat(3000),
  })));
  try {
    const report = History.view(await Effect.runPromise(Provider.fetchAccount(seed, fixture.session)));
    assert.equal(report.friends.length, 200);
    assert.match(History.coverageError(report) ?? "", /2 MB limit/);
    const capture = report.sources[0]; assert.ok(capture);
    assert.ok(Buffer.byteLength(capture.contents) < 2 * 1024 * 1024);
    assert.equal((await Effect.runPromise(History.parse(capture.contents))).sources[0]?.snapshots[0]?.historic.friends?.length, 200);
  } finally { await fixture.close(); }
});

test("another account in the live profile is rejected before history pages or saving", async () => {
  const Provider = await import("../src/history-provider.js"); const fixture = await historyFixture(); fixture.document.steamID64 = second;
  try { await assert.rejects(Effect.runPromise(Provider.fetchAccount(seed, fixture.session)), /another account/); assert.equal(fixture.requests(), 1); }
  finally { await fixture.close(); }
});

test("VAC counts survive real Steam collection, persistence and exports", async () => {
  const { steamFixture, key } = await import("./fixtures.js");
  const Storage = await import("../src/storage.js"); const Steam = await import("../src/steam.js"); const Scanner = await import("../src/scanner.js");
  const fixture = await steamFixture(); fixture.vacCounts.set(second, 3);
  const root = await mkdtemp(join(tmpdir(), 'vapora-vac-'));
  try {
    const result = await Effect.runPromise(Effect.gen(function* () {
      const created = yield* Scanner.create(seed, { ...defaults, requestsPerMinute: 0, maxNodes: 2 });
      const completed = yield* Scanner.run(created);
      const store = yield* Storage.Service; const saved = yield* store.read(completed.id);
      assert.equal(saved.players.find((row) => row.id === second)?.bans?.vacCount, 3);
      assert.equal(saved.players.find((row) => row.id === second)?.bans?.vac, true);
      assert.ok(saved.players.find((row) => row.id === second)?.bansObservedAt);
      return yield* store.readArtifact(saved.id, 'scan.json');
    }).pipe(Effect.provide(Steam.layer({ key, requestsPerMinute: 0, baseUrl: fixture.url, retryBaseMs: 1 })), Effect.provide(Storage.layer(root))));
    assert.equal(JSON.parse(result).players.find((row: { id: string }) => row.id === second).bans.vacCount, 3);
  } finally { await fixture.close(); await rm(root, { recursive: true, force: true }); }
});

test("weighted near ties sort at full precision, while unknown comparisons retain the configured denominator", () => {
  const settings = { ...defaults, weights: { mutual: 1, jaccard: 0, groups: 0, games: 1e-10 } };
  const network = scan([
    player(seed, [second, third], { games: [1], gamesStatus: "public" }),
    player(second, [seed, third], { games: [1, 2], gamesStatus: "public" }),
    player(third, [seed, second], { games: [1], gamesStatus: "public" }),
  ], settings);
  const report = Analysis.analyze(network);
  assert.equal(report.friends[0]?.id, third);
  assert.equal(report.friends[0]?.score?.toFixed(1), report.friends[1]?.score?.toFixed(1));
  const unknown = Analysis.analyze({ ...network, settings: { ...settings, weights: { ...settings.weights, games: 1 } },
    players: network.players.map((row) => ({ ...row, gamesStatus: "private" as const })) });
  assert.equal(unknown.friends[0]?.gameJaccard, null);
  assert.equal(unknown.friends[0]?.score, (unknown.friends[0]?.countIndex ?? 0) / 2);
});
test("old provisional intervals stop at their own capture date and anonymous NDJSON snapshots reconcile by maximum multiplicity", async () => {
  const first = profile(20, [{ Friend: second, FriendDate: 10 }], [{ Commenter: second, Message: "same" }, { Commenter: second, Message: "same" }]);
  const secondSnapshot = profile(50, [{ Friend: second, FriendDate: 30, UnfriendDate: 40 }], [{ Commenter: second, Message: "same" }, { Commenter: second, Message: "same" }, { Commenter: second, Message: "same" }]);
  const bundle = await Effect.runPromise(History.parse(`${JSON.stringify(first)}\n${JSON.stringify(secondSnapshot)}`));
  assert.equal(History.view(bundle).friends[0]?.durationSeconds, 20);
  assert.equal(History.view(bundle).comments.length, 3);
  const invalidEnd = await parse(profile(50, [{ Friend: second, FriendDate: 10, UnfriendDate: -1 }]));
  assert.equal(History.view(invalidEnd).friends[0]?.status, "unknown");
  assert.equal(History.view(invalidEnd).friends[0]?.durationSeconds, null);
  const bytes = '\ufeff' + JSON.stringify({ ...profile(50), historic: { ...profile(50).historic, unknownSection: { nested: "keep" } } });
  const raw = await Effect.runPromise(History.parse(bytes));
  assert.equal(History.view(raw).sources[0]?.contents, bytes);
});

test("importing an older captured comment never rolls back its newer version or loses version source dates", async () => {
  const old = await parse(profile(100, [{ Friend: second, FriendDate: 1, UnfriendDate: 60 }], [{ ID: "edited", Commenter: second, Timestamp: 50, Message: "before" }]));
  const recent = await parse(profile(200, [{ Friend: second, FriendDate: 1, UnfriendDate: 60 }], [{ ID: "edited", Commenter: second, Timestamp: 50, Message: "after" }]));
  const report = History.view({ sources: [...recent.sources, ...old.sources] });
  assert.equal(report.comments[0]?.message, "after");
  assert.equal(report.comments[0]?.versions[0]?.sourceAsOf, 200);
  assert.equal(report.comments[0]?.friendAtComment, "yes");
  assert.equal(report.commenters[0]?.status, "former");
});

test("equal observation dates select the newest captured comment independently of import order", async () => {
  const old = await parse(profile(200, [], [{ ID: "same", Commenter: second, Message: "before", Timestamp: 100 }]));
  const recent = await parse(profile(200, [], [{ ID: "same", Commenter: third, Message: "after", Timestamp: 150 }]));
  assert.ok(old.sources[0]); assert.ok(recent.sources[0]);
  const oldSource = { ...old.sources[0], capturedAt: "2026-10-08T01:00:00+02:00" };
  const newSource = { ...recent.sources[0], capturedAt: "2026-10-07T23:30:00Z" };
  for (const sources of [[oldSource, newSource], [newSource, oldSource]]) {
    const report = History.view({ sources });
    assert.equal(report.comments[0]?.message, "after"); assert.equal(report.comments[0]?.author, third);
    assert.equal(report.comments[0]?.timestamp, 150); assert.equal(report.comments[0]?.versions.length, 2);
    assert.equal(report.commenters[0]?.id, third);
  }
});

test("older friendship evidence stays in the comment reference and undated live lists do not override dated history", async () => {
  const old = await parse(profile(100, [{ Friend: second, FriendDate: 10, UnfriendDate: 90, countryCode: "ES", cityID: 1 }], [{ Commenter: second, Timestamp: 50, Message: "friend" }]));
  const recent = await parse(profile(200));
  const bundle = { sources: [...old.sources, ...recent.sources] };
  const undated = scan([player(seed, [second], { friendsObservedAt: null })]);
  const report = History.view(bundle, undated);
  assert.equal(report.referenceSize, 1); assert.ok(report.commenters[0]?.index);
  assert.equal(report.locations[0]?.contributors, 1);
  assert.equal(report.friends[0]?.status, "former"); assert.equal(report.friends[0]?.asOf, 100);
  assert.equal(report.commenters[0]?.status, "former");
  const open = await parse(profile(100, [{ Friend: second, FriendDate: 10 }]));
  assert.equal(History.view(open, scan([player(seed, [], { friendsObservedAt: null })])).friends[0]?.status, "current");
});

test("friend and commenter membership select the newest observation and expose same-date contradictions", async () => {
  const event = { ID: "dated", Commenter: second, Timestamp: 20, Message: "hello" };
  const current = await parse(profile(200, [{ Friend: second, FriendDate: 10 }], [event]));
  const former = await parse(profile(200, [{ Friend: second, FriendDate: 10, UnfriendDate: 150 }], [event]));
  const datedScan = (stamp: number, friends: readonly typeof second[], friendsStatus: "public" | "private" = "public") =>
    scan([player(seed, friends, { friendsObservedAt: new Date(stamp * 1000).toISOString(), friendsStatus })]);
  for (const [bundle, list, expected] of [[current, [], "current"], [former, [second], "former"]] as const) {
    const report = History.view(bundle, datedScan(100, list));
    assert.equal(report.friends[0]?.status, expected); assert.equal(report.friends[0]?.asOf, 200);
    assert.equal(report.commenters[0]?.status, expected); assert.equal(report.commenters[0]?.asOf, 200);
  }
  const newer = History.view(current, datedScan(300, []));
  assert.equal(newer.friends[0]?.status, "former"); assert.equal(newer.friends[0]?.asOf, 300);
  assert.equal(newer.commenters[0]?.status, "former"); assert.equal(newer.commenters[0]?.asOf, 300);
  assert.equal(History.view(current, datedScan(300, [], "private")).friends[0]?.status, "current");
  const liveOnly = await parse(profile(200, [], [event]));
  const liveOnlyMember = History.view(liveOnly, datedScan(300, [second])).commenters[0];
  assert.equal(liveOnlyMember?.status, "current"); assert.equal(liveOnlyMember?.asOf, 300);
  assert.equal(History.view(liveOnly, datedScan(300, [])).commenters[0]?.asOf, null);
  assert.equal(History.view(liveOnly, scan([player(seed, [second], { friendsObservedAt: null })])).commenters[0]?.asOf, null);
  const contradiction = History.view(current, datedScan(200, []));
  assert.equal(contradiction.friends[0]?.status, "unknown");
  assert.equal(contradiction.commenters[0]?.status, "unknown");
  assert.ok(contradiction.warnings.some((warning) => warning.includes("Same-date")));
});

test("cyclic deferred chunks fail explicitly at the stream boundary", async () => {
  const contents = [
    { type: "data", nodes: [{ type: "data", data: [["Promise", 1]] }] },
    { type: "chunk", id: 1, data: [["Promise", 2]] },
    { type: "chunk", id: 2, data: [["Promise", 1]] },
  ].map((line) => JSON.stringify(line)).join('\n');
  await assert.rejects(Effect.runPromise(History.parse(contents)), /cyclic stream chunks/);
});

test("history preserves epoch-zero friendships, rejects older future periods, and bounds shared devalue DAG traversal", async () => {
  const epochZero = await parse(profile(400, [{ Friend: second, FriendDate: 0, UnfriendDate: 100 }], [{ ID: "c0", Commenter: second, Timestamp: 50, Message: "hi" }]));
  const epochReport = History.view(epochZero);
  assert.equal(epochReport.friends[0]?.status, "former");
  assert.equal(epochReport.friends[0]?.durationSeconds, 100);
  assert.deepEqual(epochReport.friends[0]?.conflicts, []);
  assert.equal(epochReport.comments[0]?.friendAtComment, "yes");

  const staleFuture = await parse(profile(100, [{ Friend: second, FriendDate: 150 }]));
  const cleanClosed = await parse(profile(400, [{ Friend: second, FriendDate: 10, UnfriendDate: 50 }]));
  const mergedReport = History.view({ sources: [...staleFuture.sources, ...cleanClosed.sources] });
  assert.equal(mergedReport.friends[0]?.status, "unknown");
  assert.equal(mergedReport.friends[0]?.durationSeconds, null);

  const depth = 22;
  const pool: (number[] | { steamID64: number; name: number; lastChecked: number; historic: number } | { friends: number } | string | number)[] = [];
  for (let i = 0; i < depth; i++) pool.push([i + 1, i + 1]);
  const leaf = pool.length;
  pool.push({ steamID64: leaf + 1, name: leaf + 2, lastChecked: leaf + 3, historic: leaf + 4 }, seed, "SharedLeaf", 1700000000, { friends: leaf + 5 }, []);
  const dagStream = JSON.stringify({ type: "data", nodes: [{ type: "data", data: pool }] });
  const parsedDag = await Effect.runPromise(History.parse(dagStream));
  assert.equal(parsedDag.sources[0]?.snapshots.length, 1);
});

test("pagination rejects oversized pages before counting and keeps partial deleted totals at least captured", async () => {
  const Provider = await import("../src/history-provider.js");
  const fixture = await historyFixture();
  try {
    fixture.replies.set("friends:0", JSON.stringify({ data: [{ Friend: second, FriendDate: 10 }, { Friend: third, FriendDate: 20 }], total: 1 }));
    const oversized = await Effect.runPromise(Provider.fetchAccount(seed, fixture.session));
    const friendsCov = oversized.sources[0]?.coverage.find((c) => c.section === "friends");
    assert.equal(friendsCov?.captured, 0);
    assert.equal(friendsCov?.total, 1);
    assert.equal(friendsCov?.status, "unavailable");
    assert.match(friendsCov?.error ?? "", /more rows than its declared page total/);
  } finally { await fixture.close(); }

  const deletedPartial: History.Record[] = [{ ID: "del-1", Commenter: second, Message: "gone", Timestamp: 50, IsDeleted: true }];
  const profileWire = JSON.stringify({ type: "data", nodes: [null, null, { type: "data", data: [
    { userdata: 1, user: 2 }, { steamID64: 3, name: 4, lastChecked: 5, totalHistoricCounts: 6 }, null, seed, "Alice", 1700000000,
    { persona: 7, realName: 7, url: 7, pfp: 7, comments: 8, friends: 7 }, 0, 2,
  ] }] });
  const session: import("../src/history-provider.js").OpenSession = () => Effect.succeed({
    request: (path: string) => Effect.sync(() => {
      if (path.endsWith("/__data.json")) return { status: 200, contents: profileWire };
      const url = new URL(path, "http://history.local");
      if (url.searchParams.get("type") === "4" && url.searchParams.get("commentFilter") === "deleted") {
        if (url.searchParams.get("offset") === "0") return { status: 200, contents: JSON.stringify({ data: deletedPartial, total: 2 }) };
        return { status: 403, contents: "blocked" };
      }
      return { status: 200, contents: JSON.stringify({ data: [], total: 0 }) };
    }),
  });
  const partialBundle = await Effect.runPromise(Provider.fetchAccount(seed, session));
  const commentsCov = partialBundle.sources[0]?.coverage.find((c) => c.section === "comments");
  assert.equal(commentsCov?.captured, 1);
  assert.ok(commentsCov?.total !== null && commentsCov.total >= commentsCov.captured);
  assert.equal(commentsCov?.status, "partial");
});

test("concurrent refresh:true does not coalesce onto an in-flight refresh:false cache lookup", async () => {
  const fixture = await historyFixture();
  const root = await mkdtemp(join(tmpdir(), "vapora-refresh-race-"));
  const runtime = ManagedRuntime.make(Storage.layer(root));
  const cachedReport = History.view(await parse(profile(100, [{ Friend: second, FriendDate: 10 }], [{ ID: "cached", Commenter: second, Message: "old", Timestamp: 20 }])));
  await runtime.runPromise(Effect.gen(function* () { yield* (yield* Storage.Service).saveHistory(cachedReport); }));
  const app = await Server.start({ root, key: "", port: 0, historySession: fixture.session });
  const post = (body: History.Record) => fetch(`${app.origin}/api/history/account`, {
    method: "POST",
    headers: { origin: app.origin, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  try {
    const before = fixture.requests();
    const [cachedRes, refreshRes] = await Promise.all([
      post({ id: seed, refresh: false }),
      post({ id: seed, refresh: true }),
    ]);
    assert.equal(cachedRes.status, 200);
    assert.equal(refreshRes.status, 200);
    assert.ok(fixture.requests() > before, "refresh:true must invoke the provider even alongside refresh:false");
  } finally { await app.close(); await runtime.dispose(); await fixture.close(); await rm(root, { recursive: true, force: true }); }
});

test("history browser helper rejects empty error strings and closes session on malformed stdout", async () => {
  const HistoryBrowser = await import("../src/history-browser.js");
  const root = await mkdtemp(join(tmpdir(), "vapora-hb-proto-"));
  const helperScript = join(root, "helper.mjs");
  const nodeBin = join(root, process.platform === "win32" ? "node-helper.exe" : "node-helper");
  await writeFile(helperScript, [
    'import { createInterface } from "node:readline";',
    'process.stdout.write(JSON.stringify({ id: 0, ready: true }) + "\\n");',
    'const rl = createInterface({ input: process.stdin });',
    'rl.on("line", (line) => {',
    '  const msg = JSON.parse(line);',
    '  if (msg.command === "close") { rl.close(); process.exit(0); }',
    '  if (msg.path === "/empty-err") { process.stdout.write(JSON.stringify({ id: msg.id, error: "", status: 200, contents: "ok" }) + "\\n"); return; }',
    '  if (msg.path === "/corrupt") { process.stdout.write("not-json\\n"); return; }',
    '  process.stdout.write(JSON.stringify({ id: msg.id, status: 200, contents: "ok" }) + "\\n");',
    '});',
  ].join("\n"), "utf8");
  if (process.platform === "win32") await copyFile(process.execPath, nodeBin);
  else await symlink(process.execPath, nodeBin);
  await writeFile(join(root, "runtime.json"), JSON.stringify({
    browser: "helper.mjs",
    helper: process.platform === "win32" ? "node-helper.exe" : "node-helper",
    platform: process.platform,
    arch: process.arch,
  }), "utf8");
  try {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const session = yield* HistoryBrowser.open(root, "http://history.local")(seed);
      const emptyErr = yield* session.request("/empty-err").pipe(Effect.result);
      assert.equal(emptyErr._tag, "Failure");
      const badLine = yield* session.request("/corrupt").pipe(Effect.result);
      assert.equal(badLine._tag, "Failure");
      const afterBad = yield* session.request("/ok").pipe(Effect.result);
      assert.equal(afterBad._tag, "Failure");
    })));
  } finally { await rm(root, { recursive: true, force: true }); }
});
