// Exercise the shipped script with a small DOM double. No browser is launched.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const root = path.resolve(__dirname, "..");
const source = fs.readFileSync(path.join(root, "views/settings/settings.js"), "utf8");
const groups = ["access", "query", "output", "limits", "maintenance", "diagnostics"];

class Element {
  constructor() {
    this.dataset = {};
    this.children = [];
    this.listeners = new Map();
    this.value = "";
  }
  set value(value) { this._value = String(value); }
  get value() { return this._value; }
  append(...children) { this.children.push(...children); }
  replaceChildren(...children) { this.children = children; }
  setAttribute(key, value) { this[key] = value; }
  removeAttribute(key) { delete this[key]; }
  addEventListener(event, listener) { this.listeners.set(event, listener); }
  async fire(event) { await this.listeners.get(event)({preventDefault() {}}); }
}

function config(revision = "a", number = 5) {
  return {
    revision: revision.repeat(64),
    groups: Object.fromEntries(groups.map(group => [group, {label: group}])),
    fields: [{path: "query.default_limit", group: "query", label: "场数", type: "int",
      value: number, default: 5, hint: "", options: [], labels: [], bounds: [1, 20]}],
    pending_restart: [], invalid_fields: [], reload_required: false, diagnostics_applied: true,
    diagnostics: {enabled: false, bytes: 0, limit_bytes: 31457280, files: 0},
  };
}

async function page(initial = config()) {
  const elements = new Map();
  const containers = groups.map(group => Object.assign(new Element(), {dataset: {group}}));
  const bridge = {ready: async () => {}, apiGet: async () => initial, apiPost: async () => config("b")};
  const byId = id => {
    if (!elements.has(id)) elements.set(id, new Element());
    return elements.get(id);
  };
  const context = vm.createContext({
    window: {AstrBotPluginView: bridge, addEventListener() {}},
    document: {getElementById: byId, createElement: () => new Element(), createTextNode: text => text,
      querySelectorAll: selector => selector === "[data-group]" ? containers : []},
  });
  await vm.runInContext(`(async () => {${source}\n globalThis.api = {load, render, changes, inputs,
    state: () => ({snapshot, busy})}; })()`, context);
  return {api: context.api, bridge, byId};
}

test("failed loads and conflicting saves retain the draft and revision", async () => {
  const {api, bridge, byId} = await page();
  const input = api.inputs.get("query.default_limit");
  input.value = "7";
  bridge.apiGet = async () => { throw new Error("offline"); };
  await api.load();
  assert.equal(api.inputs.get("query.default_limit"), input);
  assert.equal(input.value, "7");
  bridge.apiPost = async (_route, payload) => {
    assert.equal(payload.revision, "a".repeat(64));
    assert.equal(payload.changes["query.default_limit"], 7);
    throw new Error("409 conflict");
  };
  await byId("settings-form").fire("submit");
  assert.equal(api.state().snapshot.revision, "a".repeat(64));
  assert.equal(input.value, "7");
  assert.equal(byId("save").disabled, false);
  bridge.apiGet = async () => config("b", 6);
  await api.load();
  assert.equal(api.state().snapshot.revision, "b".repeat(64));
  assert.equal(api.inputs.get("query.default_limit").value, "7");
});

test("malformed responses cannot replace the current revision or inputs", async () => {
  const {api, bridge, byId} = await page();
  const input = api.inputs.get("query.default_limit");
  input.value = "8";
  const invalid = [
    {...config("b"), fields: [{...config().fields[0], path: "query.max_limit"}]},
    {...config("b"), diagnostics: null},
    {...config("b"), pending_restart: null},
    {...config("b"), groups: {}},
    {...config("b"), fields: []},
    {...config("b"), fields: [{...config().fields[0], options: null}]},
    {...config("b"), fields: [{...config().fields[0], bounds: [{toString: null}, 20]}]},
  ];
  for (const response of invalid) {
    bridge.apiGet = async () => response;
    await api.load();
    assert.equal(api.inputs.get("query.default_limit"), input);
    assert.equal(api.state().snapshot.revision, "a".repeat(64));
    if (response === invalid[0]) {
      assert.match(byId("save-status").textContent, /草稿已保留.*刚升级插件.*复制草稿.*刷新页面/);
    }
  }
  bridge.apiPost = async () => ({...config("b"), message: {toString: null}});
  await byId("settings-form").fire("submit");
  assert.equal(api.inputs.get("query.default_limit"), input);
  assert.equal(input.value, "8");
});

test("reload uses repaired server values for fields the user did not edit", async () => {
  const field = "query.default_limit";
  const {api, bridge, byId} = await page({...config(), invalid_fields: [field]});
  assert.equal(byId("save").disabled, false);
  bridge.apiGet = async () => config("b", 6);
  await api.load();
  assert.equal(api.inputs.get(field).value, "6");
  assert.equal(byId("save").disabled, true);
});

test("blank numeric drafts survive reload and still block invalid saves", async () => {
  const {api, bridge, byId} = await page();
  api.inputs.get("query.default_limit").value = "";
  bridge.apiGet = async () => config("b", 6);
  await api.load();
  assert.equal(api.inputs.get("query.default_limit").value, "");
  assert.equal(api.state().snapshot.revision, "b".repeat(64));
  let writes = 0;
  bridge.apiPost = async () => { writes += 1; };
  await byId("settings-form").fire("submit");
  assert.equal(writes, 0);
  assert.match(byId("save-status").textContent, /有效数值/);
});

test("pending reload prevents overlapping reads", async () => {
  const {api, bridge} = await page();
  let finish;
  let calls = 0;
  bridge.apiGet = () => { calls += 1; return new Promise(resolve => { finish = resolve; }); };
  const first = api.load();
  await api.load();
  assert.equal(calls, 1);
  finish(config("b"));
  await first;
  assert.equal(api.state().busy, false);
});

test("confirmed save adopts the response revision and clears the draft", async () => {
  const {api, bridge, byId} = await page();
  api.inputs.get("query.default_limit").value = "7";
  bridge.apiPost = async () => ({...config("b", 7), message: "已保存。"});
  await byId("settings-form").fire("submit");
  assert.equal(api.state().snapshot.revision, "b".repeat(64));
  assert.equal(Object.keys(api.changes()).length, 0);
  assert.equal(byId("save").disabled, true);
  assert.equal(byId("save-status").textContent, "已保存。");
});

test("settings use host color roles with explicit light/dark fallbacks", () => {
  const html = fs.readFileSync(path.join(root, "views/settings/index.html"), "utf8");
  for (const token of ["background", "surface", "text", "text-secondary", "border", "primary", "on-primary", "error"]) {
    assert.ok(html.includes(`var(--astrbot-color-${token},`), token);
  }
  assert.ok(html.includes(':root[data-theme="dark"]'));
  assert.ok(html.includes("color: var(--on-accent)"));
  assert.ok(html.includes("form, section, .group, .save-row > * { min-width: 0; }"));
  assert.ok(!html.includes("prefers-color-scheme"));
});
