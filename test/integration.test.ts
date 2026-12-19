import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { request as httpRequest } from "node:http";
import { connect } from "node:net";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { unzipSync, strFromU8 } from "fflate";
import { Deferred, Effect, Fiber, Layer, ManagedRuntime, Schema } from "effect";
import { defaults, SteamId, Settings, newPlayer } from "../src/model.js";
import * as Steam from "../src/steam.js";
import * as Storage from "../src/storage.js";
import * as Scanner from "../src/scanner.js";
import * as Analysis from "../src/analysis.js";
import * as Server from "../src/server.js";
import * as Contracts from "../src/contracts.js";
import * as History from "../src/history.js";
import { seed, second, third, fourth, fifth, key, userAgent, steamFixture, player, scan, denseScan } from "./fixtures.js";

const friendPath = "/ISteamUser/GetFriendList/v1/";
const summaryPath = "/ISteamUser/GetPlayerSummaries/v2/";
test("optional Steam observations distinguish incomplete payloads from public empty lists", async () => {
  const fixture = await steamFixture();
  const runtime = ManagedRuntime.make(Steam.layer({ key, requestsPerMinute: 0, baseUrl: fixture.url }));
  const groupsPath = "/ISteamUser/GetUserGroupList/v1/";
  const gamesPath = "/IPlayerService/GetOwnedGames/v1/";
  const groups = () => runtime.runPromise(Effect.gen(function* () { return yield* (yield* Steam.Service).groups(seed); }));
  const games = () => runtime.runPromise(Effect.gen(function* () { return yield* (yield* Steam.Service).games(seed); }));
  try {
    fixture.malformed.set(groupsPath, JSON.stringify({ response: {} }));
    assert.deepEqual(await groups(), { status: "unavailable", values: [] });
    fixture.malformed.set(groupsPath, JSON.stringify({ response: { success: true, groups: [] } }));
    assert.deepEqual(await groups(), { status: "public", values: [] });
    fixture.malformed.set(groupsPath, JSON.stringify({ response: { success: false, groups: [{ gid: "stale" }] } }));
    assert.deepEqual(await groups(), { status: "unavailable", values: [] });
    fixture.malformed.set(gamesPath, JSON.stringify({ response: { game_count: 2 } }));
    assert.deepEqual(await games(), { status: "unavailable", values: [] });
    fixture.malformed.set(gamesPath, JSON.stringify({ response: { game_count: 2, games: [{ appid: 10 }] } }));
    assert.deepEqual(await games(), { status: "unavailable", values: [10] });
    fixture.malformed.set(gamesPath, JSON.stringify({ response: { games: [{ appid: 10 }, { appid: 10 }] } }));
    assert.deepEqual(await games(), { status: "unavailable", values: [10] });
    fixture.malformed.set(gamesPath, JSON.stringify({ response: { game_count: 0 } }));
    assert.deepEqual(await games(), { status: "public", values: [] });
    fixture.malformed.set(gamesPath, JSON.stringify({ response: {} }));
    assert.deepEqual(await games(), { status: "private", values: [] });
    fixture.malformed.set(gamesPath, JSON.stringify({ response: { game_count: -1 } }));
    await assert.rejects(games(), /unexpected response/);
  } finally { await runtime.dispose(); await fixture.close(); }
});
test("network analysis stays interruptible without blocking the server thread or losing a checkpoint", { timeout: 30000 }, async () => {
  const fixture = await steamFixture(); const root = await mkdtemp(join(tmpdir(), "vapora-analysis-cancel-"));
  const runtime = ManagedRuntime.make(Layer.mergeAll(Storage.layer(root), Steam.layer({ key, requestsPerMinute: 0, baseUrl: fixture.url })));
  const observations = denseScan(); let ticks = 0;
  const heartbeat = setInterval(() => { ticks++; }, 10);
  try {
    const report = await runtime.runPromise(Analysis.calculate(observations));
    assert.equal(report.coverage.nodes, 2000); assert.ok(report.edges.length > 50000);
    assert.ok(ticks >= 10, "Analysis must let the window/server event loop run");
    const small = scan([player(seed, [second]), player(second, [seed])]);
    assert.deepEqual(await runtime.runPromise(Analysis.calculate(small)), Analysis.analyze(small));
    await runtime.runPromise(Effect.gen(function* () { yield* (yield* Storage.Service).create(observations); }));
    const analyzing = Deferred.makeUnsafe<void>();
    const fiber = runtime.runFork(Scanner.run(observations, (progress) => {
      if (progress.phase === "Analyzing network") Effect.runSync(Deferred.succeed(analyzing, undefined));
    }));
    await Effect.runPromise(Deferred.await(analyzing));
    await Effect.runPromise(Fiber.interrupt(fiber));
    const saved = await runtime.runPromise(Effect.gen(function* () { return yield* (yield* Storage.Service).read(observations.id); }));
    assert.equal(saved.status, "cancelled"); assert.deepEqual(saved.queue, []);
    assert.deepEqual(saved.players.map((p) => p.friends), observations.players.map((p) => p.friends));
    const completed = await runtime.runPromise(Scanner.run(saved));
    assert.equal(completed.status, "complete");
    assert.equal(fixture.requests.filter((request) => request.path === friendPath).length, 0, "Resume must not repeat collected lists");
  } finally { clearInterval(heartbeat); await runtime.dispose(); await fixture.close(); await rm(root, { recursive: true, force: true }); }
});
test("HTTP provider handles private lists, transient retries, denied keys, and malformed data", async () => {
  const fixture = await steamFixture();
  const runtime = ManagedRuntime.make(Steam.layer({ key, requestsPerMinute: 60000, baseUrl: fixture.url, retryBaseMs: 1 }));
  try {
    fixture.failures.set(friendPath + seed, { status: 429, remaining: 2, retryAfter: "0" });
    const friends = await runtime.runPromise(Effect.gen(function* () { return yield* (yield* Steam.Service).friends(seed); }));
    assert.deepEqual(friends.values, [second, third, fourth]);
    assert.equal(fixture.requests.filter((r) => r.path === friendPath && r.id === seed).length, 3);
    assert.equal((await runtime.runPromise(Effect.gen(function* () { return yield* (yield* Steam.Service).friends(fourth); }))).status, "private");
    assert.equal((await runtime.runPromise(Effect.gen(function* () { return yield* (yield* Steam.Service).groups(seed); }))).status, "unavailable");
    await runtime.runPromise(Effect.gen(function* () { return yield* (yield* Steam.Service).groups(second); }));
    assert.equal(fixture.requests.filter((r) => r.path.includes("GetUserGroupList")).length, 1);
    const summaryCalls = fixture.requests.filter((r) => r.path === summaryPath).length;
    fixture.interruptedBodies.set(summaryPath, 1);
    const summaries = await runtime.runPromise(Effect.gen(function* () { return yield* (yield* Steam.Service).summaries([seed]); }));
    assert.equal(summaries[0]?.steamid, seed);
    assert.equal(summaries[0]?.avatarfull, `${fixture.url}/avatars/${seed}.svg`);
    assert.equal(fixture.requests.filter((r) => r.path === summaryPath).length - summaryCalls, 2);
    fixture.omittedAvatars.add(third);
    const noAvatar = await runtime.runPromise(Effect.gen(function* () { return yield* (yield* Steam.Service).summaries([third]); }));
    assert.equal(noAvatar[0]?.avatarfull, undefined);
    fixture.omittedAvatars.clear();
    fixture.malformed.set(summaryPath, JSON.stringify({ response: { players: [{ steamid: seed, avatarfull: "javascript:alert(1)" }] } }));
    await assert.rejects(runtime.runPromise(Effect.gen(function* () { return yield* (yield* Steam.Service).summaries([seed]); })), /unexpected response/);
    fixture.malformed.clear();
    fixture.malformed.set(summaryPath, '{"invalid":true}');
    await assert.rejects(runtime.runPromise(Effect.gen(function* () { return yield* (yield* Steam.Service).summaries([seed]); })), /unexpected response/);
    fixture.malformed.clear();
    fixture.malformed.set(summaryPath, '{"response":');
    const beforeInvalidJson = fixture.requests.length;
    await assert.rejects(runtime.runPromise(Effect.gen(function* () { return yield* (yield* Steam.Service).summaries([seed]); })), /unexpected response/);
    assert.equal(fixture.requests.length - beforeInvalidJson, 1);
    fixture.malformed.clear();
    fixture.malformed.set("/IPlayerService/GetOwnedGames/v1/", '{"response":{"game_count":1,"games":[{"appid":-1}]}}');
    await assert.rejects(runtime.runPromise(Effect.gen(function* () { return yield* (yield* Steam.Service).games(seed); })), /unexpected response/);
    fixture.malformed.clear();
    fixture.failures.set(friendPath + seed, { status: 503, remaining: 20 });
    const before = fixture.requests.length;
    await assert.rejects(runtime.runPromise(Effect.gen(function* () { return yield* (yield* Steam.Service).friends(seed); })), /503/);
    assert.equal(fixture.requests.length - before, 4);
    assert.ok(fixture.requests.every((r) => r.agent === userAgent));
    const denied = Steam.layer({ key: "bad-key", requestsPerMinute: 60000, baseUrl: fixture.url });
    await assert.rejects(Effect.runPromise(Effect.gen(function* () { return yield* (yield* Steam.Service).summaries([seed]); }).pipe(Effect.provide(denied))), /denied access/);
  } finally { await runtime.dispose(); await fixture.close(); }
});
test("provider pacing applies to every actual request", async () => {
  const fixture = await steamFixture();
  try {
    await Effect.runPromise(Effect.gen(function* () {
      const steam = yield* Steam.Service;
      yield* steam.summaries([seed]); yield* steam.friends(seed);
    }).pipe(Effect.provide(Steam.layer({ key, requestsPerMinute: 120, baseUrl: fixture.url }))));
    assert.ok((fixture.requests[1]?.time ?? 0) - (fixture.requests[0]?.time ?? 0) >= 450);
  } finally { await fixture.close(); }
});
test("zero limits remove the cap and pacing while retaining retries and resumable cancellation", { timeout: 10000 }, async () => {
  const fixture = await steamFixture(); const root = await mkdtemp(join(tmpdir(), "vapora-zero-limits-"));
  const runtime = ManagedRuntime.make(Layer.mergeAll(Storage.layer(root), Steam.layer({ key, requestsPerMinute: 0, baseUrl: fixture.url, retryBaseMs: 1 })));
  try {
    const settings = { ...defaults, maxNodes: 0, requestsPerMinute: 0 };
    const estimate = await runtime.runPromise(Scanner.estimate(seed, settings));
    assert.ok(estimate.estimatedNodes && estimate.estimatedNodes >= 5); assert.equal(estimate.cappedAt, 0);
    fixture.failures.set(friendPath + seed, { status: 429, remaining: 1, retryAfter: "0" });
    const initial = await runtime.runPromise(Scanner.create(seed, settings));
    const progress: Scanner.Progress[] = [];
    const held = fixture.hold(friendPath, second); const fiber = runtime.runFork(Scanner.run(initial, (update) => progress.push(update))); await held;
    assert.equal(progress[0]?.etaSeconds, null);
    assert.ok(progress.some((update) => update.etaSeconds !== null && update.etaSeconds > 0));
    await Effect.runPromise(Fiber.interrupt(fiber)); fixture.release(friendPath, second);
    const saved = await runtime.runPromise(Effect.gen(function* () { return yield* (yield* Storage.Service).read(initial.id); }));
    assert.equal(saved.status, "cancelled"); assert.equal(saved.settings.maxNodes, 0); assert.equal(saved.settings.requestsPerMinute, 0);
    const resumedProgress: Scanner.Progress[] = [];
    const completed = await runtime.runPromise(Scanner.run(saved, (update) => resumedProgress.push(update)));
    assert.equal(resumedProgress[0]?.etaSeconds, null, "Resume must discard the previous attempt's timing");
    assert.equal(resumedProgress.at(-1)?.etaSeconds, null, "Completed scans have no remaining ETA");
    assert.equal(completed.status, "complete"); assert.equal(completed.players.length, 5); assert.equal(completed.truncated, false);
    assert.equal(fixture.failures.get(friendPath + seed)?.remaining, 0);
  } finally { await runtime.dispose(); await fixture.close(); await rm(root, { recursive: true, force: true }); }
});
test("capped scan saves observations, real optional signals, reports, and resumes interrupted frontier", async () => {
  const fixture = await steamFixture();
  const root = await mkdtemp(join(tmpdir(), "vapora-integration-"));
  const runtime = ManagedRuntime.make(Layer.mergeAll(Storage.layer(root), Steam.layer({ key, requestsPerMinute: 60000, baseUrl: fixture.url })));
  try {
    const settings = { ...defaults, maxNodes: 4, depth: 2, includeGroups: true, includeGames: true };
    fixture.omittedBans.add(second);
    fixture.omittedAvatars.add(third);
    const initial = await runtime.runPromise(Scanner.create("https://steamcommunity.com/id/12345", settings));
    assert.equal(initial.seed, seed);
    assert.ok(fixture.requests.some((r) => r.path.includes("ResolveVanityURL")));
    const arrived = fixture.hold(friendPath, second);
    const fiber = runtime.runFork(Scanner.run(initial));
    await arrived;
    await Effect.runPromise(Fiber.interrupt(fiber));
    fixture.release(friendPath, second);
    const saved = await runtime.runPromise(Effect.gen(function* () { return yield* (yield* Storage.Service).read(initial.id); }));
    assert.equal(saved.status, "cancelled");
    assert.equal(saved.players.find((p) => p.id === seed)?.avatar, `${fixture.url}/avatars/${seed}.svg`);
    assert.deepEqual(saved.queue, [second, third, fourth]);
    assert.equal(saved.players.find((p) => p.id === seed)?.friendsStatus, "public");
    const seedCalls = fixture.requests.filter((r) => r.path === friendPath && r.id === seed).length;
    const denied = ManagedRuntime.make(Layer.mergeAll(Storage.layer(root), Steam.layer({ key: "bad-key", requestsPerMinute: 60000, baseUrl: fixture.url })));
    try {
      const friendCalls = fixture.requests.filter((r) => r.path === friendPath).length;
      await assert.rejects(denied.runPromise(Scanner.run(saved)), /denied access/);
      assert.equal(fixture.requests.filter((r) => r.path === friendPath).length, friendCalls);
      const failure = await denied.runPromise(Effect.gen(function* () { return yield* (yield* Storage.Service).read(saved.id); }));
      assert.equal(failure.error, "Steam denied access. Check the API key and this endpoint's permissions.");
      assert.match(await readFile(join(root, "outputs", saved.id, "run.log"), "utf8"), /ApiError: Steam denied access/);
    } finally { await denied.dispose(); }
    const completed = await runtime.runPromise(Scanner.run(saved));
    assert.equal(completed.status, "complete"); assert.equal(completed.players.length, 4); assert.equal(completed.truncated, true);
    assert.equal(fixture.requests.filter((r) => r.path === friendPath && r.id === seed).length, seedCalls);
    assert.ok(!completed.players.some((p) => p.id === fifth));
    assert.equal(completed.players.find((p) => p.id === fourth)?.friendsStatus, "private");
    assert.equal(completed.players.find((p) => p.id === fourth)?.avatar, `${fixture.url}/avatars/${fourth}.svg`);
    assert.equal(completed.players.find((p) => p.id === third)?.avatar, null);
    assert.equal(completed.players.find((p) => p.id === second)?.bansStatus, "unavailable");
    const banCalls = fixture.requests.filter((r) => r.path.includes("GetPlayerBans")).length;
    await runtime.runPromise(Scanner.run(completed));
    assert.equal(fixture.requests.filter((r) => r.path.includes("GetPlayerBans")).length, banCalls);
    const report = Analysis.analyze(completed);
    assert.equal(report.friends.find((f) => f.id === second)?.sharedGames, 2);
    assert.equal(report.friends.find((f) => f.id === second)?.sharedGroups, null);
    assert.ok(report.edges.every((edge) => completed.players.some((p) => p.id === edge.source) && completed.players.some((p) => p.id === edge.target)));
    const json = await readFile(join(root, "outputs", completed.id, "analysis.json"), "utf8");
    assert.deepEqual(Schema.decodeUnknownSync(Schema.fromJsonString(Contracts.Report))(json), report);
    const csv = await readFile(join(root, "outputs", completed.id, "gephi/nodes.csv"), "utf8");
    assert.ok(csv.includes("'=HYPERLINK"));
    assert.ok(!(await readFile(join(root, "outputs", completed.id, "scan.json"), "utf8")).includes(key));
    await runtime.runPromise(Effect.gen(function* () {
      const store = yield* Storage.Service; yield* store.saveProfile("inner-circle", settings);
      assert.deepEqual(yield* store.profile("inner-circle"), settings);
      assert.deepEqual(yield* store.profiles(), ["inner-circle"]);
      assert.equal((yield* store.recent()).runs[0]?.id, completed.id);
    }));
    await assert.rejects(runtime.runPromise(Effect.gen(function* () { return yield* (yield* Storage.Service).profile("../secret"); })));
    await assert.rejects(runtime.runPromise(Effect.gen(function* () { return yield* (yield* Storage.Service).read("../secret"); })));
    const invalid = { ...completed, queue: [fifth] };
    await writeFile(join(root, "outputs", completed.id, "scan.json"), JSON.stringify(invalid));
    await assert.rejects(runtime.runPromise(Effect.gen(function* () { return yield* (yield* Storage.Service).read(completed.id); })), /inconsistent/);
    const healthy = await runtime.runPromise(Scanner.create(seed, settings));
    const recent = await runtime.runPromise(Effect.gen(function* () { return yield* (yield* Storage.Service).recent(); }));
    assert.equal(recent.issues[0]?.id, completed.id);
    assert.equal(recent.runs[0]?.id, healthy.id);
  } finally { await runtime.dispose(); await fixture.close(); await rm(root, { recursive: true, force: true }); }
});
test("local server validates host and origin, protects keys, and runs a complete browser API workflow", async () => {
  const fixture = await steamFixture(); const root = await mkdtemp(join(tmpdir(), "vapora-server-"));
  const server = await Server.start({ root, key: "", port: 0, steamBaseUrl: fixture.url, retryBaseMs: 1 });
  const request = (path: string, payload?: string) => fetch(`${server.origin}${path}`, payload === undefined ? { headers: { "user-agent": userAgent } } : {
    method: "POST", headers: { origin: server.origin, "content-type": "application/json", "user-agent": userAgent }, body: payload,
  });
  const terminalState = async (origin = server.origin) => {
    for (let attempts = 0; attempts < 100; attempts++) {
      const state = Schema.decodeUnknownSync(Contracts.State)(await (await fetch(`${origin}/api/state`, { headers: { "user-agent": userAgent } })).json());
      if (state.job.status !== "running") return state;
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
    }
    throw new Error("The server operation timed out.");
  };
  try {
    assert.equal((await request("/")).status, 200);
    const logo = await request("/vapora.svg");
    assert.equal(logo.status, 200);
    assert.equal(logo.headers.get("content-type"), "image/svg+xml");
    assert.deepEqual(Buffer.from(await logo.arrayBuffer()), await readFile(fileURLToPath(new URL("../../assets/vapora.svg", import.meta.url))));
    assert.equal((await request("/vapora.png")).status, 404);
    assert.equal((await request("/vapora.ico")).headers.get("content-type"), "image/x-icon");
    assert.equal((await request("/placeholder.jpg")).headers.get("content-type"), "image/jpeg");
    assert.equal((await request("/assets/logoextended_old.png")).status, 404);
    const foreignHostStatus = await new Promise<number>((resolve, reject) => {
      const request = httpRequest(`${server.origin}/api/state`, { headers: { host: "evil.test", "user-agent": userAgent } }, (response) => {
        response.resume(); response.once("end", () => resolve(response.statusCode ?? 0));
      });
      request.once("error", reject); request.end();
    });
    assert.equal(foreignHostStatus, 403);
    assert.equal((await fetch(`${server.origin}/api/key`, { method: "POST", headers: { "content-type": "application/json", origin: "https://evil.test", "user-agent": userAgent }, body: JSON.stringify({ key, remember: false }) })).status, 403);
    assert.equal((await request("/api/key", JSON.stringify({ key: "b".repeat(32), remember: false }))).status, 400);
    assert.equal((await (await request("/api/state")).json()).hasKey, false);
    assert.equal((await request("/api/key", JSON.stringify({ key, remember: false }))).status, 200);
    assert.equal((await request("/api/key", JSON.stringify({ key: "b".repeat(32), remember: false }))).status, 400);
    assert.equal((await (await request("/api/state")).json()).hasKey, true);
    assert.ok(!(await (await request("/api/state")).text()).includes(key));
    const target = await request("/api/target", JSON.stringify({ target: seed, settings: defaults }));
    assert.equal(target.status, 200);
    assert.equal((await target.json()).avatar, `${fixture.url}/avatars/${seed}.svg`);
    assert.equal((await (await request("/api/state")).json()).runs.length, 0);
    const settings = { ...defaults, depth: 1, maxNodes: 3 };
    assert.equal((await request("/api/profiles", JSON.stringify({ name: "test", settings }))).status, 200);
    assert.deepEqual(await (await request("/api/profiles/test")).json(), settings);
    const failed = [];
    for (const target of ["https://evil.test/id/a", "https://steamcommunity.com/profiles/alice"]) {
      assert.equal((await request("/api/scan", JSON.stringify({ target, settings }))).status, 202);
      const state = await terminalState();
      assert.equal(state.job.status, "failed"); assert.equal(state.job.id, null);
      assert.equal(state.job.error, target.includes("evil.test") ? "Only steamcommunity.com profile URLs are accepted." : "The profile URL must contain a SteamID64.");
      assert.ok(state.job.operationId); failed.push(state.job.operationId);
    }
    assert.notEqual(failed[0], failed[1]);
    const anotherSession = await Server.start({ root, key, port: 0, steamBaseUrl: fixture.url });
    try {
      await fetch(`${anotherSession.origin}/api/scan`, { method: "POST", headers: { origin: anotherSession.origin, "content-type": "application/json", "user-agent": userAgent }, body: JSON.stringify({ target: "https://evil.test/id/a", settings }) });
      const failure = await terminalState(anotherSession.origin);
      assert.equal(failure.job.status, "failed"); assert.ok(failure.job.operationId);
      assert.ok(!failed.includes(failure.job.operationId));
    } finally { await anotherSession.close(); }
    const arrived = fixture.hold(friendPath, seed);
    assert.equal((await request("/api/scan", JSON.stringify({ target: seed, settings }))).status, 202);
    await arrived;
    assert.equal((await request("/api/scan", JSON.stringify({ target: seed, settings }))).status, 400);
    assert.equal((await request("/api/analyze", JSON.stringify({ id: "20261006T120000Z-123456789abc", ranking: { topN: 5, countBaseline: 50, locationAggregation: "product", locationBaseline: 100, hubPercentile: .99, weights: defaults.weights } }))).status, 400);
    assert.equal((await request("/api/rebuild", JSON.stringify({ id: "20261006T120000Z-123456789abc" }))).status, 400);
    assert.equal((await request("/api/cancel", "{}")).status, 200);
    fixture.release(friendPath, seed);
    const state = Schema.decodeUnknownSync(Contracts.State)(await (await request("/api/state")).json());
    assert.equal(state.job.status, "cancelled"); assert.ok(state.job.id);
    assert.equal((await request("/api/resume", JSON.stringify({ id: state.job.id }))).status, 202);
    const current = await terminalState();
    assert.equal(current.job.status, "complete", current.job.error ?? "run timed out");
    assert.notEqual(current.job.operationId, state.job.operationId);
    const view = Schema.decodeUnknownSync(Contracts.RunView)(await (await request(`/api/runs/${current.job.id}`)).json());
    assert.equal(view.scan.players.length, 3);
    assert.equal(view.scan.players.find((p) => p.id === seed)?.avatar, `${fixture.url}/avatars/${seed}.svg`);
    assert.equal(current.runs.find((run) => run.id === current.job.id)?.avatar, `${fixture.url}/avatars/${seed}.svg`);
    assert.equal((await request(`/api/download?id=${current.job.id}&file=gephi%2Fnodes.csv`)).status, 200);
    assert.equal((await request(`/api/download?id=${current.job.id}&file=..%2F.env`)).status, 404);
    assert.equal((await request("/api/history", JSON.stringify({ runId: current.job.id, contents: JSON.stringify({ steamID64: seed, lastChecked: 1000,
      historic: { friends: [{ Friend: fourth, Name: "Known outside friend", FriendDate: 500 }, { Friend: second, Name: "Older Bob", FriendDate: 500 }] } }) }))).status, 200);
    assert.equal((await request(`/api/download?id=${current.job.id}&file=history.json`)).status, 200);
    const attached = Schema.decodeUnknownSync(Contracts.RunView)(await (await request(`/api/runs/${current.job.id}`)).json());
    assert.equal(attached.history?.profile.steamID64, seed);
    const disabledArchive = unzipSync(new Uint8Array(await (await request(`/api/obsidian?id=${view.scan.id}`)).arrayBuffer()));
    assert.match(strFromU8(disabledArchive[`Profiles/${seed}.md`]!), /groups_status: "disabled"/);
    assert.match(strFromU8(disabledArchive[`Profiles/${seed}.md`]!), /games_status: "disabled"/);
    const hostileName = '<img src=x> [[Bad]] | # "quoted"\nline';
    await writeFile(join(root, "outputs", view.scan.id, "scan.json"), JSON.stringify({ ...view.scan, settings: { ...view.scan.settings, includeGroups: true, includeGames: true },
      players: view.scan.players.map((player) => player.id === seed ? { ...player, name: hostileName, groupsStatus: "unavailable", gamesStatus: "private" } : { ...player, groupsStatus: "public", gamesStatus: "public" }) }));
    const checkpoint = await readFile(join(root, "outputs", view.scan.id, "scan.json"));
    const beforeExport = fixture.requests.length;
    const download = await request(`/api/obsidian?id=${view.scan.id}`);
    assert.equal(download.status, 200); assert.equal(download.headers.get("content-type"), "application/zip");
    assert.match(download.headers.get("content-disposition") ?? "", /obsidian.zip/);
    const notes = unzipSync(new Uint8Array(await download.arrayBuffer()));
    assert.ok(notes["Vapora.md"]); assert.ok(notes["History.md"]);
    assert.match(strFromU8(notes[`Profiles/${seed}.md`]!), /steam_id: "765611/);
    const targetNote = strFromU8(notes[`Profiles/${seed}.md`]!);
    assert.ok(targetNote.includes(`name: ${JSON.stringify(hostileName)}`));
    assert.match(targetNote, /groups_status: "unavailable"/); assert.match(targetNote, /games_status: "private"/);

    assert.ok(!targetNote.replace(/^---\n[\s\S]*?\n---\n/, "").includes("<img"));
    assert.ok(!notes["Bad.md"]);

    const outside = view.report.friends.find((friend) => !view.scan.players.some((player) => player.id === friend.id));
    assert.ok(outside); assert.match(strFromU8(notes[`Profiles/${outside.id}.md`]!), /Outside admitted graph/);
    assert.match(strFromU8(notes[`Profiles/${outside.id}.md`]!), /VAC bans: Unknown/);
    assert.match(strFromU8(notes[`Profiles/${fourth}.md`]!), /name: "Known outside friend"/);
    assert.match(strFromU8(notes["Vapora.md"]!), new RegExp(`\\[\\[Profiles/${fourth}\\|Known outside friend\\]\\]`));
    assert.ok(strFromU8(notes[`Profiles/${second}.md`]!).includes(`name: ${JSON.stringify(view.scan.players.find((player) => player.id === second)?.name)}`));
    for (const bytes of Object.values(notes)) {
      const contents = strFromU8(bytes); assert.ok(!contents.includes(key));
      for (const link of contents.replace(/^---\n[\s\S]*?\n---\n/, "").matchAll(/\[\[([^|\]]+)(?:\|[^\]]*)?\]\]/g)) assert.ok(notes[`${link[1]}.md`], `Broken vault link: ${link[1]}`);
    }
    assert.equal(fixture.requests.length, beforeExport);
    assert.deepEqual(await readFile(join(root, "outputs", view.scan.id, "scan.json")), checkpoint);
    assert.equal((await request("/api/obsidian?id=..%2F.env")).status, 400);
    for (const visibility of ["pending", "unavailable"] as const) {
      const partial = { ...view.scan, status: "cancelled", queue: [second],
        players: view.scan.players.map((player) => player.id === second ? { ...newPlayer(second, player.level, view.scan.settings), visibility } : player) };
      await writeFile(join(root, "outputs", view.scan.id, "scan.json"), JSON.stringify(partial));
      const partialArchive = unzipSync(new Uint8Array(await (await request(`/api/obsidian?id=${view.scan.id}`)).arrayBuffer()));
      assert.match(strFromU8(partialArchive[`Profiles/${second}.md`]!), /name: "Older Bob"/);
      assert.ok(strFromU8(partialArchive[`Profiles/${second}.md`]!).includes(`profile: "${visibility}"`));
    }
    // An observed persona can legitimately equal its Steam ID; history must not replace it.
    await writeFile(join(root, "outputs", view.scan.id, "scan.json"), JSON.stringify({ ...view.scan,
      players: view.scan.players.map((player) => player.id === second ? { ...player, name: second } : player) }));
    const numericArchive = unzipSync(new Uint8Array(await (await request(`/api/obsidian?id=${view.scan.id}`)).arrayBuffer()));
    assert.ok(strFromU8(numericArchive[`Profiles/${second}.md`]!).includes(`name: "${second}"`));
    assert.equal(fixture.requests.length, beforeExport);

    // A failed cancellation save must surface its storage error instead of claiming success.
    const blocked = fixture.hold(friendPath, seed);
    await request("/api/scan", JSON.stringify({ target: seed, settings })); await blocked;
    const active = Schema.decodeUnknownSync(Contracts.State)(await (await request("/api/state")).json());
    assert.ok(active.job.id);
    const blockedCheckpoint = join(root, "outputs", active.job.id, "scan.json");
    await rm(blockedCheckpoint); await mkdir(blockedCheckpoint);
    await request("/api/cancel", "{}"); fixture.release(friendPath, seed);
    const saveFailure = Schema.decodeUnknownSync(Contracts.State)(await (await request("/api/state")).json());
    assert.equal(saveFailure.job.status, "failed"); assert.match(saveFailure.job.error ?? "", /Could not replace .*scan\.json/);

  } finally { await server.close(); await fixture.close(); await rm(root, { recursive: true, force: true }); }
});
test("server shutdown closes browser preconnections without waiting for an HTTP request", async () => {
  const root = await mkdtemp(join(tmpdir(), "vapora-shutdown-"));
  const server = await Server.start({ root, key: "", port: 0 });
  const socket = connect({ host: "127.0.0.1", port: Number(new URL(server.origin).port) });
  let closing: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await once(socket, "connect");
    // Closing a TCP preconnection can report a reset instead of a clean EOF.
    socket.once("error", (error: NodeJS.ErrnoException) => assert.equal(error.code, "ECONNRESET"));
    closing = server.close();
    await Promise.race([closing, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("An unused browser connection blocked shutdown.")), 1000);
    })]);
    await assert.rejects(fetch(server.origin, { headers: { "user-agent": userAgent } }));
  } finally {
    clearTimeout(timer); socket.destroy();
    await (closing ?? server.close());
    await rm(root, { recursive: true, force: true });
  }
});
test("saved rankings change without Steam authority or collection and attached history survives reopening", async () => {
  const root = await mkdtemp(join(tmpdir(), "vapora-ranking-")); const fixture = await steamFixture();
  const runtime = ManagedRuntime.make(Storage.layer(root));
  const observations = scan([
    player(seed, [second, third], { groups: ["common"], groupsStatus: "public" }),
    player(second, [seed, third], { groups: [], groupsStatus: "public" }),
    player(third, [seed], { groups: ["common"], groupsStatus: "public" }),
  ], { ...defaults, includeGroups: true, skipPrivate: true });
  await runtime.runPromise(Effect.gen(function* () { const store = yield* Storage.Service; yield* store.create(observations); yield* Analysis.exportRun(observations); }));
  const server = await Server.start({ root, key: "", port: 0, steamBaseUrl: fixture.url });
  const post = (path: string, payload: string) => fetch(`${server.origin}${path}`, { method: "POST", headers: { origin: server.origin, "content-type": "application/json", "user-agent": userAgent }, body: payload });
  const get = (path: string) => fetch(`${server.origin}${path}`, { headers: { "user-agent": userAgent } });
  try {
    const ranking = { topN: 5, countBaseline: 25, locationAggregation: "sum", locationBaseline: 200, hubPercentile: .5, weights: { mutual: 0, jaccard: 0, groups: 4, games: 0 } };
    assert.equal((await get(`/api/runs/${observations.id}`)).status, 200);
    const history = { steamID64: seed, name: "Saved history", lastChecked: 1000, historic: {
      friends: [{ Friend: third, Name: "Third", FriendDate: 100, countryCode: "ES", cityID: 1 }],
      comments: [{ ID: "friend-comment", Commenter: third, Timestamp: 500, Message: "hello" }],
    } };
    const imported = await post("/api/history", JSON.stringify({ runId: observations.id, contents: JSON.stringify(history) }));
    assert.equal(imported.status, 200);
    const beforeRanking = Schema.decodeUnknownSync(History.HistoryReport)(await imported.json());
    const cacheOnly = { ...history, historic: { ...history.historic, comments: [...history.historic.comments,
      { ID: "cache-only-1", Commenter: third, Timestamp: 600, Message: "Cache-only capture" },
      { ID: "cache-only-2", Commenter: third, Timestamp: 700, Message: "Second cache-only comment" },
    ] } };
    assert.equal((await post("/api/history", JSON.stringify({ contents: JSON.stringify(cacheOnly) }))).status, 200);
    assert.deepEqual(JSON.parse(await readFile(join(root, "outputs", observations.id, "history.json"), "utf8")), beforeRanking);
    const result = await post("/api/analyze", JSON.stringify({ id: observations.id, ranking })); assert.equal(result.status, 200);
    const view = Schema.decodeUnknownSync(Contracts.RunView)(await result.json());
    assert.equal(view.report.friends[0]?.id, third);
    assert.deepEqual(view.scan.players, observations.players);
    assert.deepEqual(view.scan.settings, { ...observations.settings, ...ranking });
    assert.equal(view.history?.friends[0]?.durationSeconds, 900);
    assert.equal(view.history?.sources.length, 2);
    assert.ok(view.history?.comments.some((comment) => comment.message === "Cache-only capture"));
    assert.notEqual(view.history?.commenters[0]?.index, beforeRanking.commenters[0]?.index);
    assert.notEqual(view.history?.locations[0]?.index, beforeRanking.locations[0]?.index);
    assert.deepEqual(JSON.parse(await readFile(join(root, "outputs", observations.id, "history.json"), "utf8")), view.history);
    const persisted = await runtime.runPromise(Effect.gen(function* () { return yield* (yield* Storage.Service).read(observations.id); }));
    assert.deepEqual(persisted.settings, view.scan.settings);
    const exported = Schema.decodeUnknownSync(Schema.fromJsonString(Contracts.Report))(await readFile(join(root, "outputs", observations.id, "analysis.json"), "utf8"));
    assert.deepEqual(exported, view.report);
    const rankedCsv = await readFile(join(root, "outputs", observations.id, "probable-friends.csv"), "utf8");
    assert.ok(rankedCsv.split('\r\n')[1]?.startsWith(third));
    const reopened = Schema.decodeUnknownSync(Contracts.RunView)(await (await get(`/api/runs/${observations.id}`)).json());
    assert.deepEqual(reopened.history, view.history);
    const checkpointPath = join(root, "outputs", observations.id, "scan.json");
    const checkpoint = await readFile(checkpointPath);
    const analysisPath = join(root, "outputs", observations.id, "analysis.json");
    await writeFile(analysisPath, "outdated export");
    const rebuilt = await post("/api/rebuild", JSON.stringify({ id: observations.id })); assert.equal(rebuilt.status, 200);
    const rebuiltView = Schema.decodeUnknownSync(Contracts.RunView)(await rebuilt.json());
    assert.deepEqual(rebuiltView, reopened);
    assert.deepEqual(await readFile(checkpointPath), checkpoint);
    assert.deepEqual(JSON.parse(await readFile(analysisPath, "utf8")), reopened.report);
    // A real filesystem failure must preserve the checkpoint and remain visible to the user.
    await rm(analysisPath); await mkdir(analysisPath);
    const failedRebuild = await post("/api/rebuild", JSON.stringify({ id: observations.id })); assert.equal(failedRebuild.status, 400);
    assert.match((await failedRebuild.json()).error, /EISDIR|EACCES|EPERM/);
    assert.deepEqual(await readFile(checkpointPath), checkpoint);
    await rm(analysisPath, { recursive: true });
    assert.equal((await post("/api/analyze", JSON.stringify({ id: observations.id, ranking: { ...ranking, hubPercentile: 0 } }))).status, 400);
    const otherAccount = History.view(await Effect.runPromise(History.parse(JSON.stringify({ ...history, steamID64: second }))));
    const mismatchedContents = JSON.stringify(otherAccount);
    await writeFile(join(root, "outputs", observations.id, "history.json"), mismatchedContents);
    const cacheBeforeMismatch = await readFile(join(root, "history", `${seed}.json`), "utf8");
    const mismatchedAttachment = Schema.decodeUnknownSync(Contracts.RunView)(await (await get(`/api/runs/${observations.id}`)).json());
    assert.equal(mismatchedAttachment.history, null); assert.match(mismatchedAttachment.historyError ?? "", /another Steam account/);
    assert.deepEqual(mismatchedAttachment.scan, persisted);
    assert.equal(await readFile(join(root, "outputs", observations.id, "history.json"), "utf8"), mismatchedContents);
    assert.equal(await readFile(join(root, "history", `${seed}.json`), "utf8"), cacheBeforeMismatch);
    await writeFile(join(root, "outputs", observations.id, "history.json"), "invalid history");
    const damagedAttachment = Schema.decodeUnknownSync(Contracts.RunView)(await (await get(`/api/runs/${observations.id}`)).json());
    assert.deepEqual(damagedAttachment.scan.settings, persisted.settings);
    assert.equal(damagedAttachment.history, null); assert.match(damagedAttachment.historyError ?? "", /invalid/);
    assert.equal(await readFile(join(root, "outputs", observations.id, "history.json"), "utf8"), "invalid history");
    assert.equal((await post("/api/analyze", JSON.stringify({ id: observations.id, ranking: { topN: 5, countBaseline: 50, locationAggregation: "product", locationBaseline: 100, hubPercentile: .9, weights: defaults.weights } }))).status, 400);
    const afterFailure = await runtime.runPromise(Effect.gen(function* () { return yield* (yield* Storage.Service).read(observations.id); }));
    assert.deepEqual(afterFailure.settings, persisted.settings);
    await writeFile(join(root, "outputs", observations.id, "history.json"), JSON.stringify(view.history));
    const cachePath = join(root, "history", `${seed}.json`);
    await writeFile(cachePath, "invalid account history");
    const damagedCache = Schema.decodeUnknownSync(Contracts.RunView)(await (await get(`/api/runs/${observations.id}`)).json());
    assert.equal(damagedCache.history, null); assert.match(damagedCache.historyError ?? "", /invalid/);
    assert.deepEqual(damagedCache.scan.players, observations.players);
    assert.equal(await readFile(cachePath, "utf8"), "invalid account history");
    assert.deepEqual(JSON.parse(await readFile(join(root, "outputs", observations.id, "history.json"), "utf8")), view.history);
    await runtime.runPromise(Effect.gen(function* () { yield* (yield* Storage.Service).save({ ...persisted, status: "cancelled" }); }));
    assert.equal((await post("/api/analyze", JSON.stringify({ id: observations.id, ranking }))).status, 400);
    assert.equal((await post("/api/rebuild", JSON.stringify({ id: observations.id }))).status, 400);
    assert.deepEqual(fixture.requests, []);
  } finally { await server.close(); await runtime.dispose(); await fixture.close(); await rm(root, { recursive: true, force: true }); }
});
test("recreated account cache preserves run-only original captures and comment versions", async () => {
  const root = await mkdtemp(join(tmpdir(), "vapora-history-merge-"));
  const runtime = ManagedRuntime.make(Storage.layer(root)); const observations = scan([player(seed, [])]);
  const oldContents = JSON.stringify({ steamID64: seed, lastChecked: 1000, customField: "keep", historic: { comments: [{ ID: "shared", Message: "before" }] } });
  const old = History.view(await Effect.runPromise(History.parse(oldContents)));
  await runtime.runPromise(Effect.gen(function* () {
    const store = yield* Storage.Service; yield* store.create(observations);
    yield* store.writeArtifact(observations.id, "history.json", JSON.stringify(old));
  }));
  const server = await Server.start({ root, key: "", port: 0 });
  const get = () => fetch(`${server.origin}/api/runs/${observations.id}`, { headers: { "user-agent": userAgent } });
  try {
    const withoutCache = Schema.decodeUnknownSync(Contracts.RunView)(await (await get()).json());
    assert.equal(withoutCache.history?.sources[0]?.contents, oldContents);
    const recentContents = JSON.stringify({ steamID64: seed, lastChecked: 2000, historic: { comments: [{ ID: "shared", Message: "after" }] } });
    const imported = await fetch(`${server.origin}/api/history`, { method: "POST", headers: { origin: server.origin, "content-type": "application/json", "user-agent": userAgent }, body: JSON.stringify({ contents: recentContents }) });
    assert.equal(imported.status, 200);
    const merged = Schema.decodeUnknownSync(Contracts.RunView)(await (await get()).json());
    assert.equal(merged.historyError, null);
    assert.deepEqual(merged.history?.sources.map((source) => source.contents), [oldContents, recentContents]);
    assert.equal(merged.history?.comments.length, 1); assert.equal(merged.history?.comments[0]?.message, "after");
    assert.equal(merged.history?.comments[0]?.versions.length, 2);
    assert.equal(merged.history?.sources[0]?.snapshots[0]?.fields.customField, "keep");
    assert.deepEqual(JSON.parse(await readFile(join(root, "outputs", observations.id, "history.json"), "utf8")), merged.history);
    assert.deepEqual(Schema.decodeUnknownSync(Contracts.RunView)(await (await get()).json()).history, merged.history);
    const wrongCache = JSON.stringify(History.view(await Effect.runPromise(History.parse(JSON.stringify({ steamID64: second, lastChecked: 3000, historic: {} })))));
    await writeFile(join(root, "history", `${seed}.json`), wrongCache);
    await assert.rejects(runtime.runPromise(Effect.gen(function* () { return yield* (yield* Storage.Service).accountHistory(seed); })), /Cached history belongs to another Steam account/);
    const mismatched = Schema.decodeUnknownSync(Contracts.RunView)(await (await get()).json());
    assert.equal(mismatched.history, null); assert.match(mismatched.historyError ?? "", /Cached history belongs to another Steam account/);
    assert.deepEqual(JSON.parse(await readFile(join(root, "outputs", observations.id, "history.json"), "utf8")), merged.history);
    assert.equal(await readFile(join(root, "history", `${seed}.json`), "utf8"), wrongCache);
    const foreign = History.view(await Effect.runPromise(History.parse(JSON.stringify({ steamID64: second, historic: {} }))));
    const mixed = JSON.stringify({ ...merged.history, sources: [...merged.history?.sources ?? [], ...foreign.sources] });
    await writeFile(join(root, "history", `${seed}.json`), mixed);
    await assert.rejects(runtime.runPromise(Effect.gen(function* () { return yield* (yield* Storage.Service).accountHistory(seed); })), /invalid/);
    const hiddenAccount = Schema.decodeUnknownSync(Contracts.RunView)(await (await get()).json());
    assert.equal(hiddenAccount.history, null); assert.match(hiddenAccount.historyError ?? "", /invalid/);
    assert.equal(await readFile(join(root, "history", `${seed}.json`), "utf8"), mixed);
    assert.deepEqual(JSON.parse(await readFile(join(root, "outputs", observations.id, "history.json"), "utf8")), merged.history);
  } finally { await server.close(); await runtime.dispose(); await rm(root, { recursive: true, force: true }); }
});
test("desktop key storage exposes capabilities, retains authority on save failure and forgets without Steam calls", async () => {
  const root = await mkdtemp(join(tmpdir(), "vapora-key-storage-")); const fixture = await steamFixture();
  const keyPath = join(root, "steam-key.enc"); await writeFile(keyPath, "encrypted fixture");
  const save = async (candidate: string | null) => {
    if (candidate === null) await rm(keyPath, { force: true });
    else await writeFile(join(root, "missing-directory", "steam-key.enc"), candidate);
  };
  let server = await Server.start({ root, key, port: 0, steamBaseUrl: fixture.url, keyStorage: { available: true, remembered: true, save } });
  type KeyStorageAction = { key: string; remember: boolean } | { target: string; settings: Settings } | Record<string, never>;
  const post = (path: string, payload: KeyStorageAction) => fetch(server.origin + path, { method: "POST", headers: { origin: server.origin, "content-type": "application/json", "user-agent": userAgent }, body: JSON.stringify(payload) });
  const state = async () => Schema.decodeUnknownSync(Contracts.State)(await (await fetch(server.origin + "/api/state", { headers: { "user-agent": userAgent } })).json());
  try {
    assert.equal((await post("/api/key", { key: "b".repeat(32), remember: true })).status, 400);
    assert.equal((await readFile(keyPath, "utf8")), "encrypted fixture");
    const failed = await post("/api/key", { key, remember: true }); assert.equal(failed.status, 400);
    assert.deepEqual((await state()).keyStorage, { available: true, remembered: true });
    assert.equal((await post("/api/target", { target: seed, settings: defaults })).status, 200);
    const requests = fixture.requests.length;
    assert.equal((await post("/api/key/forget", {})).status, 200);
    assert.equal(fixture.requests.length, requests);
    assert.equal((await state()).hasKey, true);
    await assert.rejects(readFile(keyPath));
    await server.close();
    server = await Server.start({ root, key, port: 0, steamBaseUrl: fixture.url, keyStorage: { available: false, remembered: false, save } });
    const denied = await post("/api/key", { key, remember: true }); assert.equal(denied.status, 400);
    assert.match((await denied.json()).error, /Secure key storage is unavailable/);
    assert.equal(fixture.requests.length, requests);
    assert.equal((await post("/api/key", { key, remember: false })).status, 200);
    assert.deepEqual((await state()).keyStorage, { available: false, remembered: false });
  } finally { await server.close(); await fixture.close(); await rm(root, { recursive: true, force: true }); }
});
test("private-profile policy survives resume and retains incoming evidence without collecting skipped accounts", async () => {
  const fixture = await steamFixture();
  const root = await mkdtemp(join(tmpdir(), "vapora-private-"));
  const runtime = ManagedRuntime.make(Layer.mergeAll(Storage.layer(root), Steam.layer({ key, requestsPerMinute: 60000, baseUrl: fixture.url })));
  const read = (id: string) => runtime.runPromise(Effect.gen(function* () { return yield* (yield* Storage.Service).read(id); }));
  try {
    fixture.privateProfiles.add(second);
    fixture.omittedVisibility.add(third);
    const settings = { ...defaults, depth: 5, skipPrivate: true, includeGroups: true, includeGames: true };
    const initial = await runtime.runPromise(Scanner.create(seed, settings));
    const arrived = fixture.hold(friendPath, third);
    const fiber = runtime.runFork(Scanner.run(initial));
    await arrived;
    await Effect.runPromise(Fiber.interrupt(fiber));
    fixture.release(friendPath, third);
    const saved = await read(initial.id);
    assert.equal(saved.settings.skipPrivate, true);
    assert.equal(saved.players.find((p) => p.id === second)?.friendsStatus, "skipped");
    assert.deepEqual(saved.queue, [third, fourth]);
    const completed = await runtime.runPromise(Scanner.run(saved));
    const skipped = completed.players.find((p) => p.id === second);
    assert.equal(skipped?.bansStatus, "skipped");
    assert.equal(skipped?.groupsStatus, "skipped");
    assert.equal(skipped?.gamesStatus, "skipped");
    assert.ok(!fixture.requests.some((r) => r.path !== summaryPath && r.ids.includes(second)));
    assert.ok(!completed.players.some((p) => p.id === fifth));
    assert.equal(completed.players.find((p) => p.id === third)?.visibility, "unavailable");
    assert.equal(completed.players.find((p) => p.id === third)?.friendsStatus, "public");
    assert.equal(completed.players.find((p) => p.id === fourth)?.visibility, "public");
    assert.equal(completed.players.find((p) => p.id === fourth)?.friendsStatus, "private");
    assert.equal(completed.players.find((p) => p.id === fourth)?.gamesStatus, "public");
    const report = Analysis.analyze(completed);
    assert.equal(report.coverage.skippedLists, 1);
    assert.equal(report.friends.find((p) => p.id === second)?.mutual, 1);
    assert.equal(report.friends.find((p) => p.id === second)?.jaccard, null);
    assert.ok(report.edges.some((e) => e.source === second && e.target === third));
    assert.equal((await read(initial.id)).players.find((p) => p.id === second)?.friendsStatus, "skipped");
    fixture.privateProfiles.add(seed);
    const before = fixture.requests.length;
    const privateSeed = await runtime.runPromise(Scanner.run(await runtime.runPromise(Scanner.create(seed, settings))));
    assert.equal(privateSeed.status, "complete");
    assert.equal(privateSeed.players[0]?.friendsStatus, "skipped");
    assert.ok(fixture.requests.slice(before).every((r) => r.path === summaryPath));
    const estimate = await runtime.runPromise(Scanner.estimate(seed, settings));
    assert.equal(estimate.available, false);
    assert.match(estimate.note ?? "", /skipped/);
    fixture.privateProfiles.delete(seed);
    const sampleStart = fixture.requests.length;
    const sampled = await runtime.runPromise(Scanner.estimate(seed, settings));
    assert.match(sampled.note ?? "", /not the full depth 5/);
    assert.ok(!fixture.requests.slice(sampleStart).some((r) => r.path === friendPath && r.id === second));
    fixture.privateProfiles.add(seed);
    fixture.omittedVisibility.delete(third); fixture.omittedSummaries.add(third);
    const unrestricted = await runtime.runPromise(Scanner.run(await runtime.runPromise(Scanner.create(seed, { ...settings, skipPrivate: false }))));
    assert.equal(unrestricted.players.find((p) => p.id === second)?.friendsStatus, "public");
    assert.ok(unrestricted.players.some((p) => p.id === fifth));
    assert.equal(unrestricted.players.find((p) => p.id === seed)?.friendsStatus, "public");
    assert.equal(unrestricted.players.find((p) => p.id === third)?.visibility, "unavailable");
    assert.equal(unrestricted.players.find((p) => p.id === third)?.friendsStatus, "public");
  } finally { await runtime.dispose(); await fixture.close(); await rm(root, { recursive: true, force: true }); }
});
test("depth 4 and 5 reach the selected frontier and query boundary lists without admitting beyond it", async () => {
  const fixture = await steamFixture();
  const root = await mkdtemp(join(tmpdir(), "vapora-depth-"));
  const runtime = ManagedRuntime.make(Layer.mergeAll(Storage.layer(root), Steam.layer({ key, requestsPerMinute: 60000, baseUrl: fixture.url })));
  try {
    const chain = [seed, second, third, fifth, "76561197960265734", "76561197960265735", "76561197960265736"].map((id) => Schema.decodeUnknownSync(SteamId)(id));
    chain.forEach((id, index) => fixture.friends.set(id, chain.slice(index + 1, index + 2)));
    for (const depth of [4, 5]) {
      const completed = await runtime.runPromise(Scanner.run(await runtime.runPromise(Scanner.create(seed, { ...defaults, depth }))));
      assert.deepEqual(completed.players.map((p) => [p.id, p.level]), chain.slice(0, depth + 1).map((id, level) => [id, level]));
      assert.equal(completed.players.at(-1)?.friendsStatus, "public");
      assert.ok(!completed.players.some((p) => p.id === chain[depth + 1]));
    }
  } finally { await runtime.dispose(); await fixture.close(); await rm(root, { recursive: true, force: true }); }
});
test("CLI commands work from a fresh root and reject invalid input with a nonzero exit", async () => {
  const root = await mkdtemp(join(tmpdir(), "vapora-cli-")); const execute = promisify(execFile);
  try {
    const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
    assert.match((await execute(process.execPath, [cli, "--help"])).stdout, /resume RUN_ID/);
    const untouched = join(root, "must-not-exist");
    for (const args of [["profile-save", "extra", "unexpected"], ["recent", "unexpected"], ["profiles", "unexpected"], ["serve", "unexpected"], ["scan", seed, second]]) {
      await assert.rejects(execute(process.execPath, [cli, ...args, "--root", untouched], { timeout: 5000 }), /accepts .*arguments?/);
    }
    await assert.rejects(readFile(join(untouched, "profiles", "extra.json")), { code: "ENOENT" });
    assert.match((await execute(process.execPath, [cli, "profile-save", "tiny", "--root", root, "--max-nodes", "1", "--depth", "5", "--skip-private"])).stdout, /Saved profile tiny/);
    const settings = Schema.decodeUnknownSync(Schema.fromJsonString(Settings))(await readFile(join(root, "profiles", "tiny.json"), "utf8"));
    assert.equal(settings.depth, 5); assert.equal(settings.skipPrivate, true);
    await execute(process.execPath, [cli, "profile-save", "uncapped", "--root", root, "--max-nodes", "0", "--rpm", "0"]);
    const uncapped = Schema.decodeUnknownSync(Schema.fromJsonString(Settings))(await readFile(join(root, "profiles", "uncapped.json"), "utf8"));
    assert.equal(uncapped.maxNodes, 0); assert.equal(uncapped.requestsPerMinute, 0);
    assert.match((await execute(process.execPath, [cli, "profiles", "--root", root])).stdout, /tiny/);
    await assert.rejects(execute(process.execPath, [cli, "profile-save", "bad", "--root", root, "--depth", "20"]), /Invalid settings/);
    await assert.rejects(execute(process.execPath, [cli, "unknown", "--root", root]), /Unknown command/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
test("CLI history imports preserve run-only captures and reject invalid saved history before either write", async () => {
  const root = await mkdtemp(join(tmpdir(), "vapora-cli-history-")); const execute = promisify(execFile);
  const runtime = ManagedRuntime.make(Storage.layer(root)); const observations = scan([player(seed, [])]);
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url)); const inputPath = join(root, "import.json");
  const attachmentPath = join(root, "outputs", observations.id, "history.json"); const cachePath = join(root, "history", `${seed}.json`);
  const oldContents = JSON.stringify({ steamID64: seed, lastChecked: 1000, historic: { comments: [{ ID: "shared", Message: "before" }] } });
  const recentContents = JSON.stringify({ steamID64: seed, lastChecked: 2000, historic: { comments: [{ ID: "shared", Message: "after" }] } });
  const old = History.view(await Effect.runPromise(History.parse(oldContents)));
  try {
    await runtime.runPromise(Effect.gen(function* () {
      const store = yield* Storage.Service; yield* store.create(observations);
      yield* store.writeArtifact(observations.id, "history.json", JSON.stringify(old));
    }));
    await writeFile(inputPath, recentContents);
    const importHistory = () => execute(process.execPath, [cli, "history", inputPath, "--run", observations.id, "--root", root]);
    await importHistory();
    const merged = Schema.decodeUnknownSync(Schema.fromJsonString(History.HistoryReport))(await readFile(attachmentPath, "utf8"));
    assert.deepEqual(merged.sources.map((source) => source.contents), [oldContents, recentContents]);
    assert.equal(merged.comments[0]?.message, "after"); assert.equal(merged.comments[0]?.versions.length, 2);
    assert.deepEqual(Schema.decodeUnknownSync(Schema.fromJsonString(History.HistoryReport))(await readFile(cachePath, "utf8")).sources, merged.sources);
    await importHistory();
    assert.deepEqual(Schema.decodeUnknownSync(Schema.fromJsonString(History.HistoryReport))(await readFile(attachmentPath, "utf8")), merged);
    const validAttachment = await readFile(attachmentPath, "utf8"); const validCache = await readFile(cachePath, "utf8");
    const wrongAccount = JSON.stringify(History.view(await Effect.runPromise(History.parse(JSON.stringify({ steamID64: second, historic: {} })))));
    await writeFile(cachePath, wrongAccount);
    await assert.rejects(importHistory(), /Cached history belongs to another Steam account/);
    assert.equal(await readFile(cachePath, "utf8"), wrongAccount); assert.equal(await readFile(attachmentPath, "utf8"), validAttachment);
    await writeFile(cachePath, validCache);
    const foreign = Schema.decodeUnknownSync(Schema.fromJsonString(History.HistoryReport))(wrongAccount);
    const mixed = JSON.stringify({ ...merged, sources: [...merged.sources, ...foreign.sources] });
    for (const { invalidAttachment, error } of [{ invalidAttachment: wrongAccount, error: /Attached history belongs to another Steam account/ }, { invalidAttachment: "invalid JSON", error: /invalid/ }, { invalidAttachment: mixed, error: /invalid/ }]) {
      await writeFile(attachmentPath, invalidAttachment);
      await assert.rejects(importHistory(), error);
      assert.equal(await readFile(attachmentPath, "utf8"), invalidAttachment); assert.equal(await readFile(cachePath, "utf8"), validCache);
    }
  } finally { await runtime.dispose(); await rm(root, { recursive: true, force: true }); }
});
test("assertion lint accepts justified exports and rejects undocumented assertions", async () => {
  const root = await mkdtemp(join(tmpdir(), "vapora-lint-")); const execute = promisify(execFile);
  try {
    const fixture = join(root, "assertion.ts");
    const assertion = 'export const parsed = JSON.parse(\'{"value":1}\') as { value: number };\n';
    const linter = fileURLToPath(new URL("../../node_modules/oxlint/bin/oxlint", import.meta.url));
    const config = fileURLToPath(new URL("../../.oxlintrc.json", import.meta.url));
    const args = [linter, "--config", config, fixture];
    await writeFile(fixture, assertion);
    await assert.rejects(execute(process.execPath, args), (error) => {
      const failure = Schema.decodeUnknownSync(Schema.Struct({ code: Schema.Number, stdout: Schema.String }))(error);
      assert.equal(failure.code, 1); assert.match(failure.stdout, /SAFETY:/); return true;
    });
    await writeFile(fixture, "// SAFETY: the literal JSON has this known structure.\n" + assertion);
    await execute(process.execPath, args);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("Scanner checkpoints groups before games so resume does not re-fetch completed groups", async () => {
  const root = await mkdtemp(join(tmpdir(), "vapora-groups-ckpt-"));
  const fixture = await steamFixture();
  fixture.friends.set(seed, []);
  fixture.failures.set("/IPlayerService/GetOwnedGames/v1/", { status: 503, remaining: 10 });
  const settings = { ...defaults, depth: 1, maxNodes: 2, requestsPerMinute: 0, includeGroups: true, includeGames: true };
  const runtime = ManagedRuntime.make(Layer.mergeAll(Storage.layer(root), Steam.layer({ key, requestsPerMinute: 0, baseUrl: fixture.url, retryBaseMs: 1 })));
  try {
    const initial = await runtime.runPromise(Scanner.create(seed, settings));
    // Initial checkpoint before Scanner.run must be resumable (cancelled), never stuck in running.
    assert.equal(initial.status, "cancelled");
    assert.equal((await runtime.runPromise(Effect.gen(function* () { return yield* (yield* Storage.Service).read(initial.id); }))).status, "cancelled");
    await assert.rejects(runtime.runPromise(Scanner.run(initial)));
    const groupCallsAfterFail = fixture.requests.filter((req) => req.path.includes("GetUserGroupList")).length;
    assert.equal(groupCallsAfterFail, 1);
    const saved = await runtime.runPromise(Effect.gen(function* () { return yield* (yield* Storage.Service).read(initial.id); }));
    assert.equal(saved.status, "failed");
    assert.notEqual(saved.players[0]?.groupsStatus, "pending");
    fixture.failures.delete("/IPlayerService/GetOwnedGames/v1/");
    const resumed = await runtime.runPromise(Scanner.run(saved));
    assert.equal(resumed.status, "complete");
    assert.equal(fixture.requests.filter((req) => req.path.includes("GetUserGroupList")).length, 1);
  } finally { await runtime.dispose(); await fixture.close(); await rm(root, { recursive: true, force: true }); }
});

test("explicit server and CLI history imports recover from a corrupt account history cache", async () => {
  const root = await mkdtemp(join(tmpdir(), "vapora-corrupt-cache-"));
  const execute = promisify(execFile);
  const cli = fileURLToPath(new URL("../src/cli.js", import.meta.url));
  const cachePath = join(root, "history", `${seed}.json`);
  const validCapture = JSON.stringify({ steamID64: seed, name: "Recovered", lastChecked: 1700000000, historic: { friends: [{ Friend: second, FriendDate: 100 }] } });
  const app = await Server.start({ root, key: "", port: 0 });
  try {
    await writeFile(cachePath, "{corrupt json", "utf8");
    const lookup = await fetch(`${app.origin}/api/history/account`, {
      method: "POST",
      headers: { origin: app.origin, "content-type": "application/json" },
      body: JSON.stringify({ id: seed, refresh: false }),
    });
    assert.equal(lookup.status, 400);
    assert.match(await lookup.text(), /Saved account history is invalid\. Import a valid capture explicitly\./);

    const imported = await fetch(`${app.origin}/api/history`, {
      method: "POST",
      headers: { origin: app.origin, "content-type": "application/json" },
      body: JSON.stringify({ contents: validCapture }),
    });
    assert.equal(imported.status, 200);
    const report = Schema.decodeUnknownSync(History.HistoryReport)(await imported.json());
    assert.equal(report.profile.name, "Recovered");

    await writeFile(cachePath, "{corrupt json again", "utf8");
    const inputPath = join(root, "recover.json");
    await writeFile(inputPath, validCapture, "utf8");
    await execute(process.execPath, [cli, "history", inputPath, "--root", root]);
    const restored = Schema.decodeUnknownSync(Schema.fromJsonString(History.HistoryReport))(await readFile(cachePath, "utf8"));
    assert.equal(restored.profile.name, "Recovered");

    // Mixed-account cache (profile belongs to seed, but retained sources include another account) must reject and stay intact.
    const foreign = History.view(await Effect.runPromise(History.parse(JSON.stringify({ steamID64: second, historic: {} }))));
    const mixedCache = JSON.stringify({ ...restored, sources: [...restored.sources, ...foreign.sources] });
    await writeFile(cachePath, mixedCache, "utf8");
    const mixedHttp = await fetch(`${app.origin}/api/history`, {
      method: "POST",
      headers: { origin: app.origin, "content-type": "application/json" },
      body: JSON.stringify({ contents: validCapture }),
    });
    assert.equal(mixedHttp.status, 400);
    assert.match(await mixedHttp.text(), /retained captures belong to another Steam account/);
    assert.equal(await readFile(cachePath, "utf8"), mixedCache);
    await assert.rejects(execute(process.execPath, [cli, "history", inputPath, "--root", root]), /retained captures belong to another Steam account/);
    assert.equal(await readFile(cachePath, "utf8"), mixedCache);
  } finally { await app.close(); await rm(root, { recursive: true, force: true }); }
});
